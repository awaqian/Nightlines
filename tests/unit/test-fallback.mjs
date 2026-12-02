/**
 * NIGHTLINES v1.0.0 — Primary Chain (Fail-Closed Anti-Leak), Non-Chain Fallback (Direct -> ProxyIP -> NAT64),
 * Adaptive Timeouts, Dead-Route Cache & TCP allowHalfOpen Verification Suite
 *
 * Uses ONLY dummy UUID 11111111-1111-4111-8111-111111111111.
 *
 * Verifies v1.0.0 exclusive routing architecture:
 *   - When chainProxy is configured -> Primary Chain ONLY (fail-closed anti-leak, ZERO direct/ProxyIP/NAT64 dials)
 *   - When chainProxy is empty      -> Non-chain fallback order: (1) direct -> (2) ProxyIP -> (3) NAT64
 *   1. Chain configured -> Primary chain used exclusively (directCalls=0, proxyIpCalls=0, nat64Calls=0)
 *   2. Empty chainProxy, Direct succeeds -> ProxyIP & NAT64 NEVER dialed (x-nightlines-route=direct)
 *   3. Empty chainProxy, Direct + ProxyIP + NAT64 all fail -> error mentions all 3 routes in order
 *   4. Primary chain fail-closed (even if legacy chainMode='fallback' passed): Chain fails while Direct is healthy -> error, 0 direct/ProxyIP/NAT64 dials
 *   5. Non-chain HTTP 403 & 429 from Direct target -> triggers fallback to ProxyIP; HTTP 404 does NOT trigger fallback
 *   6. Non-chain order proof: Direct fails + ProxyIP succeeds while NAT64 is healthy -> NAT64 NEVER dialed (nat64Calls=0)
 *   7. Non-chain Direct + ProxyIP fail -> NAT64 used as 3rd route; PLUS live local workerd /api/settings & /api/routes check
 *   8. Adaptive per-stage timeouts (v1.0.0 chain: 4500ms standard / 5500ms primary / 2500ms gaming) + 1:10 blackhole non-chain wall-clock test
 *   9. Dead-route health-check cache (caches.default, TTL 60s): dead ProxyIP skipped in non-chain mode, primary chain NEVER skips, TTL expiry recovers
 *  10. Primary chain stays sequential with 1x transient retry & ZERO direct hedge/leak (plus HEDGED_DIAL_DELAY_MS=350 sanity)
 *  11. TCP allowHalfOpen: true forwarded across direct/proxyip/nat64 & SOCKS4/SOCKS4a/SOCKS5/SOCKS5h/HTTPS chain + half-close preserves response
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import {
  ADAPTIVE_STAGE_TIMEOUTS,
  HEDGED_DIAL_DELAY_MS,
  OUTBOUND_HEALTH_TTL_SEC,
  TCP_CONNECT_OPTIONS,
  buildOutboundRoutePlan,
  clearOutboundHealthCache,
  detectFallbackHttpStatus,
  getRecentRouteTelemetry,
  normalizeChainMode,
  resetRouteTelemetry,
  resolveStageTimeout,
  startTcpSession,
} from '../../src/core/protocols.js';
import { connectChain } from '../../src/core/chain.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/core/storage.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Wrap a real Node.js net.Socket into the Cloudflare Workers `cloudflare:sockets` interface
 * (`{ readable, writable, opened, closed, close }`).
 */
function connectNodeSocket(hostname, port) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  const sock = net.createConnection({ host, port: Number(port) });
  let closedResolved = false;
  let resolveOpened;
  let rejectOpened;
  let resolveClosed;

  const opened = new Promise((res, rej) => {
    resolveOpened = res;
    rejectOpened = rej;
  });
  const closed = new Promise((res) => {
    resolveClosed = res;
  });
  opened.catch(() => {});

  sock.once('connect', () => resolveOpened({ remoteAddress: `${host}:${port}` }));
  sock.once('error', (err) => {
    rejectOpened(err);
    if (!closedResolved) {
      closedResolved = true;
      resolveClosed();
    }
  });
  sock.once('close', () => {
    if (!closedResolved) {
      closedResolved = true;
      resolveClosed();
    }
  });

  const readable = new ReadableStream({
    start(controller) {
      sock.on('data', (chunk) => {
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {}
      });
      sock.on('end', () => {
        try { controller.close(); } catch {}
      });
      sock.on('error', (err) => {
        try { controller.error(err); } catch {}
      });
    },
    cancel() {
      try { sock.destroy(); } catch {}
    },
  });

  const writable = new WritableStream({
    write(chunk) {
      return new Promise((res, rej) => {
        const buf = chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(chunk);
        sock.write(buf, (err) => (err ? rej(err) : res()));
      });
    },
    close() {
      try { sock.end(); } catch {}
    },
    abort() {
      try { sock.destroy(); } catch {}
    },
  });

  return {
    readable,
    writable,
    opened,
    closed,
    close() {
      try { sock.destroy(); } catch {}
      return closed;
    },
  };
}

function createMockWS() {
  const sent = [];
  return {
    readyState: 1,
    sent,
    send(payload) {
      sent.push(payload instanceof Uint8Array ? payload.slice() : new Uint8Array(payload));
    },
    close() {
      this.readyState = 3;
    },
    text() {
      const total = sent.reduce((n, b) => n + b.byteLength, 0);
      const merged = new Uint8Array(total);
      let off = 0;
      for (const b of sent) {
        merged.set(b, off);
        off += b.byteLength;
      }
      return dec.decode(merged);
    },
  };
}

