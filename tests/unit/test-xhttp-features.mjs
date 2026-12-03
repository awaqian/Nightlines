/**
 * NIGHTLINES v1.0.0 — Comprehensive Verification Suite:
 *   1. VLESS XHTTP inbound: stream-one zero-copy pipeTo() (handshake, bidirectional streaming, auth 403, Primary Chain fail-closed)
 *   2. VLESS XHTTP inbound: packet-up split GET downlink + out-of-order POST sequence reordering + DELETE teardown
 *   3. VLESS XHTTP subscription export: XMUX (maxConcurrency, hMaxRequestTimes, hMaxReusableSecs) + asymmetric downloadSettings
 *   4. Native Workers Rate Limiting API (env.RATE_LIMITER mock + fail-safe + KV-only fallback without binding)
 *   5. Workers Analytics Engine (writeDataPoint mock for routes/RTT/failures + strict no-op without binding)
 *   6. ECH On/Off toggle + echConfigList / DNS HTTPS export + ?profile=ech-on & ?profile=ech-off-frag presets
 *   7. WARP-on-WARP (WoW) 2-hop chaining export (Xray dialerProxy + Sing-box detour) + AmneziaWG preservation
 *   8. NightlinesCoordinator native RPC getStatus() + wrangler.toml optional binding & Smart Placement invariants
 *
 * Uses ONLY dummy UUID 11111111-1111-4111-8111-111111111111.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  DEFAULT_SETTINGS,
  checkNativeLoginRateLimit,
  clearLoginFailures,
  findKV,
  hasAnalyticsEngine,
  hasRateLimiter,
  initializePanelState,
  resetStorageRuntimeCache,
  sanitizeSettings,
} from '../../src/core/storage.js';
import {
  buildClashYaml,
  buildSingboxConfig,
  buildXrayConfigs,
  serveSubscription,
} from '../../src/core/sub.js';
import {
  clearXhttpSessions,
  emitRouteAnalytics,
  handleTunnelXhttp,
  parseXhttpRoute,
  startTcpSession,
} from '../../src/core/protocols.js';
import {
  NightlinesCoordinator,
  coordinatorCall,
} from '../../src/core/coordinator.js';
import workerEntry from '../../src/core/worker.js';

const DUMMY_UUID = '11111111-1111-4111-8111-111111111111';
const WRONG_UUID = '22222222-2222-4222-8222-222222222222';
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function buildVlessFrame(uuid, host, port, payload = new Uint8Array(0), cmd = 1) {
  const hex = uuid.replace(/-/g, '');
  const hostBytes = ENC.encode(host);
  const out = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 1 + hostBytes.length + payload.byteLength);
  let p = 0;
  out[p++] = 0; // version 0
  for (let i = 0; i < 16; i++) out[p++] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  out[p++] = 0; // addon len
  out[p++] = cmd; // 1=TCP, 2=UDP
  out[p++] = (port >> 8) & 0xff;
  out[p++] = port & 0xff;
  out[p++] = 2; // domain
  out[p++] = hostBytes.length;
  out.set(hostBytes, p);
  p += hostBytes.length;
  if (payload.byteLength > 0) out.set(payload, p);
  return out;
}

function makeEchoSocket({ failOpen = null, prefixReply = 'ECHO:' } = {}) {
  const received = [];
  let downController = null;
  let closed = false;
  let resolveClosed;
  const closedPromise = new Promise((r) => { resolveClosed = r; });

  const opened = failOpen
    ? Promise.reject(failOpen instanceof Error ? failOpen : new Error(String(failOpen)))
    : Promise.resolve({ remoteAddress: 'mock-echo:443' });
  opened.catch(() => {});

  const readable = new ReadableStream({
    start(controller) {
      downController = controller;
    },
  });

  const writable = new WritableStream({
    write(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      received.push(bytes.slice());
      if (downController && !closed) {
        const reply = ENC.encode(prefixReply + DEC.decode(bytes));
        downController.enqueue(reply);
      }
    },
    close() {
      if (!closed) {
        closed = true;
        try { downController?.close(); } catch {}
        resolveClosed();
      }
    },
  });

  return {
    opened,
    closed: closedPromise,
    readable,
    writable,
    received,
    close() {
      if (!closed) {
        closed = true;
        try { downController?.close(); } catch {}
        resolveClosed();
      }
    },
  };
}

function makeMockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      const t = typeof type === 'object' && type ? type.type : type;
      return t === 'json' ? JSON.parse(val) : val;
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

function makeTestUser() {
  return {
    id: 'u-v217',
    name: 'Audit Tester',
    uuid: DUMMY_UUID,
    trojanPassword: 'AuditTrojanPass2026!',
    subToken: 'auditv217token01',
    enabled: true,
    usedBytes: 0,
    usedUpBytes: 0,
    usedDownBytes: 0,
    limitBytes: 0,
    effectiveExpiresAt: 0,
  };
}

let passed = 0;

// ---------------------------------------------------------------------------
// 1. VLESS XHTTP stream-one: handshake, bidirectional streaming via pipeTo(),
//    auth rejection (403), Primary Chain fail-closed, and Analytics Engine write
// ---------------------------------------------------------------------------
{
  const parsedS1 = parseXhttpRoute('/xhttp', '/xhttp');
  assert.equal(parsedS1.matched, true);
  assert.equal(parsedS1.mode, 'stream-one');

  const parsedPUGet = parseXhttpRoute('/xhttp/11111111-1111-4111-8111-111111111111', '/xhttp');
  assert.equal(parsedPUGet.matched, true);
  assert.equal(parsedPUGet.mode, 'packet-up');
  assert.equal(parsedPUGet.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(parsedPUGet.seq, -1);

  const parsedPUPost = parseXhttpRoute('/xhttp/11111111-1111-4111-8111-111111111111/3', '/xhttp');
  assert.equal(parsedPUPost.matched, true);
  assert.equal(parsedPUPost.mode, 'packet-up');
  assert.equal(parsedPUPost.seq, 3);

  const user = makeTestUser();
  const dataPoints = [];
  const mockEnv = {
    NL_ANALYTICS: {
      writeDataPoint(dp) { dataPoints.push(dp); },
    },
  };
  const waitPromises = [];
  const mockCtx = { waitUntil(p) { waitPromises.push(p); } };

  // 1a. Bidirectional streaming over stream-one (initial payload in header + second streamed chunk)
  let echoSock = null;
  const runtime = {
    settings: { ...DEFAULT_SETTINGS, enableVless: true, enableXhttp: true, xhttpPath: '/xhttp', chainProxy: '' },
    users: [user],
    deps: {
      connect: async (host, port) => {
        assert.equal(host, 'example.com');
        assert.equal(port, 443);
        echoSock = makeEchoSocket();
        return echoSock;
      },
    },
  };

  const frame1 = buildVlessFrame(DUMMY_UUID, 'example.com', 443, ENC.encode('HELLO-1|'));
  const chunk2 = ENC.encode('WORLD-2');
  const reqStream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(frame1);
      setTimeout(() => {
        ctrl.enqueue(chunk2);
        ctrl.close();
      }, 15);
    },
  });

  const req = new Request('https://edge.example/xhttp', {
    method: 'POST',
    body: reqStream,
    duplex: 'half',
    headers: { 'content-type': 'application/octet-stream' },
  });

  const res = await handleTunnelXhttp(req, mockEnv, mockCtx, runtime);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-nightlines-transport'), 'xhttp-stream-one');
  assert.equal(res.headers.get('x-nightlines-route'), 'direct');

  const outBytes = new Uint8Array(await res.arrayBuffer());
  await Promise.allSettled(waitPromises);
  // First 2 bytes MUST be VLESS response header [0, 0]
  assert.equal(outBytes[0], 0);
  assert.equal(outBytes[1], 0);
  const bodyText = DEC.decode(outBytes.subarray(2));
  assert.equal(bodyText, 'ECHO:HELLO-1|ECHO:WORLD-2');
  assert.equal(echoSock.received.length, 2);

  // Analytics Engine recorded the direct XHTTP route
  assert.equal(dataPoints.length, 1);
  assert.equal(dataPoints[0].indexes[0], 'direct');
  assert.equal(dataPoints[0].blobs[2], 'xhttp-stream-one');
  assert.equal(dataPoints[0].blobs[3], 'ok');
  assert(dataPoints[0].doubles[0] >= 1, 'RTT must be positive');

  // 1b. Unauthorized UUID rejected with 403
  const badReq = new Request('https://edge.example/xhttp', {
    method: 'POST',
    body: buildVlessFrame(WRONG_UUID, 'example.com', 443, ENC.encode('NOPE')),
    duplex: 'half',
  });
  const badRes = await handleTunnelXhttp(badReq, mockEnv, mockCtx, runtime);
  assert.equal(badRes.status, 403);

  // 1c. Primary Chain fail-closed anti-leak honored on XHTTP
  let directCalledOnChain = false;
  const chainRuntime = {
    settings: { ...DEFAULT_SETTINGS, enableVless: true, xhttpPath: '/xhttp', chainProxy: 'socks5://127.0.0.1:1080', chainMode: 'primary' },
    users: [user],
    deps: {
      connect: async () => { directCalledOnChain = true; return makeEchoSocket(); },
      connectChain: async () => { throw new Error('SOCKS5 CONNECT ditolak: 1'); },
    },
  };
  const chainReq = new Request('https://edge.example/xhttp', {
    method: 'POST',
    body: buildVlessFrame(DUMMY_UUID, 'example.com', 443, ENC.encode('TEST')),
    duplex: 'half',
  });
  const chainRes = await handleTunnelXhttp(chainReq, mockEnv, mockCtx, chainRuntime);
  assert.equal(chainRes.status, 502);
  assert.equal(directCalledOnChain, false, 'XHTTP Primary Chain must NEVER leak to direct');
  assert.equal(dataPoints.length, 2);
  assert.equal(dataPoints[1].indexes[0], 'none');
  assert.equal(dataPoints[1].blobs[3], 'fail');

  passed++;
  console.log('PASS [1/8] VLESS XHTTP stream-one: handshake, zero-copy bidirectional pipeTo(), 403 auth, fail-closed chain, Analytics Engine');
}

// ---------------------------------------------------------------------------
// 2. VLESS XHTTP packet-up: GET downlink + out-of-order POST seq reordering
// ---------------------------------------------------------------------------
{
  clearXhttpSessions();
  const user = makeTestUser();
  const waitPromises = [];
  const mockCtx = { waitUntil(p) { waitPromises.push(p); } };
  const runtime = {
    settings: { ...DEFAULT_SETTINGS, enableVless: true, xhttpPath: '/xhttp', chainProxy: '' },
    users: [user],
    deps: {
      connect: async () => makeEchoSocket({ prefixReply: 'PU:' }),
    },
  };

  const sid = 'session_12345678';
  // Start GET downlink first
  const getRes = await handleTunnelXhttp(new Request(`https://edge.example/xhttp/${sid}`, { method: 'GET' }), {}, mockCtx, runtime);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('x-nightlines-transport'), 'xhttp-packet-up');

  // Send seq=1 BEFORE seq=0 to verify strict sequence reordering!
  const p1 = await handleTunnelXhttp(
    new Request(`https://edge.example/xhttp/${sid}/1`, { method: 'POST', body: ENC.encode('SECOND') }),
    {},
    mockCtx,
    runtime
  );
  assert.equal(p1.status, 200);

  // Send seq=0 carrying VLESS header + first payload
  const p0 = await handleTunnelXhttp(
    new Request(`https://edge.example/xhttp/${sid}/0`, {
      method: 'POST',
      body: buildVlessFrame(DUMMY_UUID, 'target.test', 443, ENC.encode('FIRST|')),
    }),
    {},
    mockCtx,
    runtime
  );
  assert.equal(p0.status, 200);
  assert.equal(p0.headers.get('x-nightlines-route'), 'direct');

  // Send empty FIN packet seq=2 to close uplink half-open
  const p2 = await handleTunnelXhttp(
    new Request(`https://edge.example/xhttp/${sid}/2`, { method: 'POST', body: new Uint8Array(0) }),
    {},
    mockCtx,
    runtime
  );
  assert.equal(p2.status, 200);

  const downBytes = new Uint8Array(await getRes.arrayBuffer());
  await Promise.allSettled(waitPromises);
  assert.equal(downBytes[0], 0);
  assert.equal(downBytes[1], 0);
  assert.equal(DEC.decode(downBytes.subarray(2)), 'PU:FIRST|PU:SECOND');

  // DELETE cleanup returns 204
  const delRes = await handleTunnelXhttp(new Request(`https://edge.example/xhttp/${sid}`, { method: 'DELETE' }), {}, mockCtx, runtime);
  assert.equal(delRes.status, 204);

  clearXhttpSessions();
  passed++;
  console.log('PASS [2/8] VLESS XHTTP packet-up: GET downlink, out-of-order seq reordering (1 before 0), FIN close, DELETE cleanup');
}

// ---------------------------------------------------------------------------
// 3. VLESS XHTTP + XMUX + Asymmetric downloadSettings subscription exports
// ---------------------------------------------------------------------------
{
  const user = makeTestUser();
  // Default settings: enableXhttp is false -> 0 XHTTP nodes (preserves v2.16 backwards compatibility)
  const defaultXray = buildXrayConfigs(user, DEFAULT_SETTINGS, 'panel.example.com');
  assert(defaultXray.every((c) => c.outbounds[0].streamSettings.network === 'ws'), 'Default settings must remain WS-only');

  // Enabled XHTTP + custom XMUX + asymmetric downloadSettings
  const xSettings = sanitizeSettings({
    enableXhttp: true,
    xhttpPath: '/split-edge',
    xhttpMode: 'packet-up',
    xhttpXmuxMaxConcurrency: '8-16',
    xhttpXmuxHMaxRequestTimes: '400-800',
    xhttpXmuxHMaxReusableSecs: '900-1800',
    xhttpDownloadHost: 'dl-cdn.example.com:8443',
    xhttpDownloadPath: '/dl-edge',
  });
  assert.equal(xSettings.enableXhttp, true);
  assert.equal(xSettings.xhttpPath, '/split-edge');
  assert.equal(xSettings.xhttpMode, 'packet-up');

  const xConfigs = buildXrayConfigs(user, xSettings, 'panel.example.com');
  const xhttpProfile = xConfigs.find((c) => c.outbounds[0].streamSettings.network === 'xhttp');
  assert(xhttpProfile, 'Xray export must include VLESS XHTTP profile when enableXhttp=true');
  const xs = xhttpProfile.outbounds[0].streamSettings.xhttpSettings;
  assert.equal(xs.path, '/split-edge');
  assert.equal(xs.mode, 'packet-up');
  assert.equal(xs.extra.xmux.maxConcurrency, '8-16');
  assert.equal(xs.extra.xmux.hMaxRequestTimes, '400-800');
  assert.equal(xs.extra.xmux.hMaxReusableSecs, '900-1800');
  assert.equal(xs.extra.downloadSettings.address, 'dl-cdn.example.com');
  assert.equal(xs.extra.downloadSettings.port, 8443);
  assert.equal(xs.extra.downloadSettings.network, 'xhttp');
  assert.equal(xs.extra.downloadSettings.xhttpSettings.path, '/dl-edge');

  // Raw URI export via ?profile=xhttp
  const rawRes = serveSubscription(new Request(`https://panel.example.com/sub/${user.subToken}?format=raw&profile=xhttp`), user, DEFAULT_SETTINGS, {});
  const rawText = await rawRes.text();
  const xUri = rawText.split('\n').find((l) => l.includes('type=xhttp'));
  assert(xUri, 'Raw URI export with ?profile=xhttp must include type=xhttp VLESS URI');
  const parsedUri = new URL(xUri);
  assert.equal(parsedUri.searchParams.get('type'), 'xhttp');
  assert.equal(parsedUri.searchParams.get('path'), '/xhttp');
  const extraObj = JSON.parse(parsedUri.searchParams.get('extra'));
  assert.equal(extraObj.xmux.maxConcurrency, '16-32');

  // Sing-box and Clash cleanly filter out XHTTP nodes (only WS exported)
  const sb = buildSingboxConfig(user, xSettings, 'panel.example.com');
  assert(sb.outbounds.filter((o) => o.type === 'vless').every((o) => o.transport.type === 'ws'));
  const clash = buildClashYaml(user, xSettings, 'panel.example.com');
  assert(!clash.includes('network: xhttp'));

  passed++;
  console.log('PASS [3/8] VLESS XHTTP export: XMUX (maxConcurrency/hMaxRequestTimes/hMaxReusableSecs), asymmetric downloadSettings, URI & Sing-box/Clash guard');
}

// ---------------------------------------------------------------------------
// 4. Native Workers Rate Limiting API (mock binding + throw fail-safe + KV-only fallback)
// ---------------------------------------------------------------------------
{
  resetStorageRuntimeCache();
  clearLoginFailures('203.0.113.55');
  const kv = makeMockKV();
  await initializePanelState(
    { KV: kv },
    { password: 'StrongPassword123!', firstUserName: 'Admin', preferredUuid: DUMMY_UUID }
  );

  // 4a. findKV never confuses RATE_LIMITER or NL_ANALYTICS with KV
  const fakeRL = { limit: async () => ({ success: true }), get: async () => null, put: async () => {}, delete: async () => {} };
  const fakeAE = { writeDataPoint: () => {}, get: async () => null, put: async () => {}, delete: async () => {} };
  assert.equal(findKV({ RATE_LIMITER: fakeRL, NL_ANALYTICS: fakeAE }).name, 'MEMORY');
  assert.equal(hasRateLimiter({ RATE_LIMITER: fakeRL }), true);
  assert.equal(hasRateLimiter({}), false);
  assert.equal(hasAnalyticsEngine({ NL_ANALYTICS: fakeAE }), true);
  assert.equal(hasAnalyticsEngine({}), false);

  // 4b. Mock RATE_LIMITER blocks on 3rd request (sub-ms PoP check)
  let rlCalls = 0;
  const seenKeys = [];
  const aeEvents = [];
  const envWithRL = {
    KV: kv,
    RATE_LIMITER: {
      async limit({ key }) {
        rlCalls++;
        seenKeys.push(key);
        return { success: rlCalls <= 2 };
      },
    },
    NL_ANALYTICS: {
      writeDataPoint(dp) { aeEvents.push(dp); },
    },
  };

  for (let i = 0; i < 3; i++) {
    const req = new Request('https://panel.example/api/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://panel.example',
        'cf-connecting-ip': '203.0.113.55',
      },
      body: JSON.stringify({ password: 'WrongPassword!' }),
    });
    const res = await workerEntry.fetch(req, envWithRL, {});
    if (i < 2) {
      assert.equal(res.status, 401);
    } else {
      assert.equal(res.status, 429, '3rd login attempt must be blocked by env.RATE_LIMITER');
      assert.equal(res.headers.get('retry-after'), '60');
    }
  }
  assert.equal(rlCalls, 3);
  assert(!seenKeys[0].includes('203.0.113.55'), 'Rate limit key must hash raw IP');
  assert.equal(aeEvents.length, 1);
  assert.equal(aeEvents[0].indexes[0], 'ratelimit');

  // 4c. Health endpoint & doh-miss/sub-miss rate-limit analytics emit
  const hWith = await (await workerEntry.fetch(new Request('https://panel.example/health'), envWithRL, {})).json();
  assert.equal(hWith.rateLimiterBound, true);
  assert.equal(hWith.analyticsBound, true);

  const dohDenyRes = await workerEntry.fetch(
    new Request('https://panel.example/dns-query/invalid-token-123', {
      headers: { 'cf-connecting-ip': '203.0.113.56' },
    }),
    envWithRL,
    {}
  );
  assert.equal(dohDenyRes.status, 429);
  const subDenyRes = await workerEntry.fetch(
    new Request('https://panel.example/sub/invalid-token-123', {
      headers: { 'cf-connecting-ip': '203.0.113.57' },
    }),
    envWithRL,
    {}
  );
  assert.equal(subDenyRes.status, 429);
  assert.equal(aeEvents.length, 3);
  assert.equal(aeEvents[1].blobs[2], 'doh');
  assert.equal(aeEvents[1].blobs[5], 'doh_rate_limited');
  assert.equal(aeEvents[2].blobs[4], '/sub');
  assert.equal(aeEvents[2].blobs[5], 'sub_rate_limited');

  // 4c2. Authenticated /api/bootstrap & /api/routes expose observability summary (bound vs unbound)
  const loginOk = await workerEntry.fetch(
    new Request('https://panel.example/api/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://panel.example',
        'cf-connecting-ip': '203.0.113.99',
      },
      body: JSON.stringify({ password: 'StrongPassword123!' }),
    }),
    { KV: kv },
    {}
  );
  assert.equal(loginOk.status, 200);
  const cookiePair = (loginOk.headers.get('set-cookie') || '').split(';')[0];
  const bootBound = await (await workerEntry.fetch(
    new Request('https://panel.example/api/bootstrap', { headers: { cookie: cookiePair } }),
    envWithRL,
    {}
  )).json();
  assert.equal(bootBound.observability?.analyticsBound, true);
  assert.equal(bootBound.observability?.analyticsDataset, 'nightlines_metrics');
  assert.equal(bootBound.observability?.rateLimiterBound, true);
  assert(bootBound.observability?.dohCache && typeof bootBound.observability.dohCache.hits === 'number');

  const routesBound = await (await workerEntry.fetch(
    new Request('https://panel.example/api/routes', { headers: { cookie: cookiePair } }),
    envWithRL,
    {}
  )).json();
  assert.equal(routesBound.observability?.analyticsBound, true);
  const routesUnbound = await (await workerEntry.fetch(
    new Request('https://panel.example/api/routes', { headers: { cookie: cookiePair } }),
    { KV: kv },
    {}
  )).json();
  assert.equal(routesUnbound.observability?.analyticsBound, false);
  assert.equal(routesUnbound.observability?.rateLimiterBound, false);

  // 4d. Fallback WITHOUT RATE_LIMITER (KV-only install) must NOT crash & still rate-limit after 6 failures
  clearLoginFailures('198.51.100.77');
  const envKvOnly = { KV: kv };
  const hWithout = await (await workerEntry.fetch(new Request('https://panel.example/health'), envKvOnly, {})).json();
  assert.equal(hWithout.rateLimiterBound, false);
  assert.equal(hWithout.analyticsBound, false);

  for (let i = 0; i < 7; i++) {
    const req = new Request('https://panel.example/api/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://panel.example',
        'cf-connecting-ip': '198.51.100.77',
      },
      body: JSON.stringify({ password: 'WrongPassword!' }),
    });
    const res = await workerEntry.fetch(req, envKvOnly, {});
    if (i < 6) assert.equal(res.status, 401);
    else assert.equal(res.status, 429, 'KV-only fallback must block after 6 failed attempts');
  }

  // 4e. Fail-safe when RATE_LIMITER throws
  clearLoginFailures('198.51.100.88');
  const throwCheck = await checkNativeLoginRateLimit(
    { RATE_LIMITER: { limit: async () => { throw new Error('edge RL outage'); } } },
    '198.51.100.88'
  );
  assert.equal(throwCheck.allowed, true);
  assert.equal(throwCheck.source, 'memory');

  passed++;
  console.log('PASS [4/8] Native Rate Limiting API: mock binding 429, hashed keys, throw fail-safe, KV-only fallback without crash');
}

// ---------------------------------------------------------------------------
// 5. Workers Analytics Engine: writeDataPoint mock on WS startTcpSession + no-op
// ---------------------------------------------------------------------------
{
  // Strict no-op when binding absent
  assert.equal(emitRouteAnalytics({}, { route: 'direct', ok: true }), false);
  assert.equal(emitRouteAnalytics(null, { route: 'direct', ok: true }), false);

  const points = [];
  const envAE = { NL_ANALYTICS: { writeDataPoint(dp) { points.push(dp); } } };
  const mockWs = {
    readyState: 1,
    send() {},
    close() { this.readyState = 3; },
  };
  const payload = ENC.encode('GET / HTTP/1.1\r\nHost: ok.test\r\n\r\n');
  const remote = {
    socket: null,
    activeSocket: null,
    confirmed: false,
    canFallback: true,
    dead: false,
    replayChunks: [payload],
    replayBytes: payload.byteLength,
  };

  const sessRes = await startTcpSession({
    remote,
    addressRemote: 'ok.test',
    portRemote: 443,
    ws: mockWs,
    responseHeader: new Uint8Array([0, 0]),
    settings: { ...DEFAULT_SETTINGS, chainProxy: '' },
    env: envAE,
    transport: 'ws',
    deps: {
      connect: async () => {
        const sock = makeEchoSocket({ prefixReply: 'HTTP/1.1 200 OK\r\n\r\n' });
        setTimeout(() => sock.close(), 20);
        return sock;
      },
    },
  });
  assert.equal(sessRes.ok, true);
  assert.equal(sessRes.route, 'direct');
  assert.equal(points.length, 1);
  assert.equal(points[0].indexes[0], 'direct');
  assert.equal(points[0].blobs[2], 'ws');
  assert.equal(points[0].blobs[3], 'ok');
  assert(points[0].doubles[0] >= 1);

  passed++;
  console.log('PASS [5/8] Workers Analytics Engine: writeDataPoint emits route/RTT/status on WS & no-op when unbound');
}

// ---------------------------------------------------------------------------
// 6. ECH On/Off toggle + echConfigList / DNS HTTPS export + regional profiles
// ---------------------------------------------------------------------------
{
  const user = makeTestUser();
  assert.equal(DEFAULT_SETTINGS.enableECH, false, 'ECH must default to OFF for Russia/TSPU safety');
  assert.equal(sanitizeSettings({ enableECH: true }).enableECH, true, 'sanitizeSettings must preserve enableECH=true');
  assert.equal(sanitizeSettings({ enableECH: false }).enableECH, false);

  // Default OFF -> zero ECH fields across Xray, Sing-box, Clash
  const offXray = buildXrayConfigs(user, DEFAULT_SETTINGS, 'edge.example.com');
  assert.equal(offXray[0].outbounds[0].streamSettings.tlsSettings.echConfigList, undefined);
  const offSb = buildSingboxConfig(user, DEFAULT_SETTINGS, 'edge.example.com');
  assert.equal(offSb.outbounds.find((o) => o.type === 'vless').tls.ech, undefined);
  const offClash = buildClashYaml(user, DEFAULT_SETTINGS, 'edge.example.com');
  assert(!offClash.includes('ech-opts:'));

  // Profile ?profile=ech-on -> auto DoH ECH config exported in Xray, Sing-box, Clash, URI
  const echOnXrayRes = serveSubscription(new Request(`https://edge.example.com/sub/${user.subToken}?format=xray&profile=ech-on`), user, DEFAULT_SETTINGS, {});
  const echOnXray = JSON.parse(await echOnXrayRes.text());
  assert.equal(echOnXray[0].outbounds[0].streamSettings.tlsSettings.echConfigList, 'edge.example.com+https://1.1.1.1/dns-query');
  assert.equal(echOnXray[0].outbounds.some((o) => o.tag === 'fragment'), false, 'ech-on profile disables fragment');

  const echOnSbRes = serveSubscription(new Request(`https://edge.example.com/sub/${user.subToken}?format=singbox&profile=ech-on`), user, DEFAULT_SETTINGS, {});
  const echOnSb = JSON.parse(await echOnSbRes.text());
  const sbVless = echOnSb.outbounds.find((o) => o.type === 'vless');
  assert.equal(sbVless.tls.ech.enabled, true);
  assert.equal(sbVless.tls.ech.query_server_name, 'edge.example.com');

  const echOnClashRes = serveSubscription(new Request(`https://edge.example.com/sub/${user.subToken}?format=clash&profile=ech-on`), user, DEFAULT_SETTINGS, {});
  const echOnClash = await echOnClashRes.text();
  assert(echOnClash.includes('ech-opts:'));
  assert(echOnClash.includes('enable: true'));

  // Custom base64 echConfigList
  const customEch = sanitizeSettings({ enableECH: true, echConfigList: 'AEb+DQBCKwAgACAB' });
  const customXray = buildXrayConfigs(user, customEch, 'edge.example.com');
  assert.equal(customXray[0].outbounds[0].streamSettings.tlsSettings.echConfigList, 'AEb+DQBCKwAgACAB');
  const customSb = buildSingboxConfig(user, customEch, 'edge.example.com');
  assert.deepEqual(customSb.outbounds.find((o) => o.type === 'vless').tls.ech.config, ['AEb+DQBCKwAgACAB']);

  // Profile ?profile=ech-off-frag (Russia TSPU preset) -> ECH OFF + Fragment ON
  const ruRes = serveSubscription(new Request(`https://edge.example.com/sub/${user.subToken}?format=xray&profile=ech-off-frag`), user, { ...DEFAULT_SETTINGS, enableECH: true }, {});
  const ruXray = JSON.parse(await ruRes.text());
  assert.equal(ruXray[0].outbounds[0].streamSettings.tlsSettings.echConfigList, undefined);
  assert.equal(ruXray[0].outbounds[0].streamSettings.sockopt.dialerProxy, 'fragment');

  passed++;
  console.log('PASS [6/8] ECH export & toggle: default OFF, ech-on (Xray/Sing-box/Clash/custom base64), ech-off-frag (Russia TSPU preset)');
}

// ---------------------------------------------------------------------------
// 7. WARP-on-WARP (WoW) 2-hop chaining export + AmneziaWG preservation
// ---------------------------------------------------------------------------
{
  const sandbox = { globalThis: {}, crypto: globalThis.crypto, URL, URLSearchParams, atob, btoa, Uint8Array, Array, Number, String, Object, JSON, Error };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync('src/ui/warp-core.js', 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync('src/ui/warp-extra.js', 'utf8'), sandbox);
  const NLWarp = sandbox.NLWarp;
  assert.equal(typeof NLWarp.buildWoW, 'function', 'NLWarp.buildWoW must be exported');

  const keyA = Buffer.alloc(32, 0x11).toString('base64');
  const pubA = Buffer.alloc(32, 0x22).toString('base64');
  const keyB = Buffer.alloc(32, 0x33).toString('base64');
  const pubB = Buffer.alloc(32, 0x44).toString('base64');
  const acc1 = { kind: 'wireguard', private_key: keyA, peer_public_key: pubA, addresses: ['172.16.0.2/32', '2606:4700:110:8a36::2/128'], endpoint: '162.159.192.1:2408' };
  const acc2 = { kind: 'wireguard', private_key: keyB, peer_public_key: pubB, addresses: ['172.16.0.3/32'], endpoint: '162.159.193.1:2408' };

  // Existing AmneziaWG export remains intact
  const awgConf = NLWarp.build(acc1, { awg: true, jc: 5, jmin: 40, jmax: 80, cps: ['deadbeef'] }, 'conf');
  assert(awgConf.text.includes('Jc = 5'));
  assert(awgConf.text.includes('I1 = <b 0xdeadbeef>'));

  // WARP-on-WARP Xray JSON export
  const wowXray = JSON.parse(NLWarp.buildWoW(acc1, acc2, { entryEndpoint: '162.159.192.1:2408', exitEndpoint: '162.159.193.1:2408' }, 'xray').text);
  assert.equal(wowXray.outbounds[0].tag, 'warp-exit');
  assert.equal(wowXray.outbounds[0].streamSettings.sockopt.dialerProxy, 'warp-entry');
  assert.equal(wowXray.outbounds[1].tag, 'warp-entry');

  // WARP-on-WARP Sing-box JSON export
  const wowSb = JSON.parse(NLWarp.buildWoW(acc1, acc2, { entryEndpoint: '162.159.192.1:2408', exitEndpoint: '162.159.193.1:2408' }, 'singbox').text);
  assert.equal(wowSb.outbounds[0].tag, 'warp-exit');
  assert.equal(wowSb.outbounds[0].detour, 'warp-entry');
  assert.equal(wowSb.route.final, 'warp-exit');

  passed++;
  console.log('PASS [7/8] WARP-on-WARP (WoW) 2-hop export (Xray dialerProxy + Sing-box detour) & AmneziaWG preserved');
}

// ---------------------------------------------------------------------------
// 8. NightlinesCoordinator native RPC getStatus() & wrangler.toml invariants
// ---------------------------------------------------------------------------
{
  const syncMap = new Map();
  const mockCtx = {
    storage: {
      kv: {
        get: (k) => syncMap.get(k),
        put: (k, v) => syncMap.set(k, v),
        delete: (k) => syncMap.delete(k),
      },
      transactionSync: (fn) => fn(),
    },
  };
  const coord = new NightlinesCoordinator(mockCtx, {});
  let fetchCalled = false;
  const mockEnv = {
    NL_COORDINATOR: {
      idFromName: () => 'id-1',
      get: () => ({
        getStatus: () => coord.getStatus(),
        fetch: async () => { fetchCalled = true; return new Response('{}'); },
      }),
    },
  };
  const status = await coordinatorCall(mockEnv, '/status');
  assert.equal(status.ok, true);
  assert.equal(status.rpc, true);
  assert.equal(status.syncKv, true);
  assert.equal(status.locationHint, 'apac');
  assert.equal(fetchCalled, false, 'coordinatorCall must invoke native RPC directly without stub.fetch');

  // Verify wrangler.toml & wrangler.central.toml active bindings and Smart Placement (no region/hint pin)
  for (const f of ['wrangler.toml', 'config/wrangler.central.toml']) {
    const txt = fs.readFileSync(f, 'utf8');
    assert(/^\s*\[\[ratelimits\]\]/m.test(txt), `${f} must configure [[ratelimits]] binding`);
    assert(/^\s*\[\[analytics_engine_datasets\]\]/m.test(txt), `${f} must activate [[analytics_engine_datasets]] binding`);
    assert(/^\s*binding\s*=\s*"NL_ANALYTICS"/m.test(txt), `${f} must bind NL_ANALYTICS`);
    assert(/^\s*dataset\s*=\s*"nightlines_metrics"/m.test(txt), `${f} must set dataset = "nightlines_metrics"`);
    const placementMatch = txt.match(/^\s*\[placement\]\s*\n([\s\S]*?)(?=^\s*\[|$)/m);
    assert(placementMatch, `${f} must contain a [placement] section`);
    const placementBody = placementMatch[1]
      .split('\n')
      .map((line) => line.replace(/#.*$/, '').trim())
      .filter(Boolean);
    assert(
      placementBody.some((line) => /^mode\s*=\s*"smart"$/.test(line)),
      `${f} [placement] must set mode = "smart"`
    );
    assert(
      !placementBody.some((line) => /^(region|hint|host|hostname)\s*=/.test(line)),
      `${f} [placement] must NOT pin region, hint, host, or hostname`
    );
  }

  passed++;
  console.log('PASS [8/8] NightlinesCoordinator native RPC getStatus(), wrangler optional bindings & Smart Placement (mode="smart", no region/hint pin)');
}

console.log(`ALL ${passed}/8 v1.0.0 VERIFICATION TESTS PASSED`);
