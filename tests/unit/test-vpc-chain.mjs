/**
 * NIGHTLINES v1.2.0 — Workers VPC Networks Outbound Chain Unit Suite
 *
 * Verifies:
 *  1. Storage defaults & sanitization (`chainViaVpc: false`, `chainVpcHost: ''`, Standalone clears both)
 *  2. `hasVpcBinding`, `parseVpcHostOverride`, `getVpcConnect` ("host:port", receiver preservation, missing binding, TLS reject)
 *  3. `startTcpSession` via VPC: dials `env.NL_VPC.connect("host:port")`, NEVER calls global `connect`
 *  4. Fail-closed without fallback: missing `env.NL_VPC` fails explicitly in 1 try with 0 global `connect` calls
 *  5. HTTPS chain rejected when `chainViaVpc` is active (plaintext TCP only)
 *  6. `probeOutboundEndpoint` aware of VPC (`viaVpc: true`, internal host override, fail-closed)
 *  7. Standalone & public (non-VPC) chain behavior unchanged (`vpcCalls === 0`)
 *  8. Worker HTTP endpoints: `GET /api/routes` (`vpcBound`), `PUT /api/settings` validation, `POST /api/test-proxyip` via VPC
 */

import assert from 'node:assert/strict';
import {
  buildOutboundRoutePlan,
  getVpcConnect,
  hasVpcBinding,
  isVpcChainEnabled,
  parseVpcHostOverride,
  probeOutboundEndpoint,
  startTcpSession,
} from '../../src/core/protocols.js';
import {
  DEFAULT_SETTINGS,
  resetStorageRuntimeCache,
  sanitizeSettings,
} from '../../src/core/storage.js';
import worker from '../../src/core/worker.js';

const enc = new TextEncoder();

function makeMemorySocket(onWriteHandler) {
  let closed = false;
  let controllerRef = null;
  const written = [];
  const readable = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
  });
  const writable = new WritableStream({
    write(chunk) {
      const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      written.push(u8);
      if (onWriteHandler) {
        onWriteHandler(u8, {
          push(bytes) {
            if (!closed && controllerRef) controllerRef.enqueue(bytes);
          },
          close() {
            if (!closed && controllerRef) {
              closed = true;
              try { controllerRef.close(); } catch {}
            }
          },
        });
      }
    },
  });
  return {
    readable,
    writable,
    opened: Promise.resolve(),
    closed: Promise.resolve(),
    written,
    get isClosed() { return closed; },
    close() {
      closed = true;
      try { controllerRef?.close(); } catch {}
      return Promise.resolve();
    },
  };
}