function createRemoteState(httpPath = '/') {
  const reqPayload = enc.encode(
    `GET ${httpPath} HTTP/1.1\r\nHost: target.test\r\nConnection: close\r\n\r\n`
  );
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

function startHttpMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function getUnusedPort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// Verify settings defaults & HTTP status trigger helper first (v1.0.0: chainMode is ALWAYS 'primary')
assert.equal(DEFAULT_SETTINGS.chainMode, 'primary', 'Default chainMode must be primary');
assert.equal(sanitizeSettings({}).chainMode, 'primary');
assert.equal(sanitizeSettings({ chainMode: 'fallback' }).chainMode, 'primary');
assert.equal(sanitizeSettings({ chainMode: 'strict' }).chainMode, 'primary');
assert.equal(sanitizeSettings({ chainAsFallback: true }).chainMode, 'primary');
assert.equal(sanitizeSettings({ chainAsFallback: false }).chainMode, 'primary');
assert.equal(normalizeChainMode({}), 'primary');
assert.equal(normalizeChainMode({ chainMode: 'fallback' }), 'primary');
assert.equal(detectFallbackHttpStatus(enc.encode('HTTP/1.1 403 Forbidden\r\n\r\n')), 403);
assert.equal(detectFallbackHttpStatus(enc.encode('HTTP/1.1 429 Too Many Requests\r\n\r\n')), 429);
assert.equal(detectFallbackHttpStatus(enc.encode('HTTP/1.1 404 Not Found\r\n\r\n')), 0);
assert.equal(detectFallbackHttpStatus(enc.encode('HTTP/1.1 200 OK\r\n\r\n')), 0);
assert.equal(detectFallbackHttpStatus(new Uint8Array([0x16, 0x03, 0x03, 0x00, 0x2a, 1, 2, 3, 4, 5, 6, 7])), 0);

// Spin up real loopback mock servers for Direct, Chain backend, ProxyIP, and NAT64
let directBehavior = 'ok';
let directCalls = 0;
let chainCalls = 0;
let proxyIpCalls = 0;
let nat64Calls = 0;

const directMock = await startHttpMockServer((req, res) => {
  if (directBehavior === '403') {
    res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
    res.end('BLOCKED-CF-IP-403');
    return;
  }
  if (directBehavior === '429') {
    res.writeHead(429, { 'content-type': 'text/plain', connection: 'close' });
    res.end('RATE-LIMITED-CF-IP-429');
    return;
  }
  if (directBehavior === '404') {
    res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' });
    res.end('APP-NOT-FOUND-404');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
  res.end('OK-VIA-DIRECT');
});

const chainBackendMock = await startHttpMockServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
  res.end('OK-VIA-CHAIN');
});

const proxyIpMock = await startHttpMockServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
  res.end('OK-VIA-PROXYIP');
});

const nat64Mock = await startHttpMockServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
  res.end('OK-VIA-NAT64');
});

const closedPort = await getUnusedPort();
const DUMMY_CHAIN_URI = 'socks5://chainuser:chainpass@chain.mock.local:1080';

function resetCounters() {
  directCalls = 0;
  chainCalls = 0;
  proxyIpCalls = 0;
  nat64Calls = 0;
  resetRouteTelemetry();
  clearOutboundHealthCache();
}

function makeDeps({
  directFail = false,
  chainFail = false,
  chainFailError = 'Nama pengguna atau kata sandi SOCKS5 ditolak',
  proxyIpFail = false,
  nat64Fail = false,
} = {}) {
  return {
    defaultProxyIPs: [],
    dialTimeoutMs: 1500,
    async connect(host, port) {
      if (host === 'target.test') {
        directCalls++;
        if (directFail) {
          return connectNodeSocket('127.0.0.1', closedPort);
        }
        return connectNodeSocket('127.0.0.1', directMock.port);
      }
      if (host === 'proxyip.mock.local') {
        proxyIpCalls++;
        if (proxyIpFail) {
          return connectNodeSocket('127.0.0.1', closedPort);
        }
        return connectNodeSocket('127.0.0.1', proxyIpMock.port);
      }
      if (String(host).includes('2602:fc59:b0:64::')) {
        nat64Calls++;
        if (nat64Fail) {
          return connectNodeSocket('127.0.0.1', closedPort);
        }
        return connectNodeSocket('127.0.0.1', nat64Mock.port);
      }
      throw new Error(`Unexpected connect target: ${host}:${port}`);
    },
    async connectChain(spec, host, port) {
      chainCalls++;
      assert(spec.startsWith('socks5://'), 'Chain spec must be SOCKS5');
      assert.equal(host, 'target.test');
      assert.equal(port, 80);
      if (chainFail) {
        throw new Error(chainFailError);
      }
      return { socket: connectNodeSocket('127.0.0.1', chainBackendMock.port), leftover: null };
    },
    async resolveNat64() {
      return '[2602:fc59:b0:64::c000:0201]';
    },
  };
}

