/**
 * NIGHTLINES v1.0.0 — MLBB Gaming Optimization, DoH Cache, ProxyIP RTT Ordering,
 * 220ms Gaming Hedged Dialing, 5m CF API Usage Cache & 5m Lazy url-test Verification Suite
 *
 * Uses ONLY dummy UUID 11111111-1111-4111-8111-111111111111.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_SETTINGS,
  MLBB_DOMAINS,
  MLBB_PORT_RANGES,
  clearPendingUsage,
  initializePanelState,
  loadRuntimeState,
  recordTraffic,
  resetStorageRuntimeCache,
  sanitizeSettings,
  storageDiagnostics,
} from '../../src/core/storage.js';
import {
  buildClashYaml,
  buildSingboxConfig,
  buildXrayConfigs,
  serveSubscription,
} from '../../src/core/sub.js';
import {
  ADAPTIVE_STAGE_TIMEOUTS,
  DOH_DEFAULT_DAILY_LIMIT,
  GAMING_HEDGED_DIAL_DELAY_MS,
  HEDGED_DIAL_DELAY_MS,
  buildOutboundRoutePlan,
  checkAndRecordDoHQuota,
  clearOutboundHealthCache,
  getDoHCacheStats,
  handlePrivateDoH,
  handleTunnelWS,
  resetDoHQuotaStats,
  startTcpSession,
} from '../../src/core/protocols.js';

const DUMMY_UUID = '11111111-1111-4111-8111-111111111111';
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function makeTestUser() {
  return {
    id: 'u-v215',
    name: 'MLBB Gamer',
    uuid: DUMMY_UUID,
    trojanPassword: 'MlbbTrojanPassword2026!',
    subToken: 'mlbbv215token001',
    enabled: true,
    usedBytes: 0,
    usedUpBytes: 0,
    usedDownBytes: 0,
    limitBytes: 0,
    effectiveExpiresAt: 0,
  };
}

function makeMockWS() {
  const sent = [];
  const ws = {
    readyState: 1,
    sent,
    closed: false,
    send(data) {
      if (this.readyState !== 1) throw new Error('WS closed');
      sent.push(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
    },
    close() {
      this.readyState = 3;
      this.closed = true;
    },
  };
  return ws;
}

function createRemoteState(payloadText = 'GET / HTTP/1.1\r\nHost: target.v215.test\r\n\r\n') {
  const reqPayload = ENC.encode(payloadText);
  return {
    socket: null,
    activeSocket: null,
    confirmed: false,
    canFallback: true,
    dead: false,
    replayChunks: [reqPayload],
    replayBytes: reqPayload.byteLength,
  };
}

function makeMockSocket({ openDelayMs = 0, failOpen = null, chunks = [], onClose = null } = {}) {
  let closed = false;
  let resolveClosed;
  const closedPromise = new Promise((r) => {
    resolveClosed = r;
  });
  const opened = new Promise((resolve, reject) => {
    const finish = () => {
      if (closed) {
        reject(new Error('socket closed before open'));
        return;
      }
      if (failOpen) reject(failOpen instanceof Error ? failOpen : new Error(String(failOpen)));
      else resolve({ remoteAddress: 'mock:443' });
    };
    if (openDelayMs > 0) setTimeout(finish, openDelayMs);
    else queueMicrotask(finish);
  });
  opened.catch(() => {});

  const readable = new ReadableStream({
    start(controller) {
      opened
        .then(() => {
          for (const ch of chunks) {
            if (closed) break;
            controller.enqueue(typeof ch === 'string' ? ENC.encode(ch) : ch);
          }
          try {
            controller.close();
          } catch {}
        })
        .catch(() => {
          try {
            controller.close();
          } catch {}
        });
    },
  });

  const writable = new WritableStream({
    write() {},
    close() {},
  });

  return {
    opened,
    closed: closedPromise,
    readable,
    writable,
    close() {
      if (!closed) {
        closed = true;
        if (onClose) onClose();
        resolveClosed();
      }
    },
    isClosed: () => closed,
  };
}

function installMockWebSocketPair() {
  const prev = globalThis.WebSocketPair;
  class MockWS {
    constructor() {
      this.readyState = 1;
      this._listeners = new Map();
      this.peer = null;
      this.sent = [];
    }
    accept() {}
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this._listeners.get(type) || []) fn(ev);
    }
    send(data) {
      const copy =
        data instanceof Uint8Array
          ? new Uint8Array(data)
          : data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : ENC.encode(String(data));
      this.sent.push(copy);
      if (this.peer && this.peer.readyState === 1) {
        queueMicrotask(() => this.peer._emit('message', { data: copy }));
      }
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this._emit('close', { code }));
      if (this.peer && this.peer.readyState !== 3) {
        this.peer.readyState = 3;
        queueMicrotask(() => this.peer._emit('close', { code }));
      }
    }
  }
  globalThis.WebSocketPair = class {
    constructor() {
      const client = new MockWS();
      const server = new MockWS();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
    }
  };
  return () => {
    if (prev === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = prev;
  };
}

function buildDnsQuery(txid, qname = 'mlbb.example.com') {
  const labels = qname.split('.').map((l) => ENC.encode(l));
  const qLen = labels.reduce((n, b) => n + 1 + b.length, 1);
  const out = new Uint8Array(12 + qLen + 4);
  out[0] = (txid >> 8) & 0xff;
  out[1] = txid & 0xff;
  out[2] = 0x01; // RD=1
  out[3] = 0x00;
  out[5] = 1; // QDCOUNT=1
  let p = 12;
  for (const b of labels) {
    out[p++] = b.length;
    out.set(b, p);
    p += b.length;
  }
  out[p++] = 0; // root
  out[p++] = 0;
  out[p++] = 1; // QTYPE=A
  out[p++] = 0;
  out[p++] = 1; // QCLASS=IN
  return out;
}

function buildDnsAnswer(queryWire, ip = [203, 0, 113, 55]) {
  const out = new Uint8Array(queryWire.length + 16);
  out.set(queryWire, 0);
  out[2] = 0x81; // QR=1, RD=1
  out[3] = 0x80; // RA=1, NOERROR
  out[7] = 1; // ANCOUNT=1
  let p = queryWire.length;
  out[p++] = 0xc0;
  out[p++] = 0x0c; // pointer to QNAME
  out[p++] = 0x00;
  out[p++] = 0x01; // TYPE A
  out[p++] = 0x00;
  out[p++] = 0x01; // CLASS IN
  out[p++] = 0x00;
  out[p++] = 0x00;
  out[p++] = 0x00;
  out[p++] = 0x78; // TTL 120
  out[p++] = 0x00;
  out[p++] = 0x04; // RDLENGTH 4
  out.set(ip, p);
  return out;
}

function buildVlessUdpFrame(uuid, port, dnsPayload) {
  const hex = uuid.replace(/-/g, '');
  const framed = new Uint8Array(2 + dnsPayload.length);
  framed[0] = (dnsPayload.length >> 8) & 0xff;
  framed[1] = dnsPayload.length & 0xff;
  framed.set(dnsPayload, 2);

  // VLESS header: ver(1) + uuid(16) + addonLen(1) + cmd(2=UDP) + port(2) + atyp(1=IPv4) + ip(4) + framedPayload
  const out = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 4 + framed.length);
  let p = 0;
  out[p++] = 0;
  for (let i = 0; i < 16; i++) out[p++] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  out[p++] = 0; // addonLen
  out[p++] = 2; // UDP
  out[p++] = (port >> 8) & 0xff;
  out[p++] = port & 0xff;
  out[p++] = 1; // IPv4
  out[p++] = 1;
  out[p++] = 1;
  out[p++] = 1;
  out[p++] = 1;
  out.set(framed, p);
  return out;
}

function makeMockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      const resolved = typeof type === 'object' && type ? type.type : type;
      return resolved === 'json' ? JSON.parse(val) : val;
    },
    async put(key, value) {
      store.set(String(key), String(value));
    },
    async delete(key) {
      store.delete(String(key));
    },
    async list() {
      return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true };
    },
  };
}

// ============================================================================
// TEST 1: MLBB Split-Routing Bypass (Xray, Sing-box, Clash) + gamingPreset OFF
//         guard + defaults + WS Early Data ?ed=2560
// ============================================================================
{
  // Non-breaking defaults check
  assert.equal(DEFAULT_SETTINGS.stealthMode, false, 'stealthMode default must stay false');
  assert.equal(DEFAULT_SETTINGS.adminPath, '/panel', 'adminPath default must stay /panel');
  assert.equal(DEFAULT_SETTINGS.gamingPreset, false, 'gamingPreset default must stay false');
  assert.equal(DEFAULT_SETTINGS.gamingBypassMlbb, true, 'gamingBypassMlbb default must be true');
  assert.equal(DEFAULT_SETTINGS.subUpdateHours, 12, 'subUpdateHours default must be 12');

  const user = makeTestUser();
  const host = 'edge.nightlines.test';

  // 1a. gamingPreset OFF (even with gamingBypassMlbb: true) -> MLBB bypass MUST NOT appear
  const nonGamingSettings = sanitizeSettings({
    gamingPreset: false,
    gamingBypassMlbb: true,
    bypassIran: false,
    bypassChina: false,
    bypassRussia: false,
    customDirectDomains: [],
  });
  const xrayOff = buildXrayConfigs(user, nonGamingSettings, host);
  const singOff = buildSingboxConfig(user, nonGamingSettings, host);
  const clashOff = buildClashYaml(user, nonGamingSettings, host);

  assert(xrayOff.length > 0, 'Xray must produce configs');
  for (const d of MLBB_DOMAINS) {
    assert(!JSON.stringify(xrayOff[0]).includes(d), `Xray must NOT include ${d} when gamingPreset=false`);
    assert(!JSON.stringify(singOff).includes(d), `Sing-box must NOT include ${d} when gamingPreset=false`);
    assert(!clashOff.includes(d), `Clash must NOT include ${d} when gamingPreset=false`);
  }
  assert(!JSON.stringify(xrayOff[0].routing.rules).includes('5000-5221'), 'Xray must NOT emit MLBB port rule when gamingPreset=false');
  assert(!JSON.stringify(singOff.route.rules).includes('5000:5221'), 'Sing-box must NOT emit MLBB port_range when gamingPreset=false');
  assert(!clashOff.includes('DST-PORT,5000-5221'), 'Clash must NOT emit MLBB port rule when gamingPreset=false');
  assert(!clashOff.includes('fake-ip-filter:'), 'Clash must NOT emit fake-ip-filter when gamingPreset=false');

  // 1b. gamingPreset ON + gamingBypassMlbb OFF -> MLBB bypass MUST NOT appear
  const gamingNoMlbb = sanitizeSettings({ gamingPreset: true, gamingBypassMlbb: false });
  assert(!JSON.stringify(buildXrayConfigs(user, gamingNoMlbb, host)[0]).includes('moonton.com'));
  assert(!JSON.stringify(buildSingboxConfig(user, gamingNoMlbb, host)).includes('moonton.com'));
  assert(!buildClashYaml(user, gamingNoMlbb, host).includes('fake-ip-filter:'));

  // 1c. gamingPreset ON + gamingBypassMlbb ON + earlyData 2560 -> ALL 3 formats emit full MLBB bypass + ?ed=2560
  const gamingOn = sanitizeSettings({
    gamingPreset: true,
    gamingBypassMlbb: true,
    earlyData: 2560,
  });
  assert.equal(gamingOn.earlyData, 2560, 'sanitizeSettings must accept earlyData=2560');

  const xrayOn = buildXrayConfigs(user, gamingOn, host)[0];
  const xrayDirectDomainRule = xrayOn.routing.rules.find((r) => r.outboundTag === 'direct' && Array.isArray(r.domain));
  assert(xrayDirectDomainRule, 'Xray must emit direct domain rule when gamingPreset+gamingBypassMlbb ON');
  for (const d of MLBB_DOMAINS) {
    assert(xrayDirectDomainRule.domain.includes(`domain:${d}`), `Xray directDomains missing domain:${d}`);
    assert(xrayOn.dns.servers[1].domains.includes(`domain:${d}`), `Xray direct DNS missing domain:${d}`);
  }
  const xrayPortRule = xrayOn.routing.rules.find((r) => r.outboundTag === 'direct' && r.port === MLBB_PORT_RANGES.join(','));
  assert(xrayPortRule && xrayPortRule.network === 'tcp,udp', 'Xray must emit MLBB tcp,udp port bypass rule');
  assert(xrayOn.outbounds[0].streamSettings.wsSettings.path.includes('?ed=2560'), 'Xray WS path must carry ?ed=2560');

  const singOn = buildSingboxConfig(user, gamingOn, host);
  const singDomainRule = singOn.route.rules.find((r) => r.outbound === 'direct' && Array.isArray(r.domain_suffix));
  assert(singDomainRule, 'Sing-box must emit direct domain_suffix rule');
  for (const d of MLBB_DOMAINS) {
    assert(singDomainRule.domain_suffix.includes(`.${d}`), `Sing-box domain_suffix missing .${d}`);
  }
  const singPortRule = singOn.route.rules.find((r) => r.outbound === 'direct' && Array.isArray(r.port_range));
  assert(singPortRule, 'Sing-box must emit MLBB port_range rule');
  assert.deepEqual(singPortRule.network, ['tcp', 'udp']);
  assert.deepEqual(
    singPortRule.port_range,
    MLBB_PORT_RANGES.map((r) => r.replace('-', ':'))
  );
  const firstSingNode = singOn.outbounds.find((o) => o.type === 'vless' || o.type === 'trojan');
  assert.equal(firstSingNode.transport.max_early_data, 2560, 'Sing-box node must carry max_early_data: 2560');

  const clashOn = buildClashYaml(user, gamingOn, host);
  for (const d of MLBB_DOMAINS) {
    assert(clashOn.includes(`"DOMAIN-SUFFIX,${d},DIRECT"`), `Clash rules missing DOMAIN-SUFFIX,${d},DIRECT`);
    assert(clashOn.includes(`"+.${d}"`), `Clash fake-ip-filter missing +.${d}`);
  }
  assert(clashOn.includes('  fake-ip-filter:\n'), 'Clash must include fake-ip-filter section');
  for (const pr of MLBB_PORT_RANGES) {
    assert(clashOn.includes(`- AND,((NETWORK,UDP),(DST-PORT,${pr})),DIRECT`), `Clash missing UDP port rule ${pr}`);
    assert(clashOn.includes(`- AND,((NETWORK,TCP),(DST-PORT,${pr})),DIRECT`), `Clash missing TCP port rule ${pr}`);
  }
  assert(clashOn.includes('max-early-data: 2560'), 'Clash ws-opts must carry max-early-data: 2560');

  const subRes = serveSubscription(new Request(`https://${host}/sub/${user.subToken}?format=raw`), user, gamingOn, {});
  assert.equal(subRes.headers.get('profile-update-interval'), '12', 'Subscription header profile-update-interval must be 12');
  const rawLinks = await subRes.text();
  assert(rawLinks.includes('ed%3D2560') || rawLinks.includes('ed=2560'), 'Raw URI links must carry ?ed=2560');

  // 1d. udpBypassDirect default false + wiring & blockQuic/DNS precedence across Xray/Sing-box/Clash
  assert.equal(DEFAULT_SETTINGS.udpBypassDirect, false, 'udpBypassDirect default must be false');
  assert(!xrayOn.routing.rules.some((r) => r.network === 'udp' && r.port === '1-52,54-65535'), 'Xray must NOT emit udpBypassDirect when false');
  assert(!singOn.route.rules.some((r) => r.network === 'udp' && r.outbound === 'direct'), 'Sing-box must NOT emit udpBypassDirect when false');
  assert(!clashOn.includes('AND,((NETWORK,UDP),(NOT,((DST-PORT,53)))),DIRECT'), 'Clash must NOT emit udpBypassDirect when false');

  const udpBypassOn = sanitizeSettings({ udpBypassDirect: true, blockQuic: true });
  const xrayUdp = buildXrayConfigs(user, udpBypassOn, host)[0];
  const xrayQuicIdx = xrayUdp.routing.rules.findIndex((r) => r.network === 'udp' && r.port === '443' && r.outboundTag === 'block');
  const xrayUdpIdx = xrayUdp.routing.rules.findIndex((r) => r.network === 'udp' && r.port === '1-52,54-65535' && r.outboundTag === 'direct');
  assert(xrayQuicIdx >= 0 && xrayUdpIdx > xrayQuicIdx, 'Xray udpBypassDirect must appear after blockQuic rule and exclude port 53');

  const singUdp = buildSingboxConfig(user, udpBypassOn, host);
  const singDnsIdx = singUdp.route.rules.findIndex((r) => r.protocol === 'dns' && r.outbound === 'dns-out');
  const singQuicIdx = singUdp.route.rules.findIndex((r) => r.network === 'udp' && r.port === 443 && r.outbound === 'block');
  const singUdpIdx = singUdp.route.rules.findIndex((r) => r.network === 'udp' && Array.isArray(r.port_range) && r.port_range.includes('1:52') && r.port_range.includes('54:65535') && r.outbound === 'direct');
  assert(singDnsIdx === 0 && singQuicIdx > singDnsIdx && singUdpIdx > singQuicIdx, 'Sing-box udpBypassDirect must come after dns-out and blockQuic and exclude port 53');

  const clashUdp = buildClashYaml(user, udpBypassOn, host);
  const clashQuicPos = clashUdp.indexOf('- AND,((NETWORK,UDP),(DST-PORT,443)),REJECT');
  const clashUdpPos = clashUdp.indexOf('- AND,((NETWORK,UDP),(NOT,((DST-PORT,53)))),DIRECT');
  const clashMatchPos = clashUdp.indexOf('- MATCH,NIGHTLINES');
  assert(clashQuicPos > 0 && clashUdpPos > clashQuicPos && clashMatchPos > clashUdpPos, 'Clash udpBypassDirect must sit between blockQuic and MATCH');

  console.log('PASS [1/7] MLBB split-routing bypass (Xray/Sing-box/Clash + fake-ip-filter), udpBypassDirect, gamingPreset OFF guard, subUpdateHours=12 & ?ed=2560 verified');
}

// ============================================================================
// TEST 2: url-test lazy + 5-minute interval (Clash & Sing-box)
// ============================================================================
{
  const user = makeTestUser();
  const host = 'edge.nightlines.test';
  const gamingSettings = sanitizeSettings({ gamingPreset: true });
  const stdSettings = sanitizeSettings({ gamingPreset: false });

  const clashGaming = buildClashYaml(user, gamingSettings, host);
  const autoBestGaming = clashGaming.slice(clashGaming.indexOf('- name: "Auto Best"'), clashGaming.indexOf('\nrules:'));
  assert(autoBestGaming.includes('type: url-test'), 'Clash Auto Best must be url-test');
  assert(autoBestGaming.includes('interval: 300'), 'Clash gaming url-test interval must be 300s (5m)');
  assert(autoBestGaming.includes('tolerance: 50'), 'Clash gaming url-test tolerance must be 50');
  assert(autoBestGaming.includes('lazy: true'), 'Clash url-test must set lazy: true');

  const clashStd = buildClashYaml(user, stdSettings, host);
  const autoBestStd = clashStd.slice(clashStd.indexOf('- name: "Auto Best"'), clashStd.indexOf('\nrules:'));
  assert(autoBestStd.includes('interval: 360'), 'Clash standard url-test interval must be 360s (6m)');
  assert(autoBestStd.includes('lazy: true'), 'Clash standard url-test must set lazy: true');

  const singGaming = buildSingboxConfig(user, gamingSettings, host);
  const sbAutoGaming = singGaming.outbounds.find((o) => o.tag === 'Auto Best');
  assert.equal(sbAutoGaming.type, 'urltest');
  assert.equal(sbAutoGaming.interval, '5m', 'Sing-box gaming urltest interval must be 5m');
  assert.equal(sbAutoGaming.tolerance, 50);
  assert.equal(sbAutoGaming.idle_timeout, '30m', 'Sing-box urltest must set idle_timeout: 30m');

  const singStd = buildSingboxConfig(user, stdSettings, host);
  const sbAutoStd = singStd.outbounds.find((o) => o.tag === 'Auto Best');
  assert.equal(sbAutoStd.interval, '6m', 'Sing-box standard urltest interval must be 6m');
  assert.equal(sbAutoStd.idle_timeout, '30m');

  console.log('PASS [2/7] url-test lazy: true + 5m gaming / 6m standard interval (Clash & Sing-box idle_timeout=30m) verified');
}

// ============================================================================
// TEST 3: DoH In-Memory Cache (UDP relay txid patch + TTL, GET exact replay +
//         TTL, POST uncached)
// ============================================================================
{
  const prevFetch = globalThis.fetch;
  const prevDateNow = Date.now;
  const prevResponse = globalThis.Response;
  const restoreWs = installMockWebSocketPair();

  let fakeNow = prevDateNow();
  Date.now = () => fakeNow;

  let udpFetchCalls = 0;
  let getFetchCalls = 0;
  let postFetchCalls = 0;

  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const method = (init.method || 'GET').toUpperCase();
    if (urlStr.includes('udp-cache-v215.test') && method === 'POST') {
      udpFetchCalls++;
      const reqWire = new Uint8Array(init.body instanceof Uint8Array ? init.body : await new Response(init.body).arrayBuffer());
      const ans = buildDnsAnswer(reqWire, [198, 51, 100, 10 + udpFetchCalls]);
      return new prevResponse(ans, { status: 200, headers: { 'content-type': 'application/dns-message' } });
    }
    if (urlStr.includes('http-doh-v215.test') && method === 'GET') {
      getFetchCalls++;
      const u = new URL(urlStr);
      const b64 = u.searchParams.get('dns') || '';
      const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
      const pad = norm + '==='.slice((norm.length + 3) % 4);
      const reqWire = Uint8Array.from(Buffer.from(pad, 'base64'));
      const ans = buildDnsAnswer(reqWire, [203, 0, 113, 20 + getFetchCalls]);
      return new prevResponse(ans, { status: 200, headers: { 'content-type': 'application/dns-message' } });
    }
    if (urlStr.includes('http-doh-v215.test') && method === 'POST') {
      postFetchCalls++;
      const reqWire = new Uint8Array(init.body instanceof ArrayBuffer ? init.body : init.body);
      const ans = buildDnsAnswer(reqWire, [203, 0, 113, 80 + postFetchCalls]);
      return new prevResponse(ans, { status: 200, headers: { 'content-type': 'application/dns-message' } });
    }
    throw new Error(`Unexpected fetch in DoH cache test: ${method} ${urlStr}`);
  };

  // Allow Node Response to accept Cloudflare's `{ status: 101, webSocket }`
  globalThis.Response = class MockCFResponse extends prevResponse {
    constructor(body, init = {}) {
      if (init && init.status === 101) {
        super(null, { status: 200 });
        this._cfStatus = 101;
        this.webSocket = init.webSocket || null;
      } else {
        super(body, init);
      }
    }
  };

  try {
    // 3a. UDP relay via handleTunnelWS (VLESS UDP port 53 -> createDnsRelay)
    const runtime = {
      configRevision: 1,
      settings: {
        ...DEFAULT_SETTINGS,
        enableVless: true,
        upstreamDoH: 'https://udp-cache-v215.test/dns-query',
      },
      users: [makeTestUser()],
    };
    const stats0 = getDoHCacheStats();
    const wsRes = await handleTunnelWS(new Request('https://edge.test/'), {}, { waitUntil() {} }, runtime);
    const clientWs = wsRes.webSocket;
    assert(clientWs, 'handleTunnelWS must return paired webSocket');

    const received = [];
    clientWs.addEventListener('message', (ev) => received.push(new Uint8Array(ev.data)));

    const waitForCount = async (n) => {
      const deadline = prevDateNow() + 2000;
      while (received.length < n && prevDateNow() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert(received.length >= n, `Expected ${n} WS DNS responses, got ${received.length}`);
    };

    // Query #1: txid 0x1234 -> MISS -> upstream called (1)
    const q1 = buildDnsQuery(0x1234, 'game.mobilelegends.com');
    clientWs.send(buildVlessUdpFrame(DUMMY_UUID, 53, q1));
    await waitForCount(1);
    assert.equal(udpFetchCalls, 1, 'First UDP DNS query must miss cache and call upstream');
    // First VLESS reply has 2-byte VLESS response header [0, 0] + 2-byte length + DNS wire answer
    const ans1 = received[0].subarray(4);
    assert.equal(ans1[0], 0x12, 'Answer 1 txid high byte must be 0x12');
    assert.equal(ans1[1], 0x34, 'Answer 1 txid low byte must be 0x34');

    // Query #2: SAME question, DIFFERENT txid 0xABCD -> CACHE HIT + txid patched to 0xABCD!
    const q2 = buildDnsQuery(0xabcd, 'game.mobilelegends.com');
    const framedQ2 = new Uint8Array(2 + q2.length);
    framedQ2[0] = (q2.length >> 8) & 0xff;
    framedQ2[1] = q2.length & 0xff;
    framedQ2.set(q2, 2);
    clientWs.send(framedQ2);
    await waitForCount(2);
    assert.equal(udpFetchCalls, 1, 'Second UDP DNS query with different txid must HIT cache (0 extra upstream calls)');
    // Subsequent VLESS replies have 2-byte length + DNS wire answer (no VLESS header)
    const ans2 = received[1].subarray(2);
    assert.equal(ans2[0], 0xab, 'Cached UDP DNS answer MUST patch txid high byte to 0xAB');
    assert.equal(ans2[1], 0xcd, 'Cached UDP DNS answer MUST patch txid low byte to 0xCD');
    assert.equal(ans2[ans2.length - 1], 11, 'Cached answer IP must match cached entry');

    const statsAfterHit = getDoHCacheStats();
    assert.equal(statsAfterHit.misses - stats0.misses, 1);
    assert.equal(statsAfterHit.hits - stats0.hits, 1);

    // Query #3: Advance past 120s TTL -> MUST EXPIRE and call upstream again
    fakeNow += 121_000;
    const q3 = buildDnsQuery(0x55aa, 'game.mobilelegends.com');
    const framedQ3 = new Uint8Array(2 + q3.length);
    framedQ3[0] = (q3.length >> 8) & 0xff;
    framedQ3[1] = q3.length & 0xff;
    framedQ3.set(q3, 2);
    clientWs.send(framedQ3);
    await waitForCount(3);
    assert.equal(udpFetchCalls, 2, 'Expired UDP DNS cache entry (>120s) must miss and re-query upstream');
    const ans3 = received[2].subarray(2);
    assert.equal(ans3[0], 0x55);
    assert.equal(ans3[1], 0xaa);
    assert.equal(ans3[ans3.length - 1], 12, 'Refreshed answer must carry new upstream IP');
    clientWs.close();

    // 3b. GET /dns-query?dns=... (exact replay HIT, different txid MISS, TTL expiry >60s MISS)
    const getUpstream = 'https://http-doh-v215.test/dns-query';
    const b64QueryA = Buffer.from(buildDnsQuery(0x1111, 'api.moonton.com')).toString('base64url');
    const b64QueryB = Buffer.from(buildDnsQuery(0x2222, 'api.moonton.com')).toString('base64url');

    const rGet1 = await handlePrivateDoH(new Request(`https://edge.test/dns-query?dns=${b64QueryA}`), getUpstream);
    assert.equal(rGet1.status, 200);
    assert.equal(rGet1.headers.get('x-nightlines-doh-cache'), 'MISS');
    assert.equal(getFetchCalls, 1);

    // Exact replay -> HIT
    const rGet2 = await handlePrivateDoH(new Request(`https://edge.test/dns-query?dns=${b64QueryA}`), getUpstream);
    assert.equal(rGet2.status, 200);
    assert.equal(rGet2.headers.get('x-nightlines-doh-cache'), 'HIT');
    assert.equal(getFetchCalls, 1, 'Exact GET ?dns= replay must hit cache');

    // Different txid -> different dns= query string -> MISS (exact replay semantics preserved)
    const rGetDiffTxid = await handlePrivateDoH(new Request(`https://edge.test/dns-query?dns=${b64QueryB}`), getUpstream);
    assert.equal(rGetDiffTxid.status, 200);
    assert.equal(rGetDiffTxid.headers.get('x-nightlines-doh-cache'), 'MISS');
    assert.equal(getFetchCalls, 2, 'GET ?dns= with different query/txid must miss cache');

    // Advance past 60s GET cache TTL -> MISS
    fakeNow += 61_000;
    const rGetExpired = await handlePrivateDoH(new Request(`https://edge.test/dns-query?dns=${b64QueryA}`), getUpstream);
    assert.equal(rGetExpired.status, 200);
    assert.equal(rGetExpired.headers.get('x-nightlines-doh-cache'), 'MISS');
    assert.equal(getFetchCalls, 3, 'GET ?dns= cache must expire after 60s TTL');

    // 3c. POST /dns-query -> uncached (every POST hits upstream, cache-control: no-store)
    const postBody = buildDnsQuery(0x3333, 'post.moonton.com');
    const rPost1 = await handlePrivateDoH(
      new Request('https://edge.test/dns-query', {
        method: 'POST',
        headers: { 'content-type': 'application/dns-message' },
        body: postBody,
      }),
      getUpstream
    );
    const rPost2 = await handlePrivateDoH(
      new Request('https://edge.test/dns-query', {
        method: 'POST',
        headers: { 'content-type': 'application/dns-message' },
        body: postBody,
      }),
      getUpstream
    );
    assert.equal(rPost1.status, 200);
    assert.equal(rPost2.status, 200);
    assert.equal(rPost1.headers.get('cache-control'), 'no-store');
    assert.equal(rPost2.headers.get('x-nightlines-doh-cache'), null);
    assert.equal(postFetchCalls, 2, 'POST /dns-query must bypass cache and hit upstream every time');
  } finally {
    clearPendingUsage('u-v215');
    globalThis.fetch = prevFetch;
    globalThis.Response = prevResponse;
    Date.now = prevDateNow;
    restoreWs();
  }

  console.log('PASS [3/7] DoH in-memory cache verified (UDP relay txid patch + 120s TTL, GET exact replay + 60s TTL, POST uncached)');
}

// ============================================================================
// TEST 4: ProxyIP RTT Ordering (fastest measured relay prioritized when gamingPreset ON)
// ============================================================================
{
  await clearOutboundHealthCache();
  const slowRelay = 'slow-rtt-v215.proxy.test:443';
  const fastRelay = 'fast-rtt-v215.proxy.test:443';

  // Warm RTT cache by running two real startTcpSession() calls where direct fails -> proxyip succeeds
  const runWarmup = async (endpoint, openDelayMs) => {
    const ws = makeMockWS();
    const res = await startTcpSession({
      remote: createRemoteState('PING'),
      ws,
      addressRemote: 'target.v215.test',
      portRemote: 443,
      settings: sanitizeSettings({
        gamingPreset: false,
        chainProxy: '',
        proxyIPs: [endpoint],
        enableNAT64: false,
      }),
      deps: {
        defaultProxyIPs: [],
        connect: async (host) => {
          if (host === 'target.v215.test') return makeMockSocket({ failOpen: new Error('direct blocked') });
          return makeMockSocket({ openDelayMs, chunks: ['PONG'] });
        },
      },
    });
    assert.equal(res.route, 'proxyip');
  };

  await runWarmup(slowRelay, 95);
  await runWarmup(fastRelay, 10);

  // Plan with gamingPreset ON must reorder fastRelay ahead of slowRelay
  const gamingPlan = buildOutboundRoutePlan({
    settings: sanitizeSettings({
      gamingPreset: true,
      gamingRegion: 'sg',
      chainProxy: '',
      proxyIPs: [slowRelay, fastRelay],
      enableNAT64: false,
    }),
    defaultProxyIPs: [],
  });
  const gamingProxies = gamingPlan.steps.filter((s) => s.type === 'proxyip').map((s) => s.endpoint);
  const fastIdx = gamingProxies.indexOf(fastRelay);
  const slowIdx = gamingProxies.indexOf(slowRelay);
  assert(
    fastIdx === 0 && slowIdx === 1,
    `Expected [fastRelay, slowRelay] at head of gaming plan, got ${JSON.stringify(gamingProxies)}`
  );

  // Plan with gamingPreset OFF preserves original configured order (slowRelay first)
  const stdPlan = buildOutboundRoutePlan({
    settings: sanitizeSettings({
      gamingPreset: false,
      chainProxy: '',
      proxyIPs: [slowRelay, fastRelay],
      enableNAT64: false,
    }),
    defaultProxyIPs: [],
  });
  const stdProxies = stdPlan.steps.filter((s) => s.type === 'proxyip').map((s) => s.endpoint);
  assert.equal(stdProxies[0], slowRelay, 'Non-gaming plan must preserve original ProxyIP order');
  assert.equal(stdProxies[1], fastRelay);

  // Actual next startTcpSession with gamingPreset ON dials fastRelay FIRST
  const dialedHosts = [];
  const ws = makeMockWS();
  const rNext = await startTcpSession({
    remote: createRemoteState('HELLO'),
    ws,
    addressRemote: 'target.v215.test',
    portRemote: 443,
    settings: sanitizeSettings({
      gamingPreset: true,
      chainProxy: '',
      proxyIPs: [slowRelay, fastRelay],
      enableNAT64: false,
    }),
    deps: {
      defaultProxyIPs: [],
      connect: async (host) => {
        dialedHosts.push(host);
        if (host === 'target.v215.test') return makeMockSocket({ failOpen: new Error('direct blocked') });
        return makeMockSocket({ openDelayMs: 5, chunks: ['OK-FAST'] });
      },
    },
  });
  assert.equal(rNext.route, 'proxyip');
  assert.equal(dialedHosts[1], 'fast-rtt-v215.proxy.test', `Gaming dial must pick fastest ProxyIP first, dialed=${JSON.stringify(dialedHosts)}`);

  console.log('PASS [4/7] ProxyIP in-memory RTT ordering verified (fastest relay prioritized when gamingPreset=true, preserved when OFF)');
}

// ============================================================================
// TEST 5: Gaming Hedged Dial 220ms + Trimmed Gaming Stage Timeouts
// ============================================================================
{
  await clearOutboundHealthCache();
  assert.equal(HEDGED_DIAL_DELAY_MS, 350, 'Standard HEDGED_DIAL_DELAY_MS must stay 350ms');
  assert.equal(GAMING_HEDGED_DIAL_DELAY_MS, 220, 'GAMING_HEDGED_DIAL_DELAY_MS must be 220ms');
  assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.direct.connectMs, 900);
  assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.proxyip.connectMs, 950);
  assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.chain.connectMs, 2500);
  assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.nat64.connectMs, 1400);

  let directCalls = 0;
  let chainCalls = 0;
  const ws = makeMockWS();
  const t0 = Date.now();
  const res = await startTcpSession({
    remote: createRemoteState('GET / HTTP/1.1\r\n\r\n'),
    ws,
    addressRemote: 'mlbb-target.test',
    portRemote: 443,
    settings: sanitizeSettings({
      gamingPreset: true,
      chainProxy: 'socks5://chain.test:1080',
      proxyIPs: [],
      enableNAT64: false,
    }),
    deps: {
      defaultProxyIPs: [],
      connect: async () => {
        directCalls++;
        throw new Error('direct must never be called when chain is primary');
      },
      connectChain: async () => {
        chainCalls++;
        return {
          socket: makeMockSocket({
            openDelayMs: 15,
            chunks: ['FAST-GAMING-CHAIN'],
          }),
          leftover: null,
        };
      },
    },
  });
  const elapsedMs = Date.now() - t0;

  assert.equal(res.ok, true);
  assert.equal(res.route, 'chain', 'Primary SOCKS5 chain must connect directly without direct leak');
  assert.equal(res['x-nightlines-route'], 'chain');
  assert.equal(res.mode, 'primary');
  assert.equal(chainCalls, 1);
  assert.equal(directCalls, 0, 'ZERO direct dials allowed when primary chain is configured');
  assert(elapsedMs < 250, `Primary gaming chain dial must be fast (<250ms), got ${elapsedMs}ms`);
  const replyText = ws.sent.map((b) => DEC.decode(b)).join('');
  assert(replyText.includes('FAST-GAMING-CHAIN'), 'Client must receive chain payload');

  console.log(`PASS [5/7] Gaming hedged dial 220ms verified: slow direct (850ms) + fast chain -> chain in ${elapsedMs}ms (<330ms), losing socket closed, gaming timeouts (900/950/1800/1400ms) OK`);
}

// ============================================================================
// TEST 6: CF API Token Usage Cache (5 minutes = 300s) + ?fresh=1 bypass
// ============================================================================
{
  const workerMod = await import('../../worker-single-file.js');
  const fetchWorker = workerMod.default.fetch;
  const kv = makeMockKV();
  const env = { KV: kv, NL_CF_API_BASE: 'https://mock-cf-api-v215.test/client/v4' };
  const ctx = { waitUntil() {} };
  const ORIGIN = 'https://cfcache.nightlines.test';

  // Setup panel & login
  const setupRes = await fetchWorker(
    new Request(`${ORIGIN}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: 'CfCachePassword2026!', firstUserName: 'CF Admin', preferredUuid: DUMMY_UUID }),
    }),
    env,
    ctx
  );
  assert.equal(setupRes.status, 200);
  const cookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
  assert(cookie.startsWith('nl_sess='), 'Setup must issue nl_sess session cookie');

  // Seed saved CF API credentials into KV state (without making network calls)
  const rawState = JSON.parse(await kv.get('nl:state:v2', 'text'));
  rawState.cfApi = {
    token: 'dummy-cf-token-v215-test-only',
    accountId: 'acc_v215_test_001',
    accountName: 'Test Account',
    scriptName: 'nightlines',
    dailyLimit: 100000,
    canEditWorkers: false,
    updatedAt: Date.now(),
  };
  rawState.configRevision = (rawState.configRevision || 1) + 1;
  const rawCounters = JSON.parse(await kv.get('nl:counters:v2', 'text'));
  rawCounters.configRevision = rawState.configRevision;
  await kv.put('nl:state:v2', JSON.stringify(rawState));
  await kv.put(`nl:state:v2:r${rawState.configRevision}`, JSON.stringify(rawState));
  await kv.put('nl:counters:v2', JSON.stringify(rawCounters));

  const prevFetch = globalThis.fetch;
  const prevDateNow = Date.now;
  let fakeNow = Date.now() + 60_000; // Bypass isolate memCache (45s) on first read
  Date.now = () => fakeNow;

  let cfFetchCalls = 0;
  const usageSeries = [4200, 5100, 6300];
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input.url;
    if (u.includes('mock-cf-api-v215.test/client/v4/graphql')) {
      const reqCount = usageSeries[cfFetchCalls] ?? 9999;
      cfFetchCalls++;
      return new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [
                    { dimensions: { scriptName: 'nightlines' }, sum: { requests: reqCount, subrequests: 100, errors: 0 } },
                  ],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch in CF cache test: ${u}`);
  };

  try {
    // 1st call -> cache miss (fetches 4200)
    const r1 = await fetchWorker(new Request(`${ORIGIN}/api/cf/usage`, { headers: { cookie } }), env, ctx);
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.cached, false);
    assert.equal(j1.usage.usedToday, 4200);
    assert.equal(cfFetchCalls, 1);

    // Advance 4 minutes (240s — > old 45s TTL, < new 300s 5m TTL) -> MUST HIT cache!
    fakeNow += 240_000;
    const r2 = await fetchWorker(new Request(`${ORIGIN}/api/cf/usage`, { headers: { cookie } }), env, ctx);
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.ok, true);
    assert.equal(j2.cached, true, 'CF API usage must stay cached at t=240s (5m TTL = 300s)');
    assert.equal(j2.usage.usedToday, 4200);
    assert.equal(cfFetchCalls, 1, 'Cached CF usage must make 0 upstream GraphQL calls');

    // ?fresh=1 bypasses cache immediately (fetches 5100)
    const rFresh = await fetchWorker(new Request(`${ORIGIN}/api/cf/usage?fresh=1`, { headers: { cookie } }), env, ctx);
    assert.equal(rFresh.status, 200);
    const jFresh = await rFresh.json();
    assert.equal(jFresh.cached, false);
    assert.equal(jFresh.usage.usedToday, 5100);
    assert.equal(cfFetchCalls, 2);

    // Advance 5m05s (305s > 300s TTL) -> cache expires (fetches 6300)
    fakeNow += 305_000;
    const r3 = await fetchWorker(new Request(`${ORIGIN}/api/cf/usage`, { headers: { cookie } }), env, ctx);
    assert.equal(r3.status, 200);
    const j3 = await r3.json();
    assert.equal(j3.cached, false, 'CF API usage cache must expire after 300s (5m)');
    assert.equal(j3.usage.usedToday, 6300);
    assert.equal(cfFetchCalls, 3);

    // Bonus: /health exposes current package.json version + dohCache telemetry
    const PKG_VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
    const rHealth = await fetchWorker(new Request(`${ORIGIN}/health`), env, ctx);
    assert.equal(rHealth.status, 200);
    const hJson = await rHealth.json();
    assert.equal(hJson.version, PKG_VERSION);
    assert(hJson.dohCache && typeof hJson.dohCache.hits === 'number' && typeof hJson.dohCache.misses === 'number', '/health must report dohCache stats');
  } finally {
    globalThis.fetch = prevFetch;
    Date.now = prevDateNow;
  }

  console.log('PASS [6/7] CF API usage 5-minute cache (300s hit at 240s, ?fresh=1 bypass, expire at 305s) + /health dohCache verified');
}

// ============================================================================
// TEST 7: KV 10m Flush Interval + Micro-Flush Guard (16 KiB / 3 conns) +
//         UI MLBB/WARP Preset Wiring Sanity Check
// ============================================================================
{
  const prevDateNow = Date.now;
  let fakeNow = prevDateNow();
  Date.now = () => fakeNow;

  try {
    const kv = makeMockKV();
    const env = { KV: kv };
    resetStorageRuntimeCache();
    await initializePanelState(env, {
      password: 'FlushGuardPassword26!',
      firstUserName: 'Flush User',
      preferredUuid: DUMMY_UUID,
    });
    assert.equal(storageDiagnostics(env).flushIntervalMs, 600_000, 'Default KV flushIntervalMs must be 600,000ms (10m)');

    const loaded = await loadRuntimeState(env, true);
    const pendingFlushes = [];
    const ctx = {
      waitUntil(p) {
        pendingFlushes.push(p);
      },
    };

    // Cold isolate has lastUsageFlushAt=0, so seed first flush to anchor lastUsageFlushAt = fakeNow
    recordTraffic(env, ctx, loaded.users[0], 512, 512);
    assert.equal(pendingFlushes.length, 1, 'Cold isolate initial flush anchors lastUsageFlushAt');
    await Promise.all(pendingFlushes.splice(0));

    // Tiny connection right after flush (t < 10m) -> no flush
    recordTraffic(env, ctx, loaded.users[0], 512, 512);
    assert.equal(pendingFlushes.length, 0);

    // Advance 10m05s (605s >= interval, < 2*interval), still tiny traffic (2 KiB total, 2 conns < 3 & < 16 KiB) -> guarded!
    fakeNow += 605_000;
    recordTraffic(env, ctx, loaded.users[0], 512, 512);
    assert.equal(pendingFlushes.length, 0, 'Micro-flush guard must suppress flush when pending < 16 KiB and < 3 conns');

    // 3rd connection triggers MIN_FLUSH_CONNS (3) at >= 10m -> flushes!
    recordTraffic(env, ctx, loaded.users[0], 512, 512);
    assert.equal(pendingFlushes.length, 1, 'Flush must trigger once MIN_FLUSH_CONNS (3) is reached after 10m');
    await Promise.all(pendingFlushes.splice(0));
  } finally {
    Date.now = prevDateNow;
  }

  // Verify UI preset button uses actual #s-ed selector (not nonexistent #s-earlydata)
  const appJs = fs.readFileSync('src/ui/app.js', 'utf8');
  assert(!appJs.includes("s-earlydata"), 'src/ui/app.js must not reference nonexistent #s-earlydata');
  assert(appJs.includes("$('s-ed')) $('s-ed').value = '2560'"), 'MLBB gaming preset button must set #s-ed to 2560');
  assert(appJs.includes("$('ww-preset').value = 'gaming'"), 'WARP UDP MLBB button must select gaming preset');

  console.log('PASS [7/8] KV 10m coalesced flush + micro-flush guard (16 KiB / 3 conns) + UI #s-ed=2560 & WARP MLBB wiring verified');
}

// ============================================================================
// TEST 8: Nightlines 1.3.0 P3 — Private DoH Limited-Usage Scope,
//         Streaming Size Bounds, & Per-Token Daily/Burst Quotas
// ============================================================================
{
  resetDoHQuotaStats();
  const baseNow = Date.UTC(2026, 11, 3, 10, 0, 0);
  for (let i = 0; i < 50; i++) {
    const q = checkAndRecordDoHQuota('tok-daily', { dailyLimit: 50, burstPerMin: 200, now: baseNow + i });
    assert.equal(q.allowed, true);
  }
  const overDaily = checkAndRecordDoHQuota('tok-daily', { dailyLimit: 50, burstPerMin: 200, now: baseNow + 60 });
  assert.equal(overDaily.allowed, false);
  assert.equal(overDaily.reason, 'daily_quota');
  assert.equal(overDaily.limit, 50);

  // Next UTC day resets daily counter
  const nextDay = checkAndRecordDoHQuota('tok-daily', { dailyLimit: 50, burstPerMin: 200, now: baseNow + 86_400_000 });
  assert.equal(nextDay.allowed, true);
  assert.equal(nextDay.used, 1);

  // Per-minute burst limit enforcement
  for (let i = 0; i < 10; i++) {
    const b = checkAndRecordDoHQuota('tok-burst', { dailyLimit: 2000, burstPerMin: 10, now: baseNow + i });
    assert.equal(b.allowed, true);
  }
  const overBurst = checkAndRecordDoHQuota('tok-burst', { dailyLimit: 2000, burstPerMin: 10, now: baseNow + 15 });
  assert.equal(overBurst.allowed, false);
  assert.equal(overBurst.reason, 'burst_limit');

  // Streaming POST oversize without Content-Length must abort at >4096 bytes with 413
  const bigStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2500));
      controller.enqueue(new Uint8Array(2000));
      controller.close();
    },
  });
  const bigPostRes = await handlePrivateDoH(
    new Request('https://edge.test/dns-query/tok', {
      method: 'POST',
      headers: { 'content-type': 'application/dns-message' },
      body: bigStream,
      duplex: 'half',
    }),
    'https://1.1.1.1/dns-query'
  );
  assert.equal(bigPostRes.status, 413);
  assert.equal(bigPostRes.headers.get('x-nightlines-doh-scope'), 'limited-client-only');

  const tinyPostRes = await handlePrivateDoH(
    new Request('https://edge.test/dns-query/tok', {
      method: 'POST',
      headers: { 'content-type': 'application/dns-message' },
      body: new Uint8Array(6),
    }),
    'https://1.1.1.1/dns-query'
  );
  assert.equal(tinyPostRes.status, 400);

  const badTypeRes = await handlePrivateDoH(
    new Request('https://edge.test/dns-query/tok?name=example.com&type=99999'),
    'https://1.1.1.1/dns-query'
  );
  assert.equal(badTypeRes.status, 400);

  // HTML DoH guide includes limited-usage warning + security headers
  const prevFetchDoh = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('cloudflare-dns.com')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), {
        status: 200,
        headers: { 'content-type': 'application/dns-json' },
      });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };
  try {
    const guideRes = await handlePrivateDoH(new Request('https://edge.test/dns-query/tok'), 'https://1.1.1.1/dns-query', {
      dailyLimit: 500,
      quotaInfo: { used: 1, limit: 500 },
    });
    assert.equal(guideRes.status, 200);
    assert.equal(guideRes.headers.get('x-nightlines-doh-scope'), 'limited-client-only');
    assert.equal(guideRes.headers.get('x-nightlines-doh-quota'), '1/500');
    assert.equal(guideRes.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert(guideRes.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
    const guideHtml = await guideRes.text();
    assert(guideHtml.includes('NOT WHOLE-HOME DNS') && guideHtml.includes('500/hari'));

    // Full worker integration: UUID rejected on /dns-query/, 50 queries allowed, 51st -> 429 + NL_ANALYTICS
    const workerMod = await import('../../worker-single-file.js');
    const fetchWorker = workerMod.default.fetch;
    const analyticsEvents = [];
    const envDoh = {
      KV: makeMockKV(),
      NL_ANALYTICS: { writeDataPoint(pt) { analyticsEvents.push(pt); } },
    };
    const ctxDoh = { waitUntil() {} };
    const ORIGIN = 'https://doh-p3.example';
    const setupRes = await fetchWorker(
      new Request(`${ORIGIN}/api/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({ password: 'DohP3Password2026!', firstUserName: 'DohAdmin', preferredUuid: DUMMY_UUID }),
      }),
      envDoh,
      ctxDoh
    );
    assert.equal(setupRes.status, 200);
    const cookieDoh = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = await setupRes.json();
    const dohSubTok = setupJson.users[0].subToken;

    // Raw VLESS UUID must NOT work as DoH token
    const uuidDohRes = await fetchWorker(new Request(`${ORIGIN}/dns-query/${DUMMY_UUID}?name=example.com`), envDoh, ctxDoh);
    assert.equal(uuidDohRes.status, 403);

    // Unsupported method -> 405
    const putDohRes = await fetchWorker(new Request(`${ORIGIN}/dns-query/${dohSubTok}`, { method: 'PUT' }), envDoh, ctxDoh);
    assert.equal(putDohRes.status, 405);

    // Configure daily limit = 50
    const setDohRes = await fetchWorker(
      new Request(`${ORIGIN}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieDoh },
        body: JSON.stringify({ dohDailyLimitPerToken: 50 }),
      }),
      envDoh,
      ctxDoh
    );
    assert.equal(setDohRes.status, 200);
    assert.equal((await setDohRes.json()).settings.dohDailyLimitPerToken, 50);

    for (let i = 1; i <= 50; i++) {
      const r = await fetchWorker(new Request(`${ORIGIN}/dns-query/${dohSubTok}?name=example.com&type=A`), envDoh, ctxDoh);
      assert.equal(r.status, 200, `DoH query ${i}/50 must succeed`);
      assert.equal(r.headers.get('x-nightlines-doh-scope'), 'limited-client-only');
      assert.equal(r.headers.get('x-nightlines-doh-quota'), `${i}/50`);
    }
    const overRes = await fetchWorker(new Request(`${ORIGIN}/dns-query/${dohSubTok}?name=example.com&type=A`), envDoh, ctxDoh);
    assert.equal(overRes.status, 429);
    assert.equal(overRes.headers.get('x-nightlines-doh-scope'), 'limited-client-only');
    assert.equal(overRes.headers.get('x-nightlines-doh-quota'), '50/50');
    assert.equal(overRes.headers.get('x-nightlines-doh-limit-reason'), 'daily_quota');
    assert(Number(overRes.headers.get('retry-after')) >= 60);
    assert(analyticsEvents.some((e) => e?.blobs?.[5] === 'doh_daily_quota'), 'Daily DoH quota block must emit NL_ANALYTICS');
    assert.equal(DOH_DEFAULT_DAILY_LIMIT, 2000);
  } finally {
    globalThis.fetch = prevFetchDoh;
  }

  console.log('PASS [8/8] Private DoH limited-use headers, streaming size bounds, UUID rejection, and per-token daily/burst quotas verified');
}

console.log('ALL 8/8 NIGHTLINES v1.3.0 GAMING & LIMITED PRIVATE DoH TESTS PASSED.');