function makeSocks5NoAuthSocket() {
  let stage = 0;
  return makeMemorySocket((u8, io) => {
    if (stage === 0) {
      assert.equal(u8[0], 5, 'Expected SOCKS5 greeting');
      stage = 1;
      io.push(new Uint8Array([5, 0]));
    } else if (stage === 1) {
      assert.equal(u8[0], 5, 'Expected SOCKS5 CONNECT');
      assert.equal(u8[1], 1, 'Expected CONNECT command');
      stage = 2;
      io.push(new Uint8Array([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    } else {
      io.push(enc.encode('PONG'));
      io.close();
    }
  });
}

function makeFakeWS() {
  const sent = [];
  let closed = false;
  return {
    readyState: 1,
    sent,
    send(data) { sent.push(data); },
    close() { closed = true; this.readyState = 3; },
    get isClosed() { return closed; },
  };
}

function makeMockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      return type === 'json' ? JSON.parse(val) : val;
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

// =========================================================================
// [1/8] Storage defaults, sanitization & buildOutboundRoutePlan invariance
// =========================================================================
{
  assert.equal(DEFAULT_SETTINGS.chainViaVpc, false, 'Default chainViaVpc must be false');
  assert.equal(DEFAULT_SETTINGS.chainVpcHost, '', 'Default chainVpcHost must be empty');

  const vpsVpc = sanitizeSettings({
    outboundDeployMode: 'vps',
    chainProxy: 'socks5h://u:p@public.example.test:1080',
    chainViaVpc: true,
    chainVpcHost: 'socks5h://nightlines-hub.internal:1080/path',
  });
  assert.equal(vpsVpc.chainViaVpc, true);
  assert.equal(vpsVpc.chainVpcHost, 'nightlines-hub.internal:1080');
  assert.equal(vpsVpc.chainMode, 'primary');

  const plan = buildOutboundRoutePlan({ settings: vpsVpc });
  assert.equal(plan.mode, 'primary');
  assert.equal(plan.antiLeak, true);
  assert.deepEqual(plan.steps.map((s) => s.type), ['chain']);

  const standaloneReset = sanitizeSettings({ outboundDeployMode: 'standalone' }, vpsVpc);
  assert.equal(standaloneReset.outboundDeployMode, 'standalone');
  assert.equal(standaloneReset.chainProxy, '');
  assert.equal(standaloneReset.chainViaVpc, false, 'Standalone reset must disable chainViaVpc');
}
console.log('PASS [1/8] Storage defaults, sanitization, and fail-closed route plan invariance verified');

// =========================================================================
// [2/8] VPC helpers: hasVpcBinding, parseVpcHostOverride, getVpcConnect
// =========================================================================
{
  assert.equal(hasVpcBinding(null), false);
  assert.equal(hasVpcBinding({}), false);
  assert.equal(hasVpcBinding({ NL_VPC: {} }), false);
  assert.equal(hasVpcBinding({ NL_VPC: { connect() {} } }), true);

  assert.equal(isVpcChainEnabled({ chainViaVpc: false }), false);
  assert.equal(isVpcChainEnabled({ chainViaVpc: true }), true);

  assert.deepEqual(parseVpcHostOverride('nightlines-hub.internal'), { host: 'nightlines-hub.internal', port: null });
  assert.deepEqual(parseVpcHostOverride('nightlines-hub.internal:2080'), { host: 'nightlines-hub.internal', port: 2080 });
  assert.deepEqual(parseVpcHostOverride('[fd00::1]:1080'), { host: 'fd00::1', port: 1080 });
  assert.equal(parseVpcHostOverride('bad host'), null);

  assert.throws(
    () => getVpcConnect({}),
    /NL_VPC/i,
    'getVpcConnect must throw explicit error when NL_VPC binding is missing'
  );

  const calls = [];
  const env = {
    NL_VPC: {
      marker: 'ok',
      async connect(addr) {
        assert.equal(this.marker, 'ok', 'NL_VPC.connect must keep NL_VPC as receiver');
        calls.push(addr);
        return makeMemorySocket();
      },
    },
  };
  const dialer = getVpcConnect(env, 'nightlines-hub.internal:2080');
  await dialer('ignored.example.com', 1080, { secureTransport: 'off', allowHalfOpen: true });
  assert.deepEqual(calls, ['nightlines-hub.internal:2080']);

  await assert.rejects(
    () => dialer('nightlines-hub.internal', 443, { secureTransport: 'on' }),
    /plaintext/i,
    'VPC connect must reject secureTransport: on'
  );
}
console.log('PASS [2/8] hasVpcBinding, parseVpcHostOverride, and getVpcConnect verified');

// =========================================================================
// [3/8] startTcpSession dials via VPC and NEVER calls global connect()
// =========================================================================
{
  const vpcDials = [];
  let globalConnectCalls = 0;
  const env = {
    NL_VPC: {
      async connect(addr) {
        vpcDials.push(addr);
        return makeSocks5NoAuthSocket();
      },
    },
  };

  const ws = makeFakeWS();
  const remote = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };
  const res = await startTcpSession({
    remote,
    addressRemote: 'target.example.org',
    portRemote: 443,
    ws,
    responseHeader: new Uint8Array([0, 0]),
    env,
    settings: {
      outboundDeployMode: 'vps',
      chainProxy: 'socks5h://public.example.test:1080',
      chainViaVpc: true,
      chainVpcHost: 'nightlines-hub.internal',
    },
    deps: {
      connect: async () => {
        globalConnectCalls++;
        throw new Error('Global connect MUST NOT be called in VPC chain mode');
      },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.route, 'chain');
  assert.equal(res.mode, 'primary');
  assert.deepEqual(vpcDials, ['nightlines-hub.internal:1080']);
  assert.equal(globalConnectCalls, 0, 'Global connect must never be called when chainViaVpc is true');

  // When chainVpcHost is empty, use host:port from chainProxy over VPC
  const vpcDialsDefault = [];
  const ws2 = makeFakeWS();
  const remote2 = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };
  const res2 = await startTcpSession({
    remote: remote2,
    addressRemote: 'target.example.org',
    portRemote: 443,
    ws: ws2,
    responseHeader: new Uint8Array([0, 0]),
    env: {
      NL_VPC: {
        async connect(addr) {
          vpcDialsDefault.push(addr);
          return makeSocks5NoAuthSocket();
        },
      },
    },
    settings: {
      outboundDeployMode: 'vps',
      chainProxy: 'socks5h://nightlines-hub.internal:1080',
      chainViaVpc: true,
      chainVpcHost: '',
    },
    deps: {
      connect: async () => {
        globalConnectCalls++;
        throw new Error('Global connect leak');
      },
    },
  });
  assert.equal(res2.ok, true);
  assert.deepEqual(vpcDialsDefault, ['nightlines-hub.internal:1080']);
  assert.equal(globalConnectCalls, 0);
}
console.log('PASS [3/8] startTcpSession dials through env.NL_VPC.connect with zero global connect calls');

// =========================================================================
// [4/8] Fail-closed: missing NL_VPC binding fails explicitly without fallback
// =========================================================================
{
  let globalConnectCalls = 0;
  const ws = makeFakeWS();
  const remote = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };

  await assert.rejects(
    () => startTcpSession({
      remote,
      addressRemote: 'target.example.org',
      portRemote: 443,
      ws,
      responseHeader: new Uint8Array([0, 0]),
      env: {},
      settings: {
        outboundDeployMode: 'vps',
        chainProxy: 'socks5h://nightlines-hub.internal:1080',
        chainViaVpc: true,
        chainVpcHost: 'nightlines-hub.internal',
      },
      deps: {
        connect: async () => {
          globalConnectCalls++;
          throw new Error('MUST NOT fall back to public dial');
        },
      },
    }),
    /NL_VPC|anti-bocor|fail-closed/i
  );
  assert.equal(globalConnectCalls, 0, 'Missing VPC binding must NEVER fall back to global connect');
}
console.log('PASS [4/8] Missing NL_VPC binding fails explicitly (fail-closed, zero public fallback)');

// =========================================================================
// [5/8] HTTPS chain rejected when chainViaVpc is active
// =========================================================================
{
  let vpcCalls = 0;
  let globalCalls = 0;
  const env = {
    NL_VPC: {
      async connect() {
        vpcCalls++;
        return makeMemorySocket();
      },
    },
  };
  const ws = makeFakeWS();
  const remote = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };

  await assert.rejects(
    () => startTcpSession({
      remote,
      addressRemote: 'target.example.org',
      portRemote: 443,
      ws,
      responseHeader: new Uint8Array([0, 0]),
      env,
      settings: {
        outboundDeployMode: 'vps',
        chainProxy: 'https://u:p@proxy.example.test:443',
        chainViaVpc: true,
      },
      deps: {
        connect: async () => {
          globalCalls++;
          return makeMemorySocket();
        },
      },
    }),
    /https.*plaintext|plaintext/i
  );
  assert.equal(vpcCalls, 0);
  assert.equal(globalCalls, 0);

  const probeHttps = await probeOutboundEndpoint('https://u:p@proxy.example.test:443', null, {
    env,
    settings: { chainViaVpc: true, chainVpcHost: 'nightlines-hub.internal' },
    deps: {
      connect: async () => {
        globalCalls++;
        return makeMemorySocket();
      },
    },
  });
  assert.equal(probeHttps.ok, false);
  assert.match(probeHttps.error, /https|plaintext/i);
  assert.equal(vpcCalls, 0);
  assert.equal(globalCalls, 0);
}
console.log('PASS [5/8] HTTPS chain rejected when VPC mode is active (plaintext TCP only)');

// =========================================================================
// [6/8] probeOutboundEndpoint aware of VPC
// =========================================================================
{
  const probedAddrs = [];
  let globalCalls = 0;
  const res = await probeOutboundEndpoint('socks5h://public.example.test:1080', null, {
    env: {
      NL_VPC: {
        async connect(addr) {
          probedAddrs.push(addr);
          return makeSocks5NoAuthSocket();
        },
      },
    },
    settings: {
      chainViaVpc: true,
      chainVpcHost: 'nightlines-hub.internal:1080',
    },
    deps: {
      connect: async () => {
        globalCalls++;
        return makeSocks5NoAuthSocket();
      },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.route, 'chain');
  assert.equal(res.viaVpc, true);
  assert.match(res.target, /nightlines-hub\.internal:1080.*\(vpc\)/);
  assert.deepEqual(probedAddrs, ['nightlines-hub.internal:1080']);
  assert.equal(globalCalls, 0);

  const missingRes = await probeOutboundEndpoint('socks5h://nightlines-hub.internal:1080', null, {
    env: {},
    settings: { chainViaVpc: true },
    deps: {
      connect: async () => {
        globalCalls++;
        return makeSocks5NoAuthSocket();
      },
    },
  });
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.error, /NL_VPC/i);
  assert.equal(globalCalls, 0);
}
console.log('PASS [6/8] probeOutboundEndpoint VPC dial + fail-closed verified');

// =========================================================================
// [7/8] Standalone & public (non-VPC) chain behavior unchanged
// =========================================================================
{
  let vpcCalls = 0;
  let globalCalls = 0;
  const env = {
    NL_VPC: {
      async connect() {
        vpcCalls++;
        return makeSocks5NoAuthSocket();
      },
    },
  };

  // Standalone direct
  const wsStandalone = makeFakeWS();
  const remoteStandalone = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('GET / HTTP/1.1\r\n\r\n')], replayBytes: 18 };
  const resStandalone = await startTcpSession({
    remote: remoteStandalone,
    addressRemote: 'example.com',
    portRemote: 80,
    ws: wsStandalone,
    responseHeader: new Uint8Array([0, 0]),
    env,
    settings: sanitizeSettings({ outboundDeployMode: 'standalone', chainViaVpc: false }),
    deps: {
      connect: async () => {
        globalCalls++;
        return makeMemorySocket((_u, io) => {
          io.push(enc.encode('OK'));
          io.close();
        });
      },
    },
  });
  assert.equal(resStandalone.ok, true);
  assert.equal(resStandalone.route, 'direct');
  assert.equal(vpcCalls, 0);
  assert.equal(globalCalls, 1);

  // Public +VPS chain (chainViaVpc: false)
  const wsPublicChain = makeFakeWS();
  const remotePublicChain = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };
  const resPublicChain = await startTcpSession({
    remote: remotePublicChain,
    addressRemote: 'target.example.org',
    portRemote: 443,
    ws: wsPublicChain,
    responseHeader: new Uint8Array([0, 0]),
    env,
    settings: sanitizeSettings({
      outboundDeployMode: 'vps',
      chainProxy: 'socks5h://public.example.test:1080',
      chainViaVpc: false,
    }),
    deps: {
      connect: async () => {
        globalCalls++;
        return makeSocks5NoAuthSocket();
      },
    },
  });
  assert.equal(resPublicChain.ok, true);
  assert.equal(resPublicChain.route, 'chain');
  assert.equal(vpcCalls, 0);
  assert.equal(globalCalls, 2);
}
console.log('PASS [7/8] Standalone and non-VPC public chain behavior unchanged');