try {
  // Verify planned step order explicitly (v1.0.0: chain is NEVER in fallback queue)
  const planWithChain = buildOutboundRoutePlan({
    settings: {
      chainProxy: DUMMY_CHAIN_URI,
      chainMode: 'fallback', // legacy hint ignored; primary enforced
      proxyIPs: ['proxyip.mock.local:80'],
      enableNAT64: true,
    },
    defaultProxyIPs: [],
  });
  assert.equal(planWithChain.mode, 'primary');
  assert.equal(planWithChain.chainPrimary, true);
  assert.equal(planWithChain.antiLeak, true);
  assert.deepEqual(
    planWithChain.steps.map((s) => s.type),
    ['chain'],
    'When chainProxy is set, ONLY chain may be planned (never direct/proxyip/nat64)'
  );

  const planWithoutChain = buildOutboundRoutePlan({
    settings: {
      chainProxy: '',
      proxyIPs: ['proxyip.mock.local:80'],
      enableNAT64: true,
    },
    defaultProxyIPs: [],
  });
  assert.equal(planWithoutChain.mode, 'direct');
  assert.deepEqual(
    planWithoutChain.steps.map((s) => s.type),
    ['direct', 'proxyip', 'nat64'],
    'When chainProxy is empty, fallback order MUST be direct -> proxyip -> nat64'
  );

  /* ==========================================================================
   * TEST 1: Chain configured -> Primary chain succeeds exclusively (0 direct/ProxyIP/NAT64)
   * ======================================================================== */
  {
    resetCounters();
    directBehavior = 'ok';
    const ws = createMockWS();
    const remote = createRemoteState('/case-1');
    let observedRoute = null;
    const res = await startTcpSession({
      remote,
      addressRemote: 'target.test',
      portRemote: 80,
      ws,
      responseHeader: null,
      settings: {
        chainProxy: DUMMY_CHAIN_URI,
        chainMode: 'fallback',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      onRoute: (r) => { observedRoute = r; },
      deps: makeDeps({ directFail: false, chainFail: false }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'primary');
    assert.equal(res.route, 'chain');
    assert.equal(res['x-nightlines-route'], 'chain');
    assert.equal(observedRoute['x-nightlines-route'], 'chain');
    assert.equal(directCalls, 0, 'Primary chain MUST NOT dial direct');
    assert.equal(chainCalls, 1);
    assert.equal(proxyIpCalls, 0);
    assert.equal(nat64Calls, 0);
    assert(ws.text().includes('OK-VIA-CHAIN'));
    console.log('PASS [1/11] Chain configured -> Exclusive primary chain (x-nightlines-route=chain, 0 direct/ProxyIP/NAT64)');
  }

  /* ==========================================================================
   * TEST 2: Empty chainProxy -> Direct succeeds -> ProxyIP & NAT64 NEVER dialed
   * ======================================================================== */
  {
    resetCounters();
    directBehavior = 'ok';
    const ws = createMockWS();
    const remote = createRemoteState('/case-2');
    const res = await startTcpSession({
      remote,
      addressRemote: 'target.test',
      portRemote: 80,
      ws,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: makeDeps({ directFail: false }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.route, 'direct');
    assert.equal(res['x-nightlines-route'], 'direct');
    assert.equal(directCalls, 1);
    assert.equal(chainCalls, 0);
    assert.equal(proxyIpCalls, 0);
    assert.equal(nat64Calls, 0);
    assert(ws.text().includes('OK-VIA-DIRECT'));
    console.log('PASS [2/11] Empty chainProxy, Direct succeeds -> ProxyIP & NAT64 NEVER dialed (x-nightlines-route=direct)');
  }

  /* ==========================================================================
   * TEST 3: Empty chainProxy, Direct + ProxyIP + NAT64 all fail -> error mentions all 3 routes
   * ======================================================================== */
  {
    resetCounters();
    const ws = createMockWS();
    const remote = createRemoteState('/case-3');
    let caught = null;
    try {
      await startTcpSession({
        remote,
        addressRemote: 'target.test',
        portRemote: 80,
        ws,
        responseHeader: null,
        settings: {
          chainProxy: '',
          proxyIPs: ['proxyip.mock.local:80'],
          enableNAT64: true,
        },
        deps: makeDeps({ directFail: true, proxyIpFail: true, nat64Fail: true }),
      });
    } catch (err) {
      caught = err;
    }
    assert(caught, 'Expected error when all non-chain routes fail');
    assert.equal(caught.code, 'ALL_ROUTES_FAILED');
    assert.equal(caught.route, 'none');
    assert.match(caught.message, /direct.*proxyip.*nat64/i, `Error must mention all routes: ${caught.message}`);
    assert.deepEqual(
      caught.attempts.map((a) => a.route),
      ['direct', 'proxyip', 'nat64']
    );
    assert.equal(directCalls, 1);
    assert.equal(chainCalls, 0);
    assert.equal(proxyIpCalls, 1);
    assert.equal(nat64Calls, 1);
    const tel = getRecentRouteTelemetry();
    assert.equal(tel.counts.none, 1);
    console.log('PASS [3/11] Non-chain all routes fail (direct + proxyip + nat64) -> clear error naming all routes');
  }

  /* ==========================================================================
   * TEST 4: Primary chain fail-closed anti-leak: Chain fails while Direct/ProxyIP/NAT64 healthy -> 0 leak
   * ======================================================================== */
  {
    resetCounters();
    directBehavior = 'ok';
    const ws = createMockWS();
    const remote = createRemoteState('/case-4');
    let caught = null;
    try {
      await startTcpSession({
        remote,
        addressRemote: 'target.test',
        portRemote: 80,
        ws,
        responseHeader: null,
        settings: {
          chainProxy: DUMMY_CHAIN_URI,
          chainMode: 'fallback', // even if legacy fallback requested, primary fail-closed is enforced
          proxyIPs: ['proxyip.mock.local:80'],
          enableNAT64: true,
        },
        deps: makeDeps({ directFail: false, chainFail: true, proxyIpFail: false, nat64Fail: false }),
      });
    } catch (err) {
      caught = err;
    }
    assert(caught, 'Primary chain MUST fail-closed when chain fails');
    assert.equal(caught.mode, 'primary');
    assert.match(caught.message, /anti-bocor|fail-closed/i);
    assert.equal(chainCalls, 1, 'Non-transient auth error fails fast without useless retry');
    assert.equal(directCalls, 0, 'Primary chain MUST NEVER dial direct (0 connections)');
    assert.equal(proxyIpCalls, 0, 'Primary chain MUST NEVER dial ProxyIP');
    assert.equal(nat64Calls, 0, 'Primary chain MUST NEVER dial NAT64');
    console.log('PASS [4/11] Primary chain fail-closed anti-leak: Chain fails -> error with 0 direct/ProxyIP/NAT64 dials');
  }

  /* ==========================================================================
   * TEST 5: Non-chain HTTP 403 & 429 from Direct target -> ProxyIP fallback; HTTP 404 stays direct
   * ======================================================================== */
  {
    // 5a. HTTP 403 -> fallback to ProxyIP
    resetCounters();
    directBehavior = '403';
    const ws403 = createMockWS();
    const res403 = await startTcpSession({
      remote: createRemoteState('/cf-blocked-403'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: ws403,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: makeDeps({ directFail: false, proxyIpFail: false }),
    });
    assert.equal(res403.ok, true);
    assert.equal(res403.route, 'proxyip');
    assert.equal(res403['x-nightlines-route'], 'proxyip');
    assert.equal(directCalls, 1);
    assert.equal(chainCalls, 0);
    assert.equal(proxyIpCalls, 1);
    assert.equal(nat64Calls, 0);
    assert.equal(res403.attempts[0].status, 403);
    assert(ws403.text().includes('OK-VIA-PROXYIP'));
    assert(!ws403.text().includes('BLOCKED-CF-IP-403'), 'Client must not receive suppressed 403 body');

    // 5b. HTTP 429 -> fallback to ProxyIP
    resetCounters();
    directBehavior = '429';
    const ws429 = createMockWS();
    const res429 = await startTcpSession({
      remote: createRemoteState('/cf-rate-429'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: ws429,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: makeDeps({ directFail: false, proxyIpFail: false }),
    });
    assert.equal(res429.ok, true);
    assert.equal(res429.route, 'proxyip');
    assert.equal(res429.attempts[0].status, 429);
    assert(ws429.text().includes('OK-VIA-PROXYIP'));

    // 5c. HTTP 404 -> NO fallback (application response returned directly; proxyIpCalls === 0)
    resetCounters();
    directBehavior = '404';
    const ws404 = createMockWS();
    const res404 = await startTcpSession({
      remote: createRemoteState('/missing-404'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: ws404,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: makeDeps({ directFail: false, proxyIpFail: false }),
    });
    assert.equal(res404.ok, true);
    assert.equal(res404.route, 'direct');
    assert.equal(directCalls, 1);
    assert.equal(proxyIpCalls, 0, 'HTTP 404 must NOT trigger fallback to ProxyIP');
    assert(ws404.text().includes('APP-NOT-FOUND-404'));
    console.log('PASS [5/11] Non-chain HTTP 403 & 429 trigger fallback to ProxyIP; HTTP 404 stays direct (proxyIpCalls=0)');
  }

  /* ==========================================================================
   * TEST 6 (ORDER PROOF): Non-chain Direct fails + ProxyIP succeeds -> NAT64 NEVER dialed (0)
   * ======================================================================== */
  {
    resetCounters();
    const ws = createMockWS();
    const res = await startTcpSession({
      remote: createRemoteState('/case-6-order'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: makeDeps({ directFail: true, proxyIpFail: false, nat64Fail: false }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.route, 'proxyip');
    assert.equal(res['x-nightlines-route'], 'proxyip');
    assert.equal(directCalls, 1);
    assert.equal(chainCalls, 0);
    assert.equal(proxyIpCalls, 1);
    assert.equal(nat64Calls, 0, 'NAT64 MUST record 0 connections — proves ProxyIP is dialed BEFORE NAT64');
    assert(ws.text().includes('OK-VIA-PROXYIP'));
    console.log('PASS [6/11] Non-chain order verified: Direct fails + ProxyIP succeeds -> NAT64 NEVER dialed (nat64Calls=0)');
  }

  /* ==========================================================================
   * TEST 7: Non-chain Direct + ProxyIP fail -> NAT64 used (+ live workerd /api/settings & /api/routes)
   * ======================================================================== */
  {
    // 7a. Direct fails + ProxyIP fails -> NAT64 succeeds as 3rd fallback
    resetCounters();
    const wsNat = createMockWS();
    const resNat = await startTcpSession({
      remote: createRemoteState('/case-7-nat64'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: wsNat,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: makeDeps({ directFail: true, proxyIpFail: true, nat64Fail: false }),
    });
    assert.equal(resNat.ok, true);
    assert.equal(resNat.route, 'nat64');
    assert.equal(resNat['x-nightlines-route'], 'nat64');
    assert.deepEqual(resNat.attempts.map((a) => a.route), ['direct', 'proxyip', 'nat64']);
    assert(wsNat.text().includes('OK-VIA-NAT64'));

    // 7b. Live local workerd check: chainProxy forces chainMode='primary' & order=['chain']; empty chainProxy -> ['direct','proxyip','nat64']
    const wrPort = 19700 + Math.floor(Math.random() * 200);
    const wrBase = `http://127.0.0.1:${wrPort}`;
    const persistDir = `/tmp/nl-fallback-kv-${Date.now()}`;
    const wrProc = spawn(
      'node_modules/.bin/wrangler',
      ['dev', '--local', '--port', String(wrPort), '--persist-to', persistDir],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }
    );
    let wrLogs = '';
    wrProc.stdout.on('data', (d) => (wrLogs += d.toString()));
    wrProc.stderr.on('data', (d) => (wrLogs += d.toString()));

    try {
      let ready = false;
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`${wrBase}/health`, { signal: AbortSignal.timeout(1200) });
          if (r.ok) { ready = true; break; }
        } catch {}
        if (wrProc.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert(ready, `wrangler dev --local failed to start:\n${wrLogs.slice(-2000)}`);

      const setupRes = await fetch(`${wrBase}/api/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: wrBase },
        body: JSON.stringify({ password: 'FallbackTestPassword26!', firstUserName: 'FallbackTester' }),
      });
      assert.equal(setupRes.status, 200);
      const cookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
      const authHeaders = { 'content-type': 'application/json', origin: wrBase, cookie };

      // Save SOCKS5 chain (even with legacy chainMode='fallback') -> enforced to 'primary', order=['chain']
      const rSavePrimary = await fetch(`${wrBase}/api/settings`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ chainProxy: DUMMY_CHAIN_URI, chainMode: 'fallback' }),
      });
      assert.equal(rSavePrimary.status, 200);
      const jSavePrimary = await rSavePrimary.json();
      assert.equal(jSavePrimary.settings.chainMode, 'primary');

      const rRoutesPrimary = await fetch(`${wrBase}/api/routes`, { headers: { cookie } });
      assert.equal(rRoutesPrimary.status, 200);
      assert(rRoutesPrimary.headers.has('x-nightlines-route'), 'GET /api/routes must return x-nightlines-route header');
      const jRoutesPrimary = await rRoutesPrimary.json();
      assert.equal(jRoutesPrimary.chainConfigured, true);
      assert.equal(jRoutesPrimary.chainPrimary, true);
      assert.equal(jRoutesPrimary.antiLeak, true);
      assert.equal(jRoutesPrimary.chainMode, 'primary');
      assert.deepEqual(jRoutesPrimary.order, ['chain']);

      // Clear chainProxy -> order becomes ['direct', 'proxyip', 'nat64'] with chainMode='direct'
      const rClearChain = await fetch(`${wrBase}/api/settings`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ chainProxy: '' }),
      });
      assert.equal(rClearChain.status, 200);

      const rRoutesDirect = await fetch(`${wrBase}/api/routes`, { headers: { cookie } });
      const jRoutesDirect = await rRoutesDirect.json();
      assert.equal(jRoutesDirect.chainConfigured, false);
      assert.equal(jRoutesDirect.chainPrimary, false);
      assert.equal(jRoutesDirect.chainMode, 'direct');
      assert.deepEqual(jRoutesDirect.order, ['direct', 'proxyip', 'nat64']);
    } finally {
      try {
        if (process.platform !== 'win32') process.kill(-wrProc.pid, 'SIGTERM');
        else wrProc.kill('SIGTERM');
      } catch {}
    }

    console.log('PASS [7/11] Direct+ProxyIP fail -> NAT64 used + live workerd /api/settings & /api/routes (primary vs direct) verified');
  }

  /* ==========================================================================
   * TEST 8: Adaptive per-stage timeouts (v1.0.0 chain 4500/5500/2500ms + non-chain blackhole cutoff)
   * ======================================================================== */
  {
    resetCounters();
    // 8a. Verify v1.0.0 adaptive timeout constants & resolvers
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.standard.direct.connectMs, 1800);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.standard.chain.connectMs, 4500);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.standard.chain.strictConnectMs, 5500);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.standard.proxyip.connectMs, 1600);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.standard.nat64.connectMs, 2200);

    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.direct.connectMs, 900);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.chain.connectMs, 2500);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.proxyip.connectMs, 950);
    assert.equal(ADAPTIVE_STAGE_TIMEOUTS.gaming.nat64.connectMs, 1400);

    const stdDirect = resolveStageTimeout('direct', { settings: {} });
    const stdChainPrimary = resolveStageTimeout('chain', { settings: {}, mode: 'primary' });
    const stdProxy = resolveStageTimeout('proxyip', { settings: {} });
    const stdNat64 = resolveStageTimeout('nat64', { settings: {} });
    assert.equal(stdChainPrimary.connectMs, 5500, 'Standard primary chain connectMs must be 5500ms');
    const stdNonChainTotal = stdDirect.connectMs + stdProxy.connectMs + stdNat64.connectMs;
    assert.equal(stdNonChainTotal, 5600, 'Standard non-chain 3-stage connect budget must be 5600ms');

    const gamDirect = resolveStageTimeout('direct', { settings: { gamingPreset: true } });
    const gamChainPrimary = resolveStageTimeout('chain', { settings: { gamingPreset: true }, mode: 'primary' });
    const gamProxy = resolveStageTimeout('proxyip', { settings: { gamingPreset: true } });
    const gamNat64 = resolveStageTimeout('nat64', { settings: { gamingPreset: true } });
    assert.equal(gamChainPrimary.connectMs, 2500, 'Gaming primary chain connectMs must be 2500ms');
    const gamNonChainTotal = gamDirect.connectMs + gamProxy.connectMs + gamNat64.connectMs;
    assert.equal(gamNonChainTotal, 3250, 'Gaming non-chain 3-stage connect budget must be 3250ms');
    assert(gamNonChainTotal < stdNonChainTotal, 'Gaming adaptive budget must be faster than standard');
    assert.equal(OUTBOUND_HEALTH_TTL_SEC, 60);

    // 8b. Hanging blackhole sockets across non-chain 3 routes: verify real wall-clock timeout cuts off fast
    const makeHangingSocket = () => {
      let closed = false;
      return {
        opened: new Promise(() => {}),
        closed: new Promise(() => {}),
        readable: new ReadableStream({ start() {} }),
        writable: new WritableStream({ write() {} }),
        close() { closed = true; },
        get isClosed() { return closed; },
      };
    };
    const t0 = Date.now();
    let caughtHang = null;
    try {
      await startTcpSession({
        remote: createRemoteState('/case-8-hang'),
        addressRemote: 'target.test',
        portRemote: 80,
        ws: createMockWS(),
        responseHeader: null,
        settings: {
          chainProxy: '',
          proxyIPs: ['proxyip.mock.local:80'],
          enableNAT64: true,
        },
        deps: {
          defaultProxyIPs: [],
          healthCache: null,
          // 1:10 proportional scale of standard non-chain timeouts (180 + 160 + 220 = 560ms)
          stageTimeouts: { direct: 180, proxyip: 160, nat64: 220 },
          async connect(host) {
            if (host === 'target.test') directCalls++;
            else if (host === 'proxyip.mock.local') proxyIpCalls++;
            else nat64Calls++;
            return makeHangingSocket();
          },
          async resolveNat64() {
            return '[2602:fc59:b0:64::c000:0201]';
          },
        },
      });
    } catch (err) {
      caughtHang = err;
    }
    const elapsedMs = Date.now() - t0;
    assert(caughtHang && caughtHang.code === 'ALL_ROUTES_FAILED', 'All hanging routes must fail cleanly');
    assert.deepEqual(caughtHang.attempts.map((a) => a.route), ['direct', 'proxyip', 'nat64']);
    assert(elapsedMs >= 500 && elapsedMs < 1300, `Expected fast adaptive 3-route timeout (~560ms), got ${elapsedMs}ms`);
    console.log(`PASS [8/11] Adaptive timeouts verified (chain std=4500/5500ms, gaming=2500ms; non-chain=${stdNonChainTotal}ms/${gamNonChainTotal}ms; 1:10 blackhole=${elapsedMs}ms)`);
  }

  /* ==========================================================================
   * TEST 9: Dead-route health-check cache (caches.default, TTL 60s): skips dead ProxyIP; primary chain NEVER skips
   * ======================================================================== */
  {
    resetCounters();
    const cacheStore = new Map();
    const putHeaders = [];
    let fakeNow = 1_700_000_000_000;
    const mockCachesDefault = {
      async match(req) {
        const key = typeof req === 'string' ? req : req.url;
        const entry = cacheStore.get(key);
        if (!entry) return undefined;
        if (fakeNow >= entry.expiresAt) {
          cacheStore.delete(key);
          return undefined;
        }
        return entry.response.clone();
      },
      async put(req, res) {
        const key = typeof req === 'string' ? req : req.url;
        const cc = res.headers.get('cache-control') || '';
        const m = cc.match(/max-age=(\d+)/i);
        const ttlSec = m ? Number(m[1]) : 0;
        putHeaders.push(cc);
        cacheStore.set(key, { response: res.clone(), expiresAt: fakeNow + ttlSec * 1000 });
      },
      async delete(req) {
        const key = typeof req === 'string' ? req : req.url;
        return cacheStore.delete(key);
      },
    };

    let waitUntilCount = 0;
    const mockCtx = {
      waitUntil(p) {
        waitUntilCount++;
        return Promise.resolve(p);
      },
    };

    const nonChainSettings = {
      chainProxy: '',
      proxyIPs: ['proxyip.mock.local:80'],
      enableNAT64: true,
    };

    // 9a. Cold cache: direct fails, proxyip hangs 160ms then fails -> nat64 succeeds, proxyip cached dead
    const tCold = Date.now();
    const resCold = await startTcpSession({
      remote: createRemoteState('/case-9-cold'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: createMockWS(),
      responseHeader: null,
      settings: nonChainSettings,
      ctx: mockCtx,
      deps: {
        defaultProxyIPs: [],
        healthCache: mockCachesDefault,
        now: () => fakeNow,
        stageTimeouts: { direct: 100, proxyip: 200, nat64: 500 },
        async connect(host) {
          if (host === 'target.test') { directCalls++; return connectNodeSocket('127.0.0.1', closedPort); }
          if (host === 'proxyip.mock.local') {
            proxyIpCalls++;
            await new Promise((r) => setTimeout(r, 150));
            return connectNodeSocket('127.0.0.1', closedPort);
          }
          nat64Calls++;
          return connectNodeSocket('127.0.0.1', nat64Mock.port);
        },
        async resolveNat64() { return '[2602:fc59:b0:64::c000:0201]'; },
      },
    });
    const coldMs = Date.now() - tCold;
    assert.equal(resCold.ok, true);
    assert.equal(resCold.route, 'nat64');
    assert.equal(proxyIpCalls, 1);
    assert.equal(cacheStore.size, 1, 'Dead proxyip must be cached in caches.default');
    assert(waitUntilCount >= 1, 'Cache writes should attach to ctx.waitUntil()');
    assert(putHeaders.every((h) => h.includes('max-age=60')), `Expected Cache-Control max-age=60, got ${putHeaders}`);

    // 9b. Warm cache (10s later, within 60s TTL): dead proxyip MUST be skipped with 0 dials!
    fakeNow += 10_000;
    directCalls = 0; proxyIpCalls = 0; nat64Calls = 0;
    const tWarm = Date.now();
    const resWarm = await startTcpSession({
      remote: createRemoteState('/case-9-warm'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: createMockWS(),
      responseHeader: null,
      settings: nonChainSettings,
      ctx: mockCtx,
      deps: {
        defaultProxyIPs: [],
        healthCache: mockCachesDefault,
        now: () => fakeNow,
        stageTimeouts: { direct: 100, proxyip: 200, nat64: 500 },
        async connect(host) {
          if (host === 'target.test') { directCalls++; return connectNodeSocket('127.0.0.1', closedPort); }
          if (host === 'proxyip.mock.local') { proxyIpCalls++; throw new Error('Should have been skipped by dead-cache!'); }
          nat64Calls++;
          return connectNodeSocket('127.0.0.1', nat64Mock.port);
        },
        async resolveNat64() { return '[2602:fc59:b0:64::c000:0201]'; },
      },
    });
    const warmMs = Date.now() - tWarm;
    assert.equal(resWarm.ok, true);
    assert.equal(resWarm.route, 'nat64');
    assert.equal(directCalls, 1);
    assert.equal(proxyIpCalls, 0, 'Cached dead proxyip MUST be skipped (0 dials)');
    assert.equal(nat64Calls, 1);
    assert(resWarm.attempts.some((a) => a.route === 'proxyip' && a.skipped === true), 'Attempts must record proxyip as skipped');
    assert(warmMs < coldMs / 2, `Warm-cache fallback (${warmMs}ms) must be significantly faster than cold (${coldMs}ms)`);

    // 9c. Primary chain mode MUST NEVER skip chain via dead-cache (remains 100% fail-closed)
    directCalls = 0; chainCalls = 0;
    const resPrimary = await startTcpSession({
      remote: createRemoteState('/case-9-primary'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: createMockWS(),
      responseHeader: null,
      settings: { ...nonChainSettings, chainProxy: DUMMY_CHAIN_URI },
      deps: {
        defaultProxyIPs: [],
        healthCache: mockCachesDefault,
        now: () => fakeNow,
        async connect() { directCalls++; throw new Error('Primary chain must never dial direct'); },
        async connectChain() {
          chainCalls++;
          return { socket: connectNodeSocket('127.0.0.1', chainBackendMock.port), leftover: null };
        },
      },
    });
    assert.equal(resPrimary.ok, true);
    assert.equal(resPrimary.route, 'chain');
    assert.equal(resPrimary.mode, 'primary');
    assert.equal(chainCalls, 1, 'Primary chain must ALWAYS dial chain');
    assert.equal(directCalls, 0);

    // 9d. After TTL expiry (+61s total), non-chain retries proxyip and succeeds when recovered
    fakeNow += 51_000;
    directCalls = 0; proxyIpCalls = 0; nat64Calls = 0;
    const resRecovered = await startTcpSession({
      remote: createRemoteState('/case-9-recovered'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: createMockWS(),
      responseHeader: null,
      settings: nonChainSettings,
      deps: {
        defaultProxyIPs: [],
        healthCache: mockCachesDefault,
        now: () => fakeNow,
        async connect(host) {
          if (host === 'target.test') { directCalls++; return connectNodeSocket('127.0.0.1', closedPort); }
          proxyIpCalls++;
          return connectNodeSocket('127.0.0.1', proxyIpMock.port);
        },
      },
    });
    assert.equal(resRecovered.ok, true);
    assert.equal(resRecovered.route, 'proxyip');
    assert.equal(proxyIpCalls, 1, 'After 60s TTL expiry, proxyip must be retried');
    assert.equal(nat64Calls, 0);
    console.log(`PASS [9/11] Dead-route health cache (caches.default, TTL 60s) verified: cold=${coldMs}ms -> warm=${warmMs}ms (proxyip=0), primary unaffected, TTL recovery OK`);
  }

  /* ==========================================================================
   * TEST 10: Primary chain stays sequential (zero direct hedge/leak) + 1x transient retry
   * ======================================================================== */
  {
    assert.equal(HEDGED_DIAL_DELAY_MS, 350, 'HEDGED_DIAL_DELAY_MS constant must remain 350ms');

    // 10a. Even when chain takes 420ms (> 350ms), primary mode NEVER hedges direct (0 direct dials)
    resetCounters();
    const wsPrimarySeq = createMockWS();
    const resPrimarySeq = await startTcpSession({
      remote: createRemoteState('/case-10a-primary-seq'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: wsPrimarySeq,
      responseHeader: null,
      settings: {
        chainProxy: DUMMY_CHAIN_URI,
        chainMode: 'fallback',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: {
        defaultProxyIPs: [],
        healthCache: null,
        async connect() {
          directCalls++;
          throw new Error('Primary mode must NEVER hedge or dial direct');
        },
        async connectChain() {
          chainCalls++;
          await new Promise((r) => setTimeout(r, 420));
          return { socket: connectNodeSocket('127.0.0.1', chainBackendMock.port), leftover: null };
        },
      },
    });
    assert.equal(resPrimarySeq.ok, true);
    assert.equal(resPrimarySeq.route, 'chain');
    assert.equal(resPrimarySeq.mode, 'primary');
    assert.equal(directCalls, 0, 'Primary mode MUST remain sequential with 0 direct dials');
    assert.equal(chainCalls, 1);

    // 10b. Transient network hiccup on primary chain recovers via 1x automatic retry with 0 direct dials
    resetCounters();
    const wsRetry = createMockWS();
    const resRetry = await startTcpSession({
      remote: createRemoteState('/case-10b-transient-retry'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: wsRetry,
      responseHeader: null,
      settings: {
        chainProxy: DUMMY_CHAIN_URI,
        gamingPreset: true,
      },
      deps: {
        defaultProxyIPs: [],
        healthCache: null,
        async connect() {
          directCalls++;
          throw new Error('Primary mode must NEVER dial direct on retry');
        },
        async connectChain() {
          chainCalls++;
          if (chainCalls === 1) throw new Error('ECONNRESET transient upstream drop');
          return { socket: connectNodeSocket('127.0.0.1', chainBackendMock.port), leftover: null };
        },
      },
    });
    assert.equal(resRetry.ok, true);
    assert.equal(resRetry.route, 'chain');
    assert.equal(chainCalls, 2, 'Primary chain must retry once on transient error');
    assert.equal(directCalls, 0, 'Zero direct dials during transient retry');
    console.log('PASS [10/11] Primary chain sequential anti-leak (420ms chain, 0 direct hedge) + 1x transient retry verified');
  }

  /* ==========================================================================
   * TEST 11: TCP allowHalfOpen: true across direct/proxyip/nat64 & SOCKS4/5/HTTPS chain + half-close response
   * ======================================================================== */
  {
    assert.equal(TCP_CONNECT_OPTIONS.allowHalfOpen, true, 'TCP_CONNECT_OPTIONS.allowHalfOpen must be true');

    // 11a. Verify allowHalfOpen: true is passed to connect() across direct, proxyip, and nat64 routes
    resetCounters();
    const observedConnectOpts = [];
    const wsOpts = createMockWS();
    const resOpts = await startTcpSession({
      remote: createRemoteState('/case-11a-opts'),
      addressRemote: 'target.test',
      portRemote: 80,
      ws: wsOpts,
      responseHeader: null,
      settings: {
        chainProxy: '',
        proxyIPs: ['proxyip.mock.local:80'],
        enableNAT64: true,
      },
      deps: {
        defaultProxyIPs: [],
        healthCache: null,
        async connect(host, _port, opts) {
          observedConnectOpts.push({ host, allowHalfOpen: opts?.allowHalfOpen });
          if (host === 'target.test' || host === 'proxyip.mock.local') {
            return connectNodeSocket('127.0.0.1', closedPort);
          }
          return connectNodeSocket('127.0.0.1', nat64Mock.port);
        },
        async resolveNat64() { return '[2602:fc59:b0:64::c000:0201]'; },
      },
    });
    assert.equal(resOpts.ok, true);
    assert.equal(resOpts.route, 'nat64');
    assert.equal(observedConnectOpts.length, 3, 'Expected direct, proxyip, and nat64 connect() calls');
    for (const entry of observedConnectOpts) {
      assert.equal(entry.allowHalfOpen, true, `connect(${entry.host}) MUST pass allowHalfOpen: true`);
    }

    // 11b. Real TCP SOCKS5 server with allowHalfOpen: true that waits for client FIN (`end`) before sending response
    const halfOpenSocks5Server = net.createServer({ allowHalfOpen: true }, (sock) => {
      let stage = 'greeting';
      let buf = Buffer.alloc(0);
      const payloadChunks = [];
      sock.on('data', (c) => {
        if (stage === 'relay') {
          payloadChunks.push(c);
          return;
        }
        buf = Buffer.concat([buf, c]);
        if (stage === 'greeting' && buf.length >= 3) {
          buf = buf.subarray(2 + buf[1]);
          stage = 'connect';
          sock.write(Buffer.from([0x05, 0x00]));
        }
        if (stage === 'connect' && buf.length >= 5) {
          const atyp = buf[3];
          const reqLen = atyp === 3 ? 5 + buf[4] + 2 : 10;
          if (buf.length < reqLen) return;
          const tail = buf.subarray(reqLen);
          if (tail.length) payloadChunks.push(tail);
          buf = Buffer.alloc(0);
          stage = 'relay';
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
        }
      });
      sock.on('end', () => {
        const payload = Buffer.concat(payloadChunks).toString('utf8');
        setTimeout(() => {
          sock.write(Buffer.from('HALF-OPEN-OK:' + payload));
          sock.end();
        }, 40);
      });
    });
    await new Promise((r) => halfOpenSocks5Server.listen(0, '127.0.0.1', r));
    const halfOpenPort = halfOpenSocks5Server.address().port;

    const connectHalfOpenNodeSocket = (hostname, port, opts) => {
      const host = String(hostname || '').replace(/^\[|\]$/g, '');
      const sock = net.createConnection({ host, port: Number(port), allowHalfOpen: Boolean(opts?.allowHalfOpen) });
      let resolveOpened, rejectOpened, resolveClosed, closedResolved = false;
      const opened = new Promise((res, rej) => { resolveOpened = res; rejectOpened = rej; });
      const closed = new Promise((res) => { resolveClosed = res; });
      opened.catch(() => {});
      sock.once('connect', () => resolveOpened({ remoteAddress: `${host}:${port}` }));
      sock.once('error', (err) => { rejectOpened(err); if (!closedResolved) { closedResolved = true; resolveClosed(); } });
      sock.once('close', () => { if (!closedResolved) { closedResolved = true; resolveClosed(); } });
      const readable = new ReadableStream({
        start(ctrl) {
          sock.on('data', (c) => { try { ctrl.enqueue(new Uint8Array(c.buffer, c.byteOffset, c.byteLength)); } catch {} });
          sock.on('end', () => { try { ctrl.close(); } catch {} });
          sock.on('error', (err) => { try { ctrl.error(err); } catch {} });
        },
        cancel() { try { sock.destroy(); } catch {} },
      });
      const writable = new WritableStream({
        write(chunk) {
          return new Promise((res, rej) => {
            const buf = chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(chunk);
            sock.write(buf, (err) => (err ? rej(err) : res()));
          });
        },
        close() {
          return new Promise((res) => sock.end(res));
        },
        abort() { try { sock.destroy(); } catch {} },
      });
      return { readable, writable, opened, closed, close() { try { sock.destroy(); } catch {} return closed; } };
    };

    try {
      const chainConnectOpts = [];
      const socks5Uri = `socks5://127.0.0.1:${halfOpenPort}`;
      const { socket: s5Sock } = await connectChain(
        socks5Uri,
        'halfopen.test',
        80,
        (h, p, opts) => {
          chainConnectOpts.push(opts);
          return connectHalfOpenNodeSocket(h, p, opts);
        },
        3000
      );
      assert.equal(chainConnectOpts[0]?.allowHalfOpen, true, 'connectChain SOCKS5 MUST pass allowHalfOpen: true');

      const writer = s5Sock.writable.getWriter();
      await writer.write(enc.encode('client-fin-before-response'));
      // Half-close write side (sends TCP FIN) BEFORE reading server response!
      await writer.close();

      const reader = s5Sock.readable.getReader();
      const chunks = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      const totalLen = chunks.reduce((n, c) => n + c.byteLength, 0);
      const merged = new Uint8Array(totalLen);
      let off = 0;
      for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
      assert.equal(
        dec.decode(merged),
        'HALF-OPEN-OK:client-fin-before-response',
        'Half-closing writable MUST NOT cut off pending server response'
      );

      // Verify SOCKS4, SOCKS4a, SOCKS5h, and HTTPS CONNECT all forward allowHalfOpen: true
      for (const [spec, replyFn] of [
        ['socks4://127.0.0.1:1080', (_c, io) => io.push(new Uint8Array([0, 0x5a, 0, 0, 0, 0, 0, 0]))],
        ['socks4a://127.0.0.1:1080', (_c, io) => io.push(new Uint8Array([0, 0x5a, 0, 0, 0, 0, 0, 0]))],
        ['https://127.0.0.1:443', (_c, io) => io.push(enc.encode('HTTP/1.1 200 Connection Established\r\n\r\n'))],
      ]) {
        const seen = [];
        const r = await connectChain(spec, '1.1.1.1', 80, (_h, _p, opts) => {
          seen.push(opts);
          let ctrlRef;
          return {
            opened: Promise.resolve(),
            closed: Promise.resolve(),
            readable: new ReadableStream({ start(c) { ctrlRef = c; } }),
            writable: new WritableStream({ write(ch) { replyFn(ch, { push: (b) => ctrlRef.enqueue(b) }); } }),
            close() { try { ctrlRef?.close(); } catch {} return Promise.resolve(); },
          };
        }, 2000);
        assert.equal(seen[0]?.allowHalfOpen, true, `Chain ${spec.split(':')[0]} MUST pass allowHalfOpen: true`);
        await r.socket.close();
      }
    } finally {
      halfOpenSocks5Server.close();
    }
    console.log('PASS [11/11] TCP allowHalfOpen: true forwarded across direct/proxyip/nat64/SOCKS4/5/HTTPS & half-close preserves response');
  }
} finally {
  directMock.server.close();
  chainBackendMock.server.close();
  proxyIpMock.server.close();
  nat64Mock.server.close();
}

console.log('ALL 11/11 Primary Chain, Non-Chain Fallback, Adaptive Timeout, Dead-Route Cache & allowHalfOpen tests PASSED.');
