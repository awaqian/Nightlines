/**
 * NIGHTLINES v1.0.0 — Sprint 1 Hardening & Performance Verification Suite
 *
 * Tests all 4 Sprint 1 audit items:
 *  1. VMess AEAD user-table memoization + lazy parsing on VLESS/Trojan handshakes
 *  2. Global CSRF middleware (Origin + Sec-Fetch-Site), SameSite=Strict cookies, and strict panel CSP/XFO/Referrer-Policy
 *  3. Stealth Mode (default off) + validated custom adminPath (default /panel)
 *  4. Clash/Mihomo YAML dynamic string escaping against newline/quote key injection
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { build as esbuild } from 'esbuild';
import {
  VMESS_SEC,
  buildVmessAeadRequest,
  clearVmessUserTableCache,
  getMemoizedVmessUserTable,
  getVmessUserTableCacheStats,
} from '../../src/core/vmess.js';
import { DEFAULT_SETTINGS, appendLog, validateAdminPath } from '../../src/core/storage.js';
import { sha224Hex, sha256Hex } from '../../src/core/crypto.js';

const VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const DUMMY_UUID_1 = '11111111-1111-4111-8111-111111111111';
const DUMMY_UUID_2 = '22222222-2222-4222-8222-222222222222';
const DUMMY_UUID_3 = '33333333-3333-4333-8333-333333333333';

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

function buildVlessHeader(uuid, host = 'example.com', port = 443) {
  const hex = uuid.replace(/-/g, '');
  const hostBytes = new TextEncoder().encode(host);
  const out = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 1 + hostBytes.length);
  let p = 0;
  out[p++] = 0; // version
  for (let i = 0; i < 16; i++) out[p++] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  out[p++] = 0; // addon len
  out[p++] = 1; // TCP
  out[p++] = (port >> 8) & 0xff;
  out[p++] = port & 0xff;
  out[p++] = 2; // domain
  out[p++] = hostBytes.length;
  out.set(hostBytes, p);
  return out;
}

function buildTrojanHeader(trojanHash, host = 'example.com', port = 443) {
  const enc = new TextEncoder();
  const hashBytes = enc.encode(trojanHash.toLowerCase() + '\r\n');
  const hostBytes = enc.encode(host);
  const out = new Uint8Array(hashBytes.length + 1 + 1 + 1 + hostBytes.length + 2 + 2);
  let p = 0;
  out.set(hashBytes, p);
  p += hashBytes.length;
  out[p++] = 1; // TCP
  out[p++] = 3; // domain
  out[p++] = hostBytes.length;
  out.set(hostBytes, p);
  p += hostBytes.length;
  out[p++] = (port >> 8) & 0xff;
  out[p++] = port & 0xff;
  out[p++] = 0x0d;
  out[p++] = 0x0a;
  return out;
}

// Minimal in-memory WebSocketPair shim to exercise handleTunnelWS in Node without real TCP
function installMockWebSocketPair() {
  const prev = globalThis.WebSocketPair;
  globalThis.WebSocketPair = class MockWebSocketPair {
    constructor() {
      const listeners = { message: [], close: [], error: [] };
      const server = {
        readyState: 1,
        accept() {},
        addEventListener(type, fn) {
          if (listeners[type]) listeners[type].push(fn);
        },
        send() {},
        close() {
          server.readyState = 3;
          for (const fn of listeners.close) {
            try { fn(); } catch {}
          }
        },
        _push(data) {
          for (const fn of listeners.message) fn({ data });
        },
      };
      const client = {
        _server: server,
        send(data) { server._push(data); },
        close() { server.close(); },
      };
      this[0] = client;
      this[1] = server;
    }
  };
  return () => {
    if (prev === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = prev;
  };
}

// ============================================================================
// TEST 1: VMess AEAD Memoization + Lazy Parsing (P0 CPU)
// ============================================================================
{
  clearVmessUserTableCache();
  const baseStats = getVmessUserTableCacheStats();
  const u1 = { id: 'u1', name: 'Alice', uuid: DUMMY_UUID_1, enabled: true };
  const u2 = { id: 'u2', name: 'Bob', uuid: DUMMY_UUID_2, enabled: true };

  // First call: cache miss -> 2 KDF calls
  const t1 = await getMemoizedVmessUserTable([u1, u2], 10);
  assert.equal(t1.length, 2);
  const s1 = getVmessUserTableCacheStats();
  assert.equal(s1.kdfCalls - baseStats.kdfCalls, 2, 'Initial build must run vmessKDF once per active user');
  assert.equal(s1.cacheMisses - baseStats.cacheMisses, 1);

  // Second & third calls with same configRevision & UUID list (freshly cloned user objects): cache HIT, 0 KDF calls
  const u1Clone = { ...u1, name: 'Alice-Fresh' };
  const t2 = await getMemoizedVmessUserTable([u1Clone, { ...u2 }], 10);
  const t3 = await getMemoizedVmessUserTable([u1Clone, { ...u2 }], 10);
  assert.equal(t2.length, 2);
  assert.equal(t3.length, 2);
  assert.equal(t2[0].user.name, 'Alice-Fresh', 'Memoized hit must hydrate latest user reference');
  assert.deepEqual(t2[0].authKey, t1[0].authKey);
  const s2 = getVmessUserTableCacheStats();
  assert.equal(s2.kdfCalls, s1.kdfCalls, 'Memoized cache hit must execute 0 vmessKDF calls');
  assert.equal(s2.cacheHits - s1.cacheHits, 2);

  // User list change (add u3) invalidates cache even if configRevision is unchanged
  const u3 = { id: 'u3', name: 'Carol', uuid: DUMMY_UUID_3, enabled: true };
  const t4 = await getMemoizedVmessUserTable([u1, u2, u3], 10);
  assert.equal(t4.length, 3);
  const s3 = getVmessUserTableCacheStats();
  assert.equal(s3.kdfCalls - s2.kdfCalls, 3, 'User list change must invalidate VMess cache');
  assert.equal(s3.cacheMisses - s2.cacheMisses, 1);

  // configRevision change also invalidates cache
  const t5 = await getMemoizedVmessUserTable([u1, u2, u3], 11);
  assert.equal(t5.length, 3);
  const s4 = getVmessUserTableCacheStats();
  assert.equal(s4.kdfCalls - s3.kdfCalls, 3, 'configRevision bump must invalidate VMess cache');

  // Verify handleTunnelWS lazy behavior: VLESS & Trojan handshakes with active VMess users execute 0 vmessKDF calls
  fs.mkdirSync('.arena', { recursive: true });
  await esbuild({
    entryPoints: ['src/core/protocols.js'],
    outfile: '.arena/protocols-hardening-test.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    plugins: [{
      name: 'sockets-stub',
      setup(b) {
        b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: 'export function connect(){ throw new Error("mock-stop-after-header"); }',
        }));
      },
    }],
  });

  // Bundle a tiny wrapper exposing both handleTunnelWS and vmess stats from the SAME module graph
  await esbuild({
    stdin: {
      contents: `
        export { handleTunnelWS } from './src/core/protocols.js';
        export { clearVmessUserTableCache, getVmessUserTableCacheStats, buildVmessAeadRequest, VMESS_SEC } from './src/core/vmess.js';
      `,
      resolveDir: process.cwd(),
    },
    outfile: '.arena/ws-vmess-lazy-test.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    plugins: [{
      name: 'sockets-stub',
      setup(b) {
        b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: 'export function connect(){ throw new Error("mock-stop-after-header"); }',
        }));
      },
    }],
  });

  const wsMod = await import('../../.arena/ws-vmess-lazy-test.mjs');
  const restoreWs = installMockWebSocketPair();
  const prevResponse = globalThis.Response;
  // Allow Node Response to accept Cloudflare's `{ status: 101, webSocket }`
  globalThis.Response = class MockCFResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status || 200;
      this.webSocket = init.webSocket || null;
    }
  };
  try {
    wsMod.clearVmessUserTableCache();
    const trojanPass = 'HardeningTrojan2026';
    const trojanHash = sha224Hex(trojanPass);
    const activeUsers = [
      { id: 'u1', name: 'U1', uuid: DUMMY_UUID_1, trojanPassword: trojanPass, trojanHash, enabled: true, usedBytes: 0, limitBytes: 0, effectiveExpiresAt: 0 },
      { id: 'u2', name: 'U2', uuid: DUMMY_UUID_2, trojanPassword: 'p2', trojanHash: sha224Hex('p2'), enabled: true, usedBytes: 0, limitBytes: 0, effectiveExpiresAt: 0 },
      { id: 'u3', name: 'U3', uuid: DUMMY_UUID_3, trojanPassword: 'p3', trojanHash: sha224Hex('p3'), enabled: true, usedBytes: 0, limitBytes: 0, effectiveExpiresAt: 0 },
    ];
    const runtime = {
      configRevision: 42,
      settings: { ...DEFAULT_SETTINGS, enableVless: true, enableVmess: true, enableTrojan: true, proxyIPs: [], enableNAT64: false },
      users: activeUsers,
    };

    const beforeVless = wsMod.getVmessUserTableCacheStats();
    const rVless = await wsMod.handleTunnelWS(new Request('https://edge.example/'), {}, { waitUntil() {} }, runtime);
    rVless.webSocket.send(buildVlessHeader(DUMMY_UUID_1));
    await new Promise((r) => setTimeout(r, 40));
    rVless.webSocket.close();
    const afterVless = wsMod.getVmessUserTableCacheStats();
    assert.equal(afterVless.kdfCalls, beforeVless.kdfCalls, 'VLESS handshake with active VMess users must run 0 vmessKDF calls');

    const rTrojan = await wsMod.handleTunnelWS(new Request('https://edge.example/'), {}, { waitUntil() {} }, runtime);
    rTrojan.webSocket.send(buildTrojanHeader(trojanHash));
    await new Promise((r) => setTimeout(r, 40));
    rTrojan.webSocket.close();
    const afterTrojan = wsMod.getVmessUserTableCacheStats();
    assert.equal(afterTrojan.kdfCalls, beforeVless.kdfCalls, 'Trojan handshake with active VMess users must run 0 vmessKDF calls');

    // First VMess handshake lazily builds & caches the table (1 cache miss -> 3 table KDF calls + header parsing)
    const vmessReq1 = await wsMod.buildVmessAeadRequest({ uuid: DUMMY_UUID_1, targetHost: 'example.com', targetPort: 443, sec: wsMod.VMESS_SEC.AES_128_GCM });
    const beforeVmess1 = wsMod.getVmessUserTableCacheStats();
    const rVmess1 = await wsMod.handleTunnelWS(new Request('https://edge.example/'), {}, { waitUntil() {} }, runtime);
    rVmess1.webSocket.send(vmessReq1.headerBytes);
    await new Promise((r) => setTimeout(r, 60));
    rVmess1.webSocket.close();
    const afterVmess1 = wsMod.getVmessUserTableCacheStats();
    assert.equal(afterVmess1.cacheMisses - beforeVmess1.cacheMisses, 1, 'First VMess handshake must populate memo cache');

    // Second VMess handshake on same configRevision & user list hits memo cache (0 table rebuilds)
    const vmessReq2 = await wsMod.buildVmessAeadRequest({ uuid: DUMMY_UUID_2, targetHost: 'example.com', targetPort: 443, sec: wsMod.VMESS_SEC.AES_128_GCM });
    const beforeVmess2 = wsMod.getVmessUserTableCacheStats();
    const rVmess2 = await wsMod.handleTunnelWS(new Request('https://edge.example/'), {}, { waitUntil() {} }, runtime);
    rVmess2.webSocket.send(vmessReq2.headerBytes);
    await new Promise((r) => setTimeout(r, 60));
    rVmess2.webSocket.close();
    const afterVmess2 = wsMod.getVmessUserTableCacheStats();
    assert.equal(afterVmess2.cacheHits - beforeVmess2.cacheHits, 1, 'Second VMess handshake must hit memoized table cache');
    assert.equal(afterVmess2.cacheMisses, beforeVmess2.cacheMisses, 'Second VMess handshake must not rebuild table');

    // Mutating user list invalidates cache on next VMess handshake
    const runtimeUpdated = { ...runtime, configRevision: 43, users: activeUsers.slice(0, 2) };
    const vmessReq3 = await wsMod.buildVmessAeadRequest({ uuid: DUMMY_UUID_1, targetHost: 'example.com', targetPort: 443, sec: wsMod.VMESS_SEC.AES_128_GCM });
    const beforeVmess3 = wsMod.getVmessUserTableCacheStats();
    const rVmess3 = await wsMod.handleTunnelWS(new Request('https://edge.example/'), {}, { waitUntil() {} }, runtimeUpdated);
    rVmess3.webSocket.send(vmessReq3.headerBytes);
    await new Promise((r) => setTimeout(r, 60));
    rVmess3.webSocket.close();
    const afterVmess3 = wsMod.getVmessUserTableCacheStats();
    assert.equal(afterVmess3.cacheMisses - beforeVmess3.cacheMisses, 1, 'Changed user list/configRevision must invalidate memo cache');
  } finally {
    globalThis.Response = prevResponse;
    restoreWs();
  }
  console.log('PASS [1/4] VMess AEAD memoization & lazy parsing (0 KDF on VLESS/Trojan, cache hit on repeat VMess, invalidated on user/revision change)');
}

// ============================================================================
// TEST 2 & TEST 3: CSRF/CSP/SameSite=Strict + Stealth Mode & Custom adminPath
// ============================================================================
{
  // 2a. validateAdminPath unit checks
  assert.equal(validateAdminPath('/panel').ok, true);
  assert.equal(validateAdminPath('/nl-ops_2026').ok, true);
  assert.equal(validateAdminPath('panel').ok, false, 'Must require leading slash');
  assert.equal(validateAdminPath('/').ok, false, 'Must reject root slash');
  assert.equal(validateAdminPath('/a/b').ok, false, 'Must reject nested slashes');
  assert.equal(validateAdminPath('/bad path').ok, false, 'Must reject spaces');
  assert.equal(validateAdminPath('/bad.ext').ok, false, 'Must reject dots');
  for (const reserved of ['/sub', '/dns-query', '/api', '/assets', '/tools', '/health', '/favicon']) {
    assert.equal(validateAdminPath(reserved).ok, false, `Must reject reserved route ${reserved}`);
  }
  assert.equal(validateAdminPath('/ws-tunnel', '/ws-tunnel').ok, false, 'Must reject collision with wsPath');
  assert.equal(validateAdminPath('/ws-tunnel', '/ws-tunnel/v2').ok, false, 'Must reject collision with wsPath prefix');
  assert.equal(validateAdminPath('/xhttp', '/', '/xhttp').ok, false, 'Must reject collision with xhttpPath');
  assert.equal(validateAdminPath('/custom-x', '/', '/custom-x/sub').ok, false, 'Must reject collision with xhttpPath prefix');

  // Exercise the built single-file worker bundle so tests cover production output
  const workerMod = await import('../../worker-single-file.js');
  const fetchWorker = workerMod.default.fetch;
  const kv = makeMockKV();
  const env = { KV: kv };
  const ctx = { waitUntil() {} };
  const ORIGIN = 'https://hardening.example';

  // Panel security headers on GET /panel
  const panelRes = await fetchWorker(new Request(`${ORIGIN}/panel`), env, ctx);
  assert.equal(panelRes.status, 200);
  const csp = panelRes.headers.get('content-security-policy') || '';
  assert(csp.includes("default-src 'self'"), `Missing default-src 'self' in CSP: ${csp}`);
  assert(csp.includes("script-src 'self'"), `Missing strict script-src 'self' in CSP: ${csp}`);
  assert(!csp.includes("script-src 'self' 'unsafe-inline'"), `Worker panel CSP must not allow unsafe-inline scripts: ${csp}`);
  assert(csp.includes("frame-ancestors 'none'"), `Missing frame-ancestors 'none' in CSP: ${csp}`);
  assert(csp.includes("object-src 'none'"), `Missing object-src 'none' in CSP: ${csp}`);
  assert.equal(panelRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(panelRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(panelRes.headers.get('x-content-type-options'), 'nosniff');

  // Cross-origin POST /api/setup MUST be rejected with 403
  const crossSetup = await fetchWorker(
    new Request(`${ORIGIN}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ password: 'HardeningPassword26!', preferredUuid: DUMMY_UUID_1 }),
    }),
    env,
    ctx
  );
  assert.equal(crossSetup.status, 403, 'Cross-origin POST /api/setup must return 403');

  // Same-origin Origin header but Sec-Fetch-Site: cross-site MUST be rejected with 403
  const badFetchSite = await fetchWorker(
    new Request(`${ORIGIN}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ password: 'HardeningPassword26!', preferredUuid: DUMMY_UUID_1 }),
    }),
    env,
    ctx
  );
  assert.equal(badFetchSite.status, 403, 'Sec-Fetch-Site: cross-site must return 403');

  // Missing Origin header on POST /api/setup MUST be rejected with 403
  const missingOrigin = await fetchWorker(
    new Request(`${ORIGIN}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'HardeningPassword26!', preferredUuid: DUMMY_UUID_1 }),
    }),
    env,
    ctx
  );
  assert.equal(missingOrigin.status, 403, 'Missing Origin header on POST must return 403');

  // Valid same-origin POST /api/setup succeeds and issues SameSite=Strict cookie
  const setupRes = await fetchWorker(
    new Request(`${ORIGIN}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: 'HardeningPassword26!', firstUserName: 'HardeningAdmin', preferredUuid: DUMMY_UUID_1 }),
    }),
    env,
    ctx
  );
  assert.equal(setupRes.status, 200);
  const setupSetCookie = setupRes.headers.get('set-cookie') || '';
  assert(setupSetCookie.includes('SameSite=Strict'), `Expected SameSite=Strict on setup cookie: ${setupSetCookie}`);
  assert(!setupSetCookie.includes('SameSite=Lax'), 'Cookie must not use SameSite=Lax');
  assert(setupSetCookie.includes('HttpOnly'), 'Session cookie must be HttpOnly');
  assert(setupSetCookie.includes('Secure'), 'HTTPS session cookie must be Secure');
  const setupData = await setupRes.json();
  assert.equal(setupData.settings.stealthMode, false, 'stealthMode must default to false');
  assert.equal(setupData.settings.adminPath, '/panel', 'adminPath must default to /panel');
  const cookie = setupSetCookie.split(';')[0];
  const subToken = setupData.users[0].subToken;

  // Cross-origin authenticated PUT /api/settings MUST be rejected with 403 (even with valid cookie)
  const crossSettings = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site', cookie },
      body: JSON.stringify({ killSwitch: true }),
    }),
    env,
    ctx
  );
  assert.equal(crossSettings.status, 403, 'Cross-origin authenticated PUT /api/settings must return 403');

  // Sibling subdomain Sec-Fetch-Site: same-site MUST be rejected with 403
  const sameSiteSettings = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-site', cookie },
      body: JSON.stringify({ killSwitch: true }),
    }),
    env,
    ctx
  );
  assert.equal(sameSiteSettings.status, 403, 'Sec-Fetch-Site: same-site must return 403');

  // Same-origin POST /api/logout sets SameSite=Strict + Max-Age=0
  const logoutRes = await fetchWorker(
    new Request(`${ORIGIN}/api/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie },
    }),
    env,
    ctx
  );
  assert.equal(logoutRes.status, 200);
  const logoutCookie = logoutRes.headers.get('set-cookie') || '';
  assert(logoutCookie.includes('SameSite=Strict'), `Logout Set-Cookie must use SameSite=Strict: ${logoutCookie}`);
  assert(logoutCookie.includes('Max-Age=0'), `Logout Set-Cookie must clear cookie: ${logoutCookie}`);

  // Same-origin login works with SameSite=Strict
  const loginRes = await fetchWorker(
    new Request(`${ORIGIN}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: 'HardeningPassword26!' }),
    }),
    env,
    ctx
  );
  assert.equal(loginRes.status, 200);
  const loginCookieHdr = loginRes.headers.get('set-cookie') || '';
  assert(loginCookieHdr.includes('SameSite=Strict'), `Login Set-Cookie must use SameSite=Strict: ${loginCookieHdr}`);
  const adminCookie = loginCookieHdr.split(';')[0];

  console.log('PASS [2/4] Global CSRF middleware (Origin + Sec-Fetch-Site 403), SameSite=Strict login/logout cookies, and strict CSP/XFO/Referrer-Policy headers verified');

  // ── TEST 3: Stealth Mode ON/OFF + Secret adminPath ──
  // 3a. Stealth OFF (default): /health leaks normal JSON version & metadata
  const healthOff = await fetchWorker(new Request(`${ORIGIN}/health`), env, ctx);
  assert.equal(healthOff.status, 200);
  const healthOffJson = await healthOff.json();
  assert.equal(healthOffJson.ok, true);
  assert.equal(healthOffJson.version, VERSION);
  assert.equal(healthOffJson.initialized, true);

  // 3b. Invalid/colliding adminPath rejected with 400
  const badAdminPathRes = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: adminCookie },
      body: JSON.stringify({ adminPath: '/sub' }),
    }),
    env,
    ctx
  );
  assert.equal(badAdminPathRes.status, 400, 'Colliding adminPath /sub must be rejected with 400');

  const badCharAdminPathRes = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: adminCookie },
      body: JSON.stringify({ adminPath: '/secret/nested' }),
    }),
    env,
    ctx
  );
  assert.equal(badCharAdminPathRes.status, 400, 'Nested adminPath must be rejected with 400');

  // 3b-2. Enabling stealthMode with default /panel adminPath must be rejected with 400
  const stealthDefaultPanelRes = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: adminCookie },
      body: JSON.stringify({ stealthMode: true, adminPath: '/panel' }),
    }),
    env,
    ctx
  );
  assert.equal(stealthDefaultPanelRes.status, 400, 'stealthMode: true with default /panel adminPath must be rejected with 400');

  // 3b-3. Enabling stealthMode with adminPath /xhttp + reserved xhttpPath (/api) must be rejected with 400 (normalization parity)
  const stealthNormBypassRes = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: adminCookie },
      body: JSON.stringify({ stealthMode: true, adminPath: '/xhttp', xhttpPath: '/api' }),
    }),
    env,
    ctx
  );
  assert.equal(stealthNormBypassRes.status, 400, 'Reserved xhttpPath normalization to /xhttp colliding with adminPath must be rejected with 400');

  // 3c. Enable stealthMode + secret adminPath
  const SECRET_PATH = '/nl-vault_99';
  const enableStealthRes = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: adminCookie },
      body: JSON.stringify({ stealthMode: true, adminPath: SECRET_PATH }),
    }),
    env,
    ctx
  );
  assert.equal(enableStealthRes.status, 200);
  const stealthState = await enableStealthRes.json();
  assert.equal(stealthState.settings.stealthMode, true);
  assert.equal(stealthState.settings.adminPath, SECRET_PATH);

  // 3d. Unauthenticated probes to ALL non-tunnel endpoints return IDENTICAL decoy HTML and leak ZERO metadata
  const rootDecoyRes = await fetchWorker(new Request(`${ORIGIN}/`), env, ctx);
  assert.equal(rootDecoyRes.status, 200);
  assert((rootDecoyRes.headers.get('content-type') || '').includes('text/html'));
  const decoyHtml = await rootDecoyRes.text();

  const stealthTargets = [
    new Request(`${ORIGIN}/health`),
    new Request(`${ORIGIN}/api/ping`),
    new Request(`${ORIGIN}/api/bootstrap`),
    new Request(`${ORIGIN}/panel`),
    new Request(`${ORIGIN}/tools/network-lab`),
    new Request(`${ORIGIN}/api/speed-probe?bytes=4096`),
    new Request(`${ORIGIN}/api/speed-probe`, { method: 'POST', body: new Uint8Array(64) }),
  ];
  for (const req of stealthTargets) {
    const res = await fetchWorker(req, env, ctx);
    assert.equal(res.status, 200, `Stealth decoy for ${req.method} ${req.url} must return 200`);
    assert((res.headers.get('content-type') || '').includes('text/html'), `Stealth decoy for ${req.url} must be text/html`);
    const body = await res.text();
    assert.equal(body, decoyHtml, `Stealth decoy body for ${req.method} ${req.url} must be identical to /`);
    for (const secretField of ['kvBound', 'kvName', '"initialized"', `"version":"${VERSION}"`]) {
      assert(!body.includes(secretField), `Stealth response for ${req.url} must not leak ${secretField}`);
    }
  }

  // 3e. Access via secret adminPath (WITHOUT session cookie) works for panel shell, bootstrap, login, and health
  const secretPanelRes = await fetchWorker(new Request(`${ORIGIN}${SECRET_PATH}`), env, ctx);
  assert.equal(secretPanelRes.status, 200);
  assert.equal(secretPanelRes.headers.get('x-frame-options'), 'DENY');
  const secretPanelHtml = await secretPanelRes.text();
  assert(secretPanelHtml.includes('v-admin'), 'Secret adminPath must serve panel HTML');

  const secretBootRes = await fetchWorker(new Request(`${ORIGIN}${SECRET_PATH}/api/bootstrap`), env, ctx);
  assert.equal(secretBootRes.status, 200);
  const secretBootJson = await secretBootRes.json();
  assert.equal(secretBootJson.state, 'locked', 'Secret adminPath bootstrap must serve login state');

  const secretLoginRes = await fetchWorker(
    new Request(`${ORIGIN}${SECRET_PATH}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: 'HardeningPassword26!' }),
    }),
    env,
    ctx
  );
  assert.equal(secretLoginRes.status, 200, 'Login via secret adminPath must succeed');
  const secretSessionCookie = (secretLoginRes.headers.get('set-cookie') || '').split(';')[0];

  const secretHealthRes = await fetchWorker(new Request(`${ORIGIN}${SECRET_PATH}/health`), env, ctx);
  assert.equal(secretHealthRes.status, 200);
  assert.equal((await secretHealthRes.json()).version, VERSION);

  // 3f. Authenticated admin session cookie can access /health, /api/bootstrap, /tools/network-lab, /api/speed-probe even with stealth ON
  const authedHealth = await fetchWorker(new Request(`${ORIGIN}/health`, { headers: { cookie: secretSessionCookie } }), env, ctx);
  assert.equal(authedHealth.status, 200);
  assert.equal((await authedHealth.json()).version, VERSION);

  const authedLab = await fetchWorker(new Request(`${ORIGIN}/tools/network-lab`, { headers: { cookie: secretSessionCookie } }), env, ctx);
  assert.equal(authedLab.status, 200);
  const labRawBuf = Buffer.from(await authedLab.arrayBuffer());
  const labText = (authedLab.headers.get('content-encoding') === 'gzip' ? gunzipSync(labRawBuf) : labRawBuf).toString('utf8');
  assert(labText.includes('Nightlines ' + VERSION));

  const authedSpeedGet = await fetchWorker(new Request(`${ORIGIN}/api/speed-probe?bytes=2048`, { headers: { cookie: secretSessionCookie } }), env, ctx);
  assert.equal(authedSpeedGet.status, 200);
  assert.equal((await authedSpeedGet.arrayBuffer()).byteLength, 2048);

  const authedSpeedPost = await fetchWorker(
    new Request(`${ORIGIN}/api/speed-probe`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: secretSessionCookie },
      body: new Uint8Array(1024),
    }),
    env,
    ctx
  );
  assert.equal(authedSpeedPost.status, 200);
  assert.equal((await authedSpeedPost.json()).receivedBytes, 1024);

  // 3g. Subscriber /sub/<token> remains accessible while stealthMode is active
  const subWhileStealth = await fetchWorker(new Request(`${ORIGIN}/sub/${subToken}?format=raw`), env, ctx);
  assert.equal(subWhileStealth.status, 200);
  assert((await subWhileStealth.text()).includes('vless://'));

  // 3h. Failover chain switch (Hub Debian VPC <-> backup SOCKS URI with If-Match optimistic lock)
  const bootNow = await (await fetchWorker(
    new Request(`${ORIGIN}/api/bootstrap`, { headers: { cookie: secretSessionCookie } }),
    env,
    ctx
  )).json();
  const rev0 = bootNow.configRevision;
  const vpcPrimaryRes = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        cookie: secretSessionCookie,
        'if-match': String(rev0),
      },
      body: JSON.stringify({
        outboundDeployMode: 'vps',
        chainProxy: 'socks5h://nl_vpc:pass123@127.0.0.1:1080',
        chainViaVpc: true,
        chainVpcHost: '127.0.0.1',
      }),
    }),
    { ...env, NL_VPC: { connect: async () => { throw new Error('stub'); } } },
    ctx
  );
  assert.equal(vpcPrimaryRes.status, 200);
  const vpcPrimaryJson = await vpcPrimaryRes.json();
  assert.equal(vpcPrimaryJson.settings.chainViaVpc, true);
  assert.equal(vpcPrimaryJson.settings.chainVpcHost, '127.0.0.1');

  const routesVpc = await (await fetchWorker(
    new Request(`${ORIGIN}/api/routes`, { headers: { cookie: secretSessionCookie } }),
    { ...env, NL_VPC: { connect: async () => { throw new Error('stub'); } } },
    ctx
  )).json();
  assert.equal(routesVpc.vpcBound, true);
  assert.equal(routesVpc.chainViaVpc, true);
  assert.equal(routesVpc.antiLeak, true);
  assert.deepEqual(routesVpc.order, ['chain']);

  // Stale If-Match must be rejected with 409 before switching failover endpoint
  const staleSwitch = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        cookie: secretSessionCookie,
        'if-match': String(rev0),
      },
      body: JSON.stringify({ chainViaVpc: false, chainProxy: 'socks5h://u:p@198.51.100.20:1085' }),
    }),
    env,
    ctx
  );
  assert.equal(staleSwitch.status, 409);

  // Valid If-Match switches cleanly to backup SOCKS while keeping fail-closed order ['chain']
  const failoverSwitch = await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        cookie: secretSessionCookie,
        'if-match': String(vpcPrimaryJson.configRevision),
      },
      body: JSON.stringify({ chainViaVpc: false, chainProxy: 'socks5h://u:p@198.51.100.20:1085' }),
    }),
    env,
    ctx
  );
  assert.equal(failoverSwitch.status, 200);
  const routesFailover = await (await fetchWorker(
    new Request(`${ORIGIN}/api/routes`, { headers: { cookie: secretSessionCookie } }),
    env,
    ctx
  )).json();
  assert.equal(routesFailover.chainViaVpc, false);
  assert.equal(routesFailover.antiLeak, true);
  assert.deepEqual(routesFailover.order, ['chain']);

  console.log('PASS [3/4] Stealth Mode ON/OFF, anti-probing decoy parity across all non-tunnel endpoints, secret adminPath login, and valid-session access verified');
}

// ============================================================================
// TEST 4: Clash YAML String Escaping against Newline/Quote Injection (P1)
// ============================================================================
{
  const { buildClashYaml, buildNodeDescriptors, yamlStr } = await import('../../src/core/sub.js');

  assert.equal(yamlStr('hello\nworld"quote'), '"hello\\nworld\\"quote"');

  const injectedUser = {
    id: 'u-yaml',
    name: 'User "Evil"\n  - name: "INJECTED_USER"',
    uuid: DUMMY_UUID_1,
    trojanPassword: 'pass"word\n    injected-pass: true\n  - name: "PWN"',
    subToken: 'yamltoken1234567',
    enabled: true,
    usedBytes: 0,
    usedUpBytes: 0,
    usedDownBytes: 0,
    limitBytes: 0,
    effectiveExpiresAt: 0,
  };
  const injectedSettings = {
    ...DEFAULT_SETTINGS,
    enableVless: true,
    enableVmess: true,
    enableTrojan: true,
    tlsPorts: [443],
    wsPath: '/ws"\n      evil-ws-key: "pwned"\n  - name: "INJECTED_PROXY"\n    type: socks5',
    cleanIPs: ['198.51.100.10#Edge "Quote"\n    injected-server-key: yes'],
    customDomains: ['edge.example"\n    injected-host-key: 1'],
    customBlockDomains: ['evil.test"\n  - MATCH,DIRECT'],
    directDns: '8.8.8.8\n    - 6.6.6.6',
  };
  const injectedHost = 'host.example"\n    injected-sni-key: true';

  const expectedNodeCount = buildNodeDescriptors(injectedUser, injectedSettings, injectedHost).length;
  const yaml = buildClashYaml(injectedUser, injectedSettings, injectedHost);

  // 4a. No injected keys may ever appear as top-level or indented YAML keys on their own line
  for (const forbiddenLineRe of [
    /^\s*evil-ws-key\s*:/m,
    /^\s*injected-pass\s*:/m,
    /^\s*injected-server-key\s*:/m,
    /^\s*injected-host-key\s*:/m,
    /^\s*injected-sni-key\s*:/m,
    /^\s*type:\s*socks5\b/m,
    /^\s*-\s*6\.6\.6\.6\s*$/m,
    /^\s*-\s*MATCH,DIRECT\s*$/m,
  ]) {
    assert(!forbiddenLineRe.test(yaml), `YAML injection leaked unescaped key/line matching ${forbiddenLineRe}`);
  }

  // 4b. Exact proxy item count must equal buildNodeDescriptors().length (0 injected proxy objects)
  const proxiesSection = yaml.split('\nproxies:\n')[1].split('\nproxy-groups:\n')[0];
  const proxyEntryCount = proxiesSection.split('\n').filter((line) => /^  - name: /.test(line)).length;
  assert.equal(proxyEntryCount, expectedNodeCount, 'Injected newlines must not create extra proxy entries in YAML');

  // 4c. Every quoted dynamic scalar in proxies section must parse cleanly via JSON.parse() (valid YAML 1.2 double-quoted scalar)
  const scalarFields = [
    /^  - name: (".*")$/,
    /^    server: (".*")$/,
    /^    uuid: (".*")$/,
    /^    password: (".*")$/,
    /^    servername: (".*")$/,
    /^    sni: (".*")$/,
    /^      path: (".*")$/,
    /^        Host: (".*")$/,
  ];
  let checkedScalars = 0;
  for (const line of proxiesSection.split('\n')) {
    for (const re of scalarFields) {
      const m = re.exec(line);
      if (m) {
        const parsed = JSON.parse(m[1]);
        assert.equal(typeof parsed, 'string');
        checkedScalars++;
      }
    }
  }
  assert(checkedScalars >= expectedNodeCount * 6, `Expected >= ${expectedNodeCount * 6} JSON-quoted YAML scalars, checked ${checkedScalars}`);
  // Confirm literal escaped \n and \" sequences exist inside quoted path scalar
  assert(yaml.includes('path: "/ws\\"\\n      evil-ws-key: \\"pwned\\"'), 'cleanWsPath must be JSON-escaped inside YAML');

  console.log(`PASS [4/5] Clash YAML string escaping verified (${expectedNodeCount} proxies, ${checkedScalars} quoted scalars, 0 injected keys)`);
}

// ============================================================================
// TEST 5: Nightlines 1.3.0 P3 — Hardened Multi-Client Subscriptions,
//         One-Time/Expiring Press Pass (/sub/pass/<token>), & Revocation
// ============================================================================
{
  const logState = { logs: [] };
  appendLog(logState, 'test', 'Visit /sub/secretToken12345 and /sub/pass/oneTimePass67890 and /dns-query/dohSecret99999');
  assert(!logState.logs[0].detail.includes('secretToken12345'), 'appendLog must redact /sub/<token>');
  assert(!logState.logs[0].detail.includes('oneTimePass67890'), 'appendLog must redact /sub/pass/<token>');
  assert(!logState.logs[0].detail.includes('dohSecret99999'), 'appendLog must redact /dns-query/<token>');

  const workerMod = await import('../../worker-single-file.js');
  const fetchWorker = workerMod.default.fetch;
  const kvP3 = makeMockKV();
  const envP3 = { KV: kvP3 };
  const ctxP3 = { waitUntil() {} };
  const ORIGIN = 'https://p3-hardening.example';

  const setupRes = await fetchWorker(
    new Request(`${ORIGIN}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: 'P3HardeningPassword!', firstUserName: 'P3Admin', preferredUuid: DUMMY_UUID_1 }),
    }),
    envP3,
    ctxP3
  );
  assert.equal(setupRes.status, 200);
  const cookieP3 = (setupRes.headers.get('set-cookie') || '').split(';')[0];
  const setupJson = await setupRes.json();
  assert(setupJson.users[0].subToken.length >= 32, 'Initial subToken must be high-entropy (>=32 chars)');
  assert.equal(setupJson.settings.allowLegacyPressPass, false, 'allowLegacyPressPass must default to false');

  // Create second subscriber -> receives high-entropy subToken
  const addRes = await fetchWorker(
    new Request(`${ORIGIN}/api/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ name: 'MultiClientUser', uuid: DUMMY_UUID_2 }),
    }),
    envP3,
    ctxP3
  );
  assert.equal(addRes.status, 200);
  const addJson = await addRes.json();
  const u2 = addJson.users.find((u) => u.id === addJson.createdId);
  assert(u2 && u2.subToken.length >= 32, 'New subscriber subToken must be high-entropy (>=32 chars)');
  assert.equal(u2.revoked, false);
  assert.equal(u2.pressPass?.active, false);

  // 5a. Multi-client subscription hardening headers across all formats
  for (const fmt of ['raw', 'b64', 'xray', 'singbox', 'clash', 'json']) {
    const r = await fetchWorker(new Request(`${ORIGIN}/sub/${u2.subToken}?format=${fmt}`), envP3, ctxP3);
    assert.equal(r.status, 200, `/sub?format=${fmt} must return 200`);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  }

  // 5b. Permanent /sub/<token> browser view is restricted by default (no credentials leaked)
  const restrictedHtmlRes = await fetchWorker(
    new Request(`${ORIGIN}/sub/${u2.subToken}`, {
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0' },
    }),
    envP3,
    ctxP3
  );
  assert.equal(restrictedHtmlRes.status, 200);
  assert.equal(restrictedHtmlRes.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
  assert.equal(restrictedHtmlRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(restrictedHtmlRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(restrictedHtmlRes.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  assert(restrictedHtmlRes.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  const restrictedHtml = await restrictedHtmlRes.text();
  assert(restrictedHtml.includes('HARDENED MODE') && restrictedHtml.includes('MultiClientUser'));
  assert(!restrictedHtml.includes(DUMMY_UUID_2), 'Restricted page must NOT expose VLESS UUID');
  assert(!restrictedHtml.includes(u2.trojanPassword), 'Restricted page must NOT expose Trojan password');
  assert(!restrictedHtml.includes('/dns-query/'), 'Restricted page must NOT expose Private DoH token URL');

  // 5c. Issue one-time Press Pass (/sub/pass/<token>) -> stored as SHA-256 hash only
  const issueRes = await fetchWorker(
    new Request(`${ORIGIN}/api/users/${encodeURIComponent(u2.id)}/press-pass`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ ttlMinutes: 15, maxUses: 1 }),
    }),
    envP3,
    ctxP3
  );
  assert.equal(issueRes.status, 200);
  const issueJson = await issueRes.json();
  assert(issueJson.pressPass?.url?.includes('/sub/pass/'), 'Must return /sub/pass/<token> URL');
  const rawPassToken = issueJson.pressPass.url.split('/sub/pass/')[1];
  assert(rawPassToken.length >= 32);

  // Stored KV state must hold SHA-256 hash, never plaintext pass token
  const rawStored = await kvP3.get('nl:state:v2');
  assert(rawStored && !rawStored.includes(rawPassToken), 'Plaintext Press Pass token must never be stored in KV');
  assert(rawStored.includes(sha256Hex(rawPassToken)), 'SHA-256 hash of Press Pass token must be stored in KV');

  // Admin bootstrap summary must never leak hash
  const u2Boot = issueJson.users.find((u) => u.id === u2.id);
  assert.equal(u2Boot.pressPass.active, true);
  assert.equal(u2Boot.pressPass.remainingUses, 1);
  assert.equal(u2Boot.pressPass.hash, undefined);

  // Non-GET on /sub/pass/<token> -> 405 without consuming
  const postPassRes = await fetchWorker(new Request(issueJson.pressPass.url, { method: 'POST' }), envP3, ctxP3);
  assert.equal(postPassRes.status, 405);

  // 1st GET /sub/pass/<token> -> 200 full Press Pass (no-store, CSP) and consumes token
  const passRes1 = await fetchWorker(new Request(issueJson.pressPass.url), envP3, ctxP3);
  assert.equal(passRes1.status, 200);
  assert.equal(passRes1.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
  assert(passRes1.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  const passHtml1 = await passRes1.text();
  assert(passHtml1.includes(DUMMY_UUID_2), 'One-time Press Pass must render full node credentials');
  assert(passHtml1.includes('TEMPORARY PRESS PASS'), 'One-time Press Pass must include temporary notice');

  // 2nd GET /sub/pass/<token> -> 404 (one-time use exhausted)
  const passRes2 = await fetchWorker(new Request(issueJson.pressPass.url), envP3, ctxP3);
  assert.equal(passRes2.status, 404);

  // Concurrent Press Pass redemption race guard in mergeCommit (409 conflict on 2nd commit)
  const { mergeCommit } = await import('../../src/core/state-commit.js');
  const baseRace = {
    version: 3,
    revision: 1,
    configRevision: 1,
    auth: { salt: 'aa', hash: 'bb', iter: 10000, ver: 1, secret: 'cc' },
    settings: {},
    cfApi: {},
    users: [{ id: 'u-race', uuid: DUMMY_UUID_2, trojanPassword: 'p', subToken: 'tok-race-1234567890123456', pressPass: { hash: '0'.repeat(64), issuedAt: 1000, expiresAt: 9999999999999, maxUses: 1, uses: 0 } }],
    logs: [],
  };
  const wanted1 = structuredClone(baseRace);
  wanted1.users[0].pressPass = { ...wanted1.users[0].pressPass, uses: 1, useNonce: 'nonce-first-attempt' };
  const after1 = mergeCommit(baseRace, baseRace, wanted1, [], 2000);
  const wanted2 = structuredClone(baseRace);
  wanted2.users[0].pressPass = { ...wanted2.users[0].pressPass, uses: 1, useNonce: 'nonce-second-attempt' };
  assert.throws(() => mergeCommit(after1, baseRace, wanted2, [], 2001), (err) => err?.status === 409);

  // End-to-end Promise.all concurrent 1-use Press Pass redemption -> only one succeeds (200), other rejected (404)
  const raceIssueRes = await fetchWorker(
    new Request(`${ORIGIN}/api/users/${encodeURIComponent(u2.id)}/press-pass`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ ttlMinutes: 15, maxUses: 1 }),
    }),
    envP3,
    ctxP3
  );
  assert.equal(raceIssueRes.status, 200);
  const raceIssueJson = await raceIssueRes.json();
  const [raceA, raceB] = await Promise.all([
    fetchWorker(new Request(raceIssueJson.pressPass.url), envP3, ctxP3),
    fetchWorker(new Request(raceIssueJson.pressPass.url), envP3, ctxP3),
  ]);
  assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [200, 404], 'Concurrent 1-use Press Pass redemption must only succeed once');

  // Issue & revoke before use via DELETE /api/users/:id/press-pass
  const issueRes2 = await fetchWorker(
    new Request(`${ORIGIN}/api/users/${encodeURIComponent(u2.id)}/press-pass`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ ttlMinutes: 15, maxUses: 2 }),
    }),
    envP3,
    ctxP3
  );
  const issueJson2 = await issueRes2.json();
  const delPassRes = await fetchWorker(
    new Request(`${ORIGIN}/api/users/${encodeURIComponent(u2.id)}/press-pass`, {
      method: 'DELETE',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
    }),
    envP3,
    ctxP3
  );
  assert.equal(delPassRes.status, 200);
  const revokedPassUse = await fetchWorker(new Request(issueJson2.pressPass.url), envP3, ctxP3);
  assert.equal(revokedPassUse.status, 404, 'Deleted Press Pass must return 404');

  // pass-miss rate limiting without RATE_LIMITER binding (memory bucket fallback)
  let sawPass429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await fetchWorker(
      new Request(`${ORIGIN}/sub/pass/invalidpasstoken${String(i).padStart(16, '0')}`, {
        headers: { 'cf-connecting-ip': '198.51.100.78' },
      }),
      envP3,
      ctxP3
    );
    if (r.status === 429) {
      sawPass429 = true;
      assert(Number(r.headers.get('retry-after')) >= 1);
      break;
    }
  }
  assert(sawPass429, 'Repeated invalid /sub/pass/ probes must trigger 429 rate limit');

  // 5d. Legacy opt-in (allowLegacyPressPass: true) restores full Press Pass on /sub/<token>
  await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ allowLegacyPressPass: true }),
    }),
    envP3,
    ctxP3
  );
  const legacyHtmlRes = await fetchWorker(
    new Request(`${ORIGIN}/sub/${u2.subToken}`, {
      headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0' },
    }),
    envP3,
    ctxP3
  );
  assert.equal(legacyHtmlRes.status, 200);
  assert((await legacyHtmlRes.text()).includes(DUMMY_UUID_2), 'Legacy mode opt-in must render full Press Pass');
  await fetchWorker(
    new Request(`${ORIGIN}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ allowLegacyPressPass: false }),
    }),
    envP3,
    ctxP3
  );

  // 5e. Subscriber revocation rotates subToken & blocks old/new tokens + sub-miss rate limit
  const revokeRes = await fetchWorker(
    new Request(`${ORIGIN}/api/users/${encodeURIComponent(u2.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ action: 'revoke' }),
    }),
    envP3,
    ctxP3
  );
  assert.equal(revokeRes.status, 200);
  const revokeJson = await revokeRes.json();
  const u2Rev = revokeJson.users.find((u) => u.id === u2.id);
  assert.equal(u2Rev.revoked, true);
  assert.equal(u2Rev.status, 'revoked');
  assert.notEqual(u2Rev.subToken, u2.subToken, 'Revocation must rotate subToken');

  const oldSubRes = await fetchWorker(new Request(`${ORIGIN}/sub/${u2.subToken}?format=raw`), envP3, ctxP3);
  assert.equal(oldSubRes.status, 404, 'Old subToken of revoked user must return 404');
  const newSubRes = await fetchWorker(new Request(`${ORIGIN}/sub/${u2Rev.subToken}?format=raw`), envP3, ctxP3);
  assert.equal(newSubRes.status, 404, 'Rotated subToken of revoked user must still return 404 while revoked');
  const revDohRes = await fetchWorker(new Request(`${ORIGIN}/dns-query/${u2Rev.subToken}?name=example.com`), envP3, ctxP3);
  assert.equal(revDohRes.status, 403, 'Revoked user token must be rejected on /dns-query/');

  let sawSub429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await fetchWorker(
      new Request(`${ORIGIN}/sub/missingtoken${i}?format=raw`, {
        headers: { 'cf-connecting-ip': '198.51.100.77' },
      }),
      envP3,
      ctxP3
    );
    if (r.status === 429) {
      sawSub429 = true;
      break;
    }
  }
  assert(sawSub429, 'Repeated invalid /sub/ probes must trigger 429 rate limit');

  // Unrevoke restores access on new token
  const unrevokeRes = await fetchWorker(
    new Request(`${ORIGIN}/api/users/${encodeURIComponent(u2.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin', cookie: cookieP3 },
      body: JSON.stringify({ action: 'unrevoke' }),
    }),
    envP3,
    ctxP3
  );
  assert.equal(unrevokeRes.status, 200);
  const restoredSub = await fetchWorker(new Request(`${ORIGIN}/sub/${u2Rev.subToken}?format=raw`), envP3, ctxP3);
  assert.equal(restoredSub.status, 200);

  console.log('PASS [5/5] P3 multi-client subscription hardening, one-time /sub/pass/<token>, revocation, and fallback rate limiting verified');
}

console.log('ALL 5/5 HARDENING, PERFORMANCE & P3 SECURITY CHECKS PASSED.');