// =========================================================================
// [8/8] Worker HTTP API: /api/routes, /api/settings validation, /api/test-proxyip
// =========================================================================
{
  resetStorageRuntimeCache();
  const kv = makeMockKV();
  const baseHeaders = {
    'content-type': 'application/json',
    'x-nightlines': '1',
    origin: 'https://panel.example.test',
  };
  const envNoVpc = { KV: kv };

  const setupRes = await worker.fetch(
    new Request('https://panel.example.test/api/setup', {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ password: 'TestPassword2026!' }),
    }),
    envNoVpc,
    { waitUntil() {} }
  );
  assert.equal(setupRes.status, 200);
  const setCookie = setupRes.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  assert(cookie.startsWith('nl_sess='), 'Setup must issue session cookie');
  const authHeaders = { ...baseHeaders, cookie };

  // /api/routes without NL_VPC
  const rRoutesNoVpc = await worker.fetch(
    new Request('https://panel.example.test/api/routes', { headers: { cookie } }),
    envNoVpc,
    { waitUntil() {} }
  );
  assert.equal(rRoutesNoVpc.status, 200);
  const jRoutesNoVpc = await rRoutesNoVpc.json();
  assert.equal(jRoutesNoVpc.vpcBound, false);
  assert.equal(jRoutesNoVpc.chainViaVpc, false);

  // /api/settings rejects chainViaVpc on standalone
  const rRejectStandalone = await worker.fetch(
    new Request('https://panel.example.test/api/settings', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ outboundDeployMode: 'standalone', chainViaVpc: true }),
    }),
    envNoVpc,
    { waitUntil() {} }
  );
  assert.equal(rRejectStandalone.status, 400);

  // /api/settings rejects https:// chain when VPC is active
  const rRejectHttps = await worker.fetch(
    new Request('https://panel.example.test/api/settings', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        outboundDeployMode: 'vps',
        chainProxy: 'https://u:p@proxy.example.test:443',
        chainViaVpc: true,
      }),
    }),
    envNoVpc,
    { waitUntil() {} }
  );
  assert.equal(rRejectHttps.status, 400);
  const jRejectHttps = await rRejectHttps.json();
  assert.match(jRejectHttps.error, /https|plaintext/i);

  // /api/settings accepts valid SOCKS5h + VPC settings
  const vpcDials = [];
  const envWithVpc = {
    KV: kv,
    NL_VPC: {
      async connect(addr) {
        vpcDials.push(addr);
        return makeSocks5NoAuthSocket();
      },
    },
  };
  const rSaveVpc = await worker.fetch(
    new Request('https://panel.example.test/api/settings', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        outboundDeployMode: 'vps',
        chainProxy: 'socks5h://public.example.test:1080',
        chainViaVpc: true,
        chainVpcHost: 'nightlines-hub.internal:1080',
      }),
    }),
    envWithVpc,
    { waitUntil() {} }
  );
  assert.equal(rSaveVpc.status, 200);
  const jSaveVpc = await rSaveVpc.json();
  assert.equal(jSaveVpc.settings.chainViaVpc, true);
  assert.equal(jSaveVpc.settings.chainVpcHost, 'nightlines-hub.internal:1080');

  // /api/routes with NL_VPC bound
  const rRoutesWithVpc = await worker.fetch(
    new Request('https://panel.example.test/api/routes', { headers: { cookie } }),
    envWithVpc,
    { waitUntil() {} }
  );
  assert.equal(rRoutesWithVpc.status, 200);
  const jRoutesWithVpc = await rRoutesWithVpc.json();
  assert.equal(jRoutesWithVpc.vpcBound, true);
  assert.equal(jRoutesWithVpc.chainViaVpc, true);
  assert.equal(jRoutesWithVpc.chainVpcHost, 'nightlines-hub.internal:1080');

  // /api/test-proxyip (kind='chain') dials via env.NL_VPC.connect
  const rProbeVpc = await worker.fetch(
    new Request('https://panel.example.test/api/test-proxyip', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        target: 'socks5h://public.example.test:1080',
        kind: 'chain',
        chainViaVpc: true,
        chainVpcHost: 'nightlines-hub.internal:1080',
      }),
    }),
    envWithVpc,
    { waitUntil() {} }
  );
  assert.equal(rProbeVpc.status, 200);
  const jProbeVpc = await rProbeVpc.json();
  assert.equal(jProbeVpc.ok, true);
  assert.equal(jProbeVpc.viaVpc, true);
  assert.equal(jProbeVpc.route, 'chain');
  assert.deepEqual(vpcDials, ['nightlines-hub.internal:1080']);

  // /api/test-proxyip rejects https:// when VPC is active
  const rProbeHttps = await worker.fetch(
    new Request('https://panel.example.test/api/test-proxyip', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        target: 'https://u:p@proxy.example.test:443',
        kind: 'chain',
        chainViaVpc: true,
      }),
    }),
    envWithVpc,
    { waitUntil() {} }
  );
  assert.equal(rProbeHttps.status, 400);
}
console.log('PASS [8/8] Worker /api/routes, /api/settings, and /api/test-proxyip VPC behavior verified');
console.log('\nALL 8/8 WORKERS VPC CHAIN TESTS PASSED!');
