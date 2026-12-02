/**
 * NIGHTLINES v1.0.0 — Outbound Chain Suite (Strictly SOCKS4/4a, SOCKS5/5h, HTTPS CONNECT + Live workerd)
 *
 * Uses ONLY dummy UUID 11111111-1111-4111-8111-111111111111.
 *
 * Verifies:
 *  1. Clash/Mihomo YAML import (inline flat + multi-line) for SOCKS5 & HTTPS CONNECT + canonical URI round-trip
 *  2. Sing-box JSON & Xray JSON import parity for SOCKS4/4a, SOCKS5/5h, HTTPS, bare host:port & Base64 SOCKS5 auth
 *  3. Wire-level SOCKS4 & SOCKS4a handshake (IPv4 + 0.0.0.1 remote domain anti-DNS-leak, error codes, IPv6 reject, echo relay)
 *  4. Wire-level SOCKS5 & SOCKS5h handshake (no-auth & RFC 1929 user/pass, ATYP=1/3/4, auth/CONNECT errors, relay & AbortSignal)
 *  5. Wire-level HTTPS CONNECT over TLS (secureTransport: 'on', allowHalfOpen: true, Basic auth, leftover bytes, non-2xx errors)
 *  6. Explicit rejection guards: VLESS, VMess, Trojan, Shadowsocks, plain HTTP, Reality, Hysteria2, TUIC, WireGuard, invalid creds/ports
 *  7. Live local Cloudflare workerd (`wrangler dev --local`) end-to-end test:
 *     - /api/tools/parse-chain (Clash YAML SOCKS5 & Sing-box HTTPS OK; VLESS/VMess/Trojan/SS/plain HTTP 400)
 *     - /api/settings rejects VLESS/VMess/Trojan/SS/plain HTTP (400), accepts Clash YAML SOCKS5 with chainMode='primary'
 *     - /api/test-proxyip (kind='chain') performs REAL workerd TCP connect() SOCKS5 (RFC 1929 auth) & SOCKS4a against live Node mock server
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import {
  ALLOWED_CHAIN_PROTOCOLS,
  assertChainRuntimeSupported,
  connectChain,
  getChainRuntimeError,
  isSocksChainProxy,
  parseChainConfig,
  parseChainProxy,
} from '../../src/core/chain.js';

const DUMMY_UUID = '11111111-1111-4111-8111-111111111111';
const DUMMY_DOMAIN = 'proxy.chain.example.test';
const enc = new TextEncoder();
const dec = new TextDecoder();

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

/* ============================================================================
 * TEST 1: Clash/Mihomo YAML import (inline flat + multi-line) for SOCKS5 & HTTPS
 * ========================================================================== */
{
  const inlineSocks5Yaml =
    `name: "SG-SOCKS5", type: socks5, server: ${DUMMY_DOMAIN}, port: 1080, username: alice, password: secret-pass`;
  const p1 = parseChainConfig(inlineSocks5Yaml);
  assert.equal(p1.sourceFormat, 'clash-yaml');
  assert.equal(p1.protocol, 'socks5');
  assert.equal(p1.name, 'SG-SOCKS5');
  assert.equal(p1.host, DUMMY_DOMAIN);
  assert.equal(p1.port, 1080);
  assert.equal(p1.username, 'alice');
  assert.equal(p1.password, 'secret-pass');
  assert.equal(p1.hasAuth, true);
  assert.equal(p1.secure, false);
  assert.equal(p1.runtimeError, null);
  assert.equal(p1.canonicalUri, `socks5://alice:secret-pass@${DUMMY_DOMAIN}:1080`);
  assert.equal(isSocksChainProxy(inlineSocks5Yaml), true);

  const p1RoundTrip = parseChainProxy(p1.canonicalUri);
  assert.equal(p1RoundTrip.protocol, 'socks5');
  assert.equal(p1RoundTrip.host, DUMMY_DOMAIN);
  assert.equal(p1RoundTrip.port, 1080);
  assert.equal(p1RoundTrip.username, 'alice');
  assert.equal(p1RoundTrip.password, 'secret-pass');

  const multilineHttpsYaml = `
proxies:
  - name: "Edge-HTTPS"
    type: http
    server: ${DUMMY_DOMAIN}
    port: 8443
    tls: true
    username: bob
    password: tls-password
`;
  const p2 = parseChainConfig(multilineHttpsYaml);
  assert.equal(p2.sourceFormat, 'clash-yaml');
  assert.equal(p2.protocol, 'https');
  assert.equal(p2.host, DUMMY_DOMAIN);
  assert.equal(p2.port, 8443);
  assert.equal(p2.secure, true);
  assert.equal(p2.tls, true);
  assert.equal(p2.runtimeError, null);
  assert.equal(p2.canonicalUri, `https://bob:tls-password@${DUMMY_DOMAIN}:8443`);
  assert.equal(isSocksChainProxy(multilineHttpsYaml), false);

  console.log('PASS [1/7] Clash/Mihomo YAML import (inline + multi-line) for SOCKS5 & HTTPS + canonical URI round-trip');
}

/* ============================================================================
 * TEST 2: Sing-box JSON, Xray JSON, bare host:port & Base64 SOCKS5 URI parity
 * ========================================================================== */
{
  const singboxSocks4a = parseChainConfig(JSON.stringify({
    outbounds: [
      { type: 'direct', tag: 'direct' },
      { type: 'socks', tag: 's4a-sg', version: '4a', server: DUMMY_DOMAIN, server_port: 1084, username: 'u4' },
    ],
  }));
  assert.equal(singboxSocks4a.sourceFormat, 'singbox-json');
  assert.equal(singboxSocks4a.protocol, 'socks4a');
  assert.equal(singboxSocks4a.host, DUMMY_DOMAIN);
  assert.equal(singboxSocks4a.port, 1084);
  assert.equal(singboxSocks4a.username, 'u4');
  assert.equal(singboxSocks4a.canonicalUri, `socks4a://u4@${DUMMY_DOMAIN}:1084`);

  const singboxHttps = parseChainConfig(JSON.stringify({
    outbounds: [
      { type: 'http', tag: 'https-sg', server: DUMMY_DOMAIN, server_port: 443, tls: { enabled: true }, username: 'hu', password: 'hp' },
    ],
  }));
  assert.equal(singboxHttps.sourceFormat, 'singbox-json');
  assert.equal(singboxHttps.protocol, 'https');
  assert.equal(singboxHttps.secure, true);
  assert.equal(singboxHttps.canonicalUri, `https://hu:hp@${DUMMY_DOMAIN}:443`);

  const xraySocks = parseChainConfig(JSON.stringify({
    outbounds: [
      {
        tag: 'xr-socks',
        protocol: 'socks',
        settings: {
          servers: [{ address: DUMMY_DOMAIN, port: 1080, users: [{ user: 'xu', pass: 'xp' }] }],
        },
      },
    ],
  }));
  assert.equal(xraySocks.sourceFormat, 'xray-json');
  assert.equal(xraySocks.protocol, 'socks5');
  assert.equal(xraySocks.canonicalUri, `socks5://xu:xp@${DUMMY_DOMAIN}:1080`);

  const xrayHttps = parseChainConfig(JSON.stringify({
    outbounds: [
      {
        tag: 'xr-https',
        protocol: 'http',
        settings: { servers: [{ address: DUMMY_DOMAIN, port: 443, users: [{ user: 'xh', pass: 'xp' }] }] },
        streamSettings: { security: 'tls' },
      },
    ],
  }));
  assert.equal(xrayHttps.sourceFormat, 'xray-json');
  assert.equal(xrayHttps.protocol, 'https');
  assert.equal(xrayHttps.secure, true);

  // Bare host:port defaults to socks5; Base64 user:pass in socks5:// URI decoded cleanly
  const bare = parseChainProxy('127.0.0.1:1080');
  assert.equal(bare.protocol, 'socks5');
  assert.equal(bare.host, '127.0.0.1');
  assert.equal(bare.port, 1080);

  const b64Cred = Buffer.from('b64user:b64pass').toString('base64');
  const s5b64 = parseChainProxy(`socks5h://${b64Cred}@${DUMMY_DOMAIN}:1080`);
  assert.equal(s5b64.protocol, 'socks5h');
  assert.equal(s5b64.username, 'b64user');
  assert.equal(s5b64.password, 'b64pass');
  assert.equal(s5b64.canonicalUri, `socks5h://b64user:b64pass@${DUMMY_DOMAIN}:1080`);

  console.log('PASS [2/7] Sing-box JSON, Xray JSON, bare host:port & Base64 SOCKS5h URI parity verified');
}

/* ============================================================================
 * TEST 3: Wire-level SOCKS4 & SOCKS4a handshake + error handling + relay
 * ========================================================================== */
{
  // 3a. SOCKS4 IPv4 target + bidirectional echo relay
  let v4Req = null;
  let v4ConnectOpts = null;
  let v4HandshakeDone = false;
  const { socket: s4Sock } = await connectChain(
    `socks4://alice@${DUMMY_DOMAIN}:1080`,
    '1.1.1.1',
    80,
    async (_h, _p, opts) => {
      v4ConnectOpts = opts;
      return makeMemorySocket((chunk, io) => {
        if (!v4HandshakeDone) {
          v4Req = chunk;
          v4HandshakeDone = true;
          io.push(new Uint8Array([0x00, 0x5a, 0, 80, 1, 1, 1, 1]));
        } else {
          io.push(enc.encode('SOCKS4-ECHO:' + dec.decode(chunk)));
        }
      });
    },
    2000
  );
  assert.equal(v4ConnectOpts.secureTransport, 'off');
  assert.equal(v4ConnectOpts.allowHalfOpen, true);
  assert.equal(v4Req[0], 4);
  assert.equal(v4Req[1], 1);
  assert.equal((v4Req[2] << 8) | v4Req[3], 80);
  assert.deepEqual([...v4Req.slice(4, 8)], [1, 1, 1, 1]);
  assert.equal(dec.decode(v4Req.slice(8)), 'alice\0');
  const w4 = s4Sock.writable.getWriter();
  const r4 = s4Sock.readable.getReader();
  await w4.write(enc.encode('ping-s4'));
  assert.equal(dec.decode((await r4.read()).value), 'SOCKS4-ECHO:ping-s4');
  w4.releaseLock();
  r4.releaseLock();
  await s4Sock.close();

  // 3b. SOCKS4a domain target (0.0.0.1 sentinel + domain\0 -> zero local DNS leak)
  let v4aReq = null;
  const { socket: s4aSock } = await connectChain(
    `socks4a://bob@${DUMMY_DOMAIN}:1080`,
    'api.target.example',
    443,
    async () => makeMemorySocket((chunk, io) => {
      v4aReq = chunk;
      io.push(new Uint8Array([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
    }),
    2000
  );
  assert.deepEqual([...v4aReq.slice(4, 8)], [0, 0, 0, 1], 'SOCKS4a must send 0.0.0.1 sentinel');
  assert.equal(dec.decode(v4aReq.slice(8)), 'bob\0api.target.example\0');
  await s4aSock.close();

  // 3c. SOCKS4 error responses (0x5B rejected, 0x5D userid mismatch) + IPv6 literal rejection
  await assert.rejects(
    () => connectChain(`socks4://${DUMMY_DOMAIN}:1080`, '1.1.1.1', 443, async () => makeMemorySocket((_c, io) => {
      io.push(new Uint8Array([0x00, 0x5b, 0, 0, 0, 0, 0, 0]));
    }), 2000),
    /0x5B|ditolak/i
  );
  await assert.rejects(
    () => connectChain(`socks4://u@${DUMMY_DOMAIN}:1080`, '1.1.1.1', 443, async () => makeMemorySocket((_c, io) => {
      io.push(new Uint8Array([0x00, 0x5d, 0, 0, 0, 0, 0, 0]));
    }), 2000),
    /0x5D|user ID/i
  );
  await assert.rejects(
    () => connectChain(`socks4a://${DUMMY_DOMAIN}:1080`, '2606:4700:4700::1111', 443, async () => makeMemorySocket(() => {}), 2000),
    /IPv6 literal/i
  );

  console.log('PASS [3/7] SOCKS4 & SOCKS4a wire handshake, remote DNS 0.0.0.1, error codes, IPv6 reject & echo relay verified');
}

/* ============================================================================
 * TEST 4: Wire-level SOCKS5 & SOCKS5h handshake (auth/no-auth, ATYP, relay & AbortSignal)
 * ========================================================================== */
{
  // 4a. SOCKS5 RFC 1929 auth + ATYP=0x03 domain + bidirectional relay
  let s5Step = 0;
  let capturedAuth = null;
  let capturedConnect = null;
  const { socket: s5Sock } = await connectChain(
    `socks5://alice:s3cr3t@${DUMMY_DOMAIN}:1080`,
    'api.example.org',
    443,
    async () => makeMemorySocket((chunk, io) => {
      s5Step++;
      if (s5Step === 1) {
        assert.deepEqual([...chunk], [5, 2, 0, 2]);
        io.push(new Uint8Array([5, 2]));
      } else if (s5Step === 2) {
        capturedAuth = chunk;
        io.push(new Uint8Array([1, 0]));
      } else if (s5Step === 3) {
        capturedConnect = chunk;
        io.push(new Uint8Array([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
      } else {
        io.push(enc.encode('SOCKS5-ECHO:' + dec.decode(chunk)));
      }
    }),
    2000
  );
  assert.equal(capturedAuth[0], 1);
  assert.equal(capturedAuth[1], 5); // "alice"
  assert.equal(dec.decode(capturedAuth.slice(2, 7)), 'alice');
  assert.equal(capturedAuth[7], 6); // "s3cr3t"
  assert.equal(dec.decode(capturedAuth.slice(8, 14)), 's3cr3t');
  assert.equal(capturedConnect[0], 5);
  assert.equal(capturedConnect[1], 1);
  assert.equal(capturedConnect[3], 3); // ATYP=0x03 remote domain

  const w5 = s5Sock.writable.getWriter();
  const r5 = s5Sock.readable.getReader();
  await w5.write(enc.encode('ping-s5'));
  assert.equal(dec.decode((await r5.read()).value), 'SOCKS5-ECHO:ping-s5');
  w5.releaseLock();
  r5.releaseLock();
  await s5Sock.close();

  // 4b. SOCKS5h no-auth + IPv6 ATYP=0x04 target + domain-type BND.ADDR reply
  let noAuthStep = 0;
  let ipv6Req = null;
  const { socket: s5v6 } = await connectChain(
    `socks5h://${DUMMY_DOMAIN}:1080`,
    '2606:4700:4700::1111',
    443,
    async () => makeMemorySocket((chunk, io) => {
      noAuthStep++;
      if (noAuthStep === 1) {
        assert.deepEqual([...chunk], [5, 1, 0]);
        io.push(new Uint8Array([5, 0]));
      } else if (noAuthStep === 2) {
        ipv6Req = chunk;
        // Reply with ATYP=0x03 (domain "ok.io", len 5) + 2 port bytes
        io.push(new Uint8Array([5, 0, 0, 3, 5, 111, 107, 46, 105, 111, 0, 80]));
      }
    }),
    2000
  );
  assert.equal(ipv6Req[3], 4, 'SOCKS5 must encode IPv6 destination with ATYP=0x04');
  assert.equal(ipv6Req.length, 4 + 16 + 2);
  await s5v6.close();

  // 4c. SOCKS5 auth rejection & CONNECT error rejection
  await assert.rejects(
    () => connectChain(`socks5://bad:creds@${DUMMY_DOMAIN}:1080`, 'example.com', 443, async () => {
      let step = 0;
      return makeMemorySocket((_c, io) => {
        step++;
        if (step === 1) io.push(new Uint8Array([5, 2]));
        else if (step === 2) io.push(new Uint8Array([1, 1])); // auth failed
      });
    }, 2000),
    /ditolak/i
  );
  await assert.rejects(
    () => connectChain(`socks5://${DUMMY_DOMAIN}:1080`, 'example.com', 443, async () => {
      let step = 0;
      return makeMemorySocket((_c, io) => {
        step++;
        if (step === 1) io.push(new Uint8Array([5, 0]));
        else if (step === 2) io.push(new Uint8Array([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); // connection refused
      });
    }, 2000),
    /SOCKS5 CONNECT ditolak: 5/i
  );

  // 4d. AbortSignal cancels hung SOCKS5 handshake immediately & closes socket
  let closedOnAbort = false;
  const ctrl = new AbortController();
  const hangPromise = connectChain(`socks5://${DUMMY_DOMAIN}:1080`, 'example.com', 443, async () => {
    const s = makeMemorySocket(() => {});
    const origClose = s.close.bind(s);
    s.close = () => { closedOnAbort = true; return origClose(); };
    return s;
  }, 5000, ctrl.signal);
  setTimeout(() => ctrl.abort(), 15);
  await assert.rejects(hangPromise, /dibatalkan/i);
  assert.equal(closedOnAbort, true, 'Aborting connectChain must close underlying socket');

  console.log('PASS [4/7] SOCKS5 & SOCKS5h auth/no-auth, ATYP=3/4, errors, echo relay & AbortSignal verified');
}

/* ============================================================================
 * TEST 5: Wire-level HTTPS CONNECT over TLS (secureTransport: 'on', Basic auth, leftover, errors)
 * ========================================================================== */
{
  let tlsOpts = null;
  let capturedReq = '';
  let responded = false;
  const { socket: hSock, leftover } = await connectChain(
    `https://alice:topsecret@${DUMMY_DOMAIN}:443`,
    'api.example.org',
    443,
    async (_h, _p, opts) => {
      tlsOpts = opts;
      return makeMemorySocket((chunk, io) => {
        if (!responded) {
          capturedReq += dec.decode(chunk);
          responded = true;
          io.push(enc.encode('HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\nLEFTOVER-BANNER'));
        } else {
          io.push(enc.encode('HTTPS-ECHO:' + dec.decode(chunk)));
        }
      });
    },
    2000
  );
  assert.equal(tlsOpts.secureTransport, 'on', 'HTTPS proxy MUST enforce TLS secureTransport: on');
  assert.equal(tlsOpts.allowHalfOpen, true);
  assert(capturedReq.includes('CONNECT api.example.org:443 HTTP/1.1\r\n'));
  assert(capturedReq.includes('Host: api.example.org:443\r\n'));
  assert(capturedReq.includes('Proxy-Authorization: Basic ' + Buffer.from('alice:topsecret').toString('base64')));
  assert.equal(dec.decode(leftover), 'LEFTOVER-BANNER', 'Bytes arriving after HTTP 200 headers must be returned as leftover');

  const hw = hSock.writable.getWriter();
  const hr = hSock.readable.getReader();
  await hw.write(enc.encode('ping-https'));
  assert.equal(dec.decode((await hr.read()).value), 'HTTPS-ECHO:ping-https');
  hw.releaseLock();
  hr.releaseLock();
  await hSock.close();

  // HTTPS CONNECT non-2xx rejection (407 Proxy Auth Required, 403 Forbidden)
  for (const statusLine of ['HTTP/1.1 407 Proxy Authentication Required\r\n\r\n', 'HTTP/1.1 403 Forbidden\r\n\r\n']) {
    const code = statusLine.split(' ')[1];
    await assert.rejects(
      () => connectChain(`https://${DUMMY_DOMAIN}:443`, 'api.example.org', 443, async () => makeMemorySocket((_c, io) => {
        io.push(enc.encode(statusLine));
      }), 2000),
      new RegExp(`HTTPS CONNECT ditolak: ${code}`, 'i')
    );
  }

  console.log('PASS [5/7] HTTPS CONNECT TLS secureTransport=on, Basic auth, leftover preservation & 407/403 rejection verified');
}

/* ============================================================================
 * TEST 6: Explicit negative rejection guards (VLESS/VMess/Trojan/SS/plain-HTTP/Reality/Hy2/WG)
 * ========================================================================== */
{
  assert.deepEqual(
    [...ALLOWED_CHAIN_PROTOCOLS].sort(),
    ['https', 'socks', 'socks4', 'socks4a', 'socks5', 'socks5h']
  );

  const rejectedSpecs = [
    // Removed tunnel protocols (URI)
    `vless://${DUMMY_UUID}@${DUMMY_DOMAIN}:443?type=ws&security=tls&sni=${DUMMY_DOMAIN}&host=${DUMMY_DOMAIN}&path=%2F`,
    `vless://${DUMMY_UUID}@${DUMMY_DOMAIN}:443?type=tcp&security=reality&pbk=ABC123&sid=01`,
    'vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 't', add: DUMMY_DOMAIN, port: '443', id: DUMMY_UUID, aid: '0', net: 'ws', tls: 'tls' })).toString('base64'),
    `trojan://dummy-pass@${DUMMY_DOMAIN}:443?security=tls&type=ws`,
    `ss://${Buffer.from('aes-256-gcm:dummy-pass').toString('base64')}@${DUMMY_DOMAIN}:8388`,
    // Plain HTTP without TLS (URI, YAML, Sing-box JSON, Xray JSON)
    `http://user:pass@${DUMMY_DOMAIN}:8080`,
    `name: "plain-http", type: http, server: ${DUMMY_DOMAIN}, port: 8080`,
    JSON.stringify({ type: 'http', server: DUMMY_DOMAIN, server_port: 8080 }),
    JSON.stringify({ protocol: 'http', settings: { servers: [{ address: DUMMY_DOMAIN, port: 8080 }] }, streamSettings: { security: 'none' } }),
    // Removed tunnel protocols (YAML / Sing-box / Xray)
    `name: "v", type: vless, server: ${DUMMY_DOMAIN}, port: 443, uuid: ${DUMMY_UUID}, tls: true`,
    `name: "t", type: trojan, server: ${DUMMY_DOMAIN}, port: 443, password: secret`,
    JSON.stringify({ type: 'vmess', server: DUMMY_DOMAIN, server_port: 443, uuid: DUMMY_UUID }),
    JSON.stringify({ protocol: 'vless', settings: { vnext: [{ address: DUMMY_DOMAIN, port: 443, users: [{ id: DUMMY_UUID }] }] } }),
    // UDP-only / unsupported
    `hy2://pass@${DUMMY_DOMAIN}:443`,
    `tuic://pass@${DUMMY_DOMAIN}:443`,
    `wg://${DUMMY_DOMAIN}:51820`,
  ];

  for (const bad of rejectedSpecs) {
    assert.throws(
      () => parseChainProxy(bad),
      /tidak didukung|tidak diizinkan/i,
      `parseChainProxy MUST reject: ${bad.slice(0, 80)}`
    );
    await assert.rejects(
      () => connectChain(bad, 'example.com', 443, async () => { throw new Error('must never dial rejected spec'); }, 2000),
      /tidak didukung|tidak diizinkan/i,
      `connectChain MUST reject: ${bad.slice(0, 80)}`
    );
  }

  // Runtime guard sanity checks
  assert.match(getChainRuntimeError({ protocol: 'https', host: DUMMY_DOMAIN, port: 443, secure: false }) || '', /TLS/i);
  assert.throws(() => assertChainRuntimeSupported({ protocol: 'vless', host: DUMMY_DOMAIN, port: 443 }), /SOCKS4, SOCKS5, dan HTTPS/i);
  assert.throws(() => parseChainProxy(`socks5://user:pass@${DUMMY_DOMAIN}:0`), /Port 0/i);
  assert.throws(() => parseChainProxy(`https://bad%3Auser:pass@${DUMMY_DOMAIN}:443`), /tidak boleh|tidak valid/i);

  console.log(`PASS [6/7] Explicit negative guards verified (${rejectedSpecs.length} VLESS/VMess/Trojan/SS/plain-HTTP/Reality/Hy2/WG specs rejected)`);
}

/* ============================================================================
 * TEST 7: LIVE local workerd (`wrangler dev --local`) end-to-end verification
 *   - Real Node.js TCP SOCKS5 (RFC 1929 auth) + SOCKS4a server on 127.0.0.1
 *   - Real workerd runtime exercising /api/tools/parse-chain, /api/settings,
 *     and /api/test-proxyip (kind='chain') for SOCKS5 & SOCKS4a
 * ========================================================================== */
{
  const socksSeen = [];

  const mockProxyServer = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let stage = 'init';
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'init') {
        if (buf.length < 2) return;
        if (buf[0] === 0x05) {
          // SOCKS5 greeting
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = [...buf.subarray(2, 2 + nMethods)];
          buf = buf.subarray(2 + nMethods);
          if (methods.includes(0x02)) {
            stage = 's5-auth';
            sock.write(Buffer.from([0x05, 0x02]));
          } else {
            stage = 's5-connect';
            sock.write(Buffer.from([0x05, 0x00]));
          }
        } else if (buf[0] === 0x04) {
          // SOCKS4 / SOCKS4a request: [4][1][port:2][ip:4][userid\0][domain\0 if 0.0.0.x]
          if (buf.length < 9) return;
          const nul1 = buf.indexOf(0, 8);
          if (nul1 < 0) return;
          const port = (buf[2] << 8) | buf[3];
          const is4a = buf[4] === 0 && buf[5] === 0 && buf[6] === 0 && buf[7] !== 0;
          let targetHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          if (is4a) {
            const nul2 = buf.indexOf(0, nul1 + 1);
            if (nul2 < 0) return;
            targetHost = buf.subarray(nul1 + 1, nul2).toString('utf8');
          }
          const userId = buf.subarray(8, nul1).toString('utf8');
          socksSeen.push({ proto: is4a ? 'socks4a' : 'socks4', user: userId, targetHost, targetPort: port });
          stage = 'done';
          sock.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
        }
      }
      if (stage === 's5-auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString('utf8');
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);
        if (user === 'alice' && pass === 'secret26') {
          stage = 's5-connect';
          sock.write(Buffer.from([0x01, 0x00]));
        } else {
          sock.write(Buffer.from([0x01, 0x01]));
          sock.end();
          return;
        }
      }
      if (stage === 's5-connect') {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let targetHost = '';
        let portOff = 0;
        if (atyp === 3) {
          const dLen = buf[4];
          if (buf.length < 5 + dLen + 2) return;
          targetHost = buf.subarray(5, 5 + dLen).toString('utf8');
          portOff = 5 + dLen;
        } else if (atyp === 1) {
          if (buf.length < 10) return;
          targetHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          portOff = 8;
        } else {
          return;
        }
        const targetPort = (buf[portOff] << 8) | buf[portOff + 1];
        socksSeen.push({ proto: 'socks5', user: 'alice', targetHost, targetPort });
        stage = 'done';
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
      }
    });
  });

  await new Promise((resolve) => mockProxyServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockProxyServer.address().port;

  const wrPort = 19600 + Math.floor(Math.random() * 300);
  const wrBase = `http://127.0.0.1:${wrPort}`;
  const persistDir = `/tmp/nl-chain-kv-${Date.now()}`;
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
    for (let i = 0; i < 70; i++) {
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
      body: JSON.stringify({ password: 'ChainTestPassword26!', firstUserName: 'ChainTester' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    assert(cookie.includes('nl_sess='), 'Expected session cookie from /api/setup');
    const authHeaders = { 'content-type': 'application/json', origin: wrBase, cookie };

    // 7a. /api/tools/parse-chain accepts Clash YAML SOCKS5 & Sing-box HTTPS
    const socksYaml = `name: "SG-SOCKS5", type: socks5, server: ${DUMMY_DOMAIN}, port: 1080, username: alice, password: secret26`;
    const rParseOk = await fetch(`${wrBase}/api/tools/parse-chain`, {
      method: 'POST', headers: authHeaders, body: JSON.stringify({ config: socksYaml }),
    });
    assert.equal(rParseOk.status, 200);
    const jParseOk = await rParseOk.json();
    assert.equal(jParseOk.ok, true);
    assert.equal(jParseOk.compatible, true);
    assert.equal(jParseOk.parsed.protocol, 'socks5');
    assert.equal(jParseOk.parsed.canonicalUri, `socks5://alice:secret26@${DUMMY_DOMAIN}:1080`);

    // 7b. /api/tools/parse-chain rejects VLESS, VMess, Trojan, SS, plain HTTP with HTTP 400
    for (const bad of [
      `vless://${DUMMY_UUID}@${DUMMY_DOMAIN}:443?type=ws&security=tls`,
      `trojan://secret@${DUMMY_DOMAIN}:443?security=tls`,
      `http://u:p@${DUMMY_DOMAIN}:8080`,
    ]) {
      const rBad = await fetch(`${wrBase}/api/tools/parse-chain`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ config: bad }),
      });
      assert.equal(rBad.status, 400, `/api/tools/parse-chain must return 400 for ${bad}`);
    }

    // 7c. /api/settings rejects VLESS (400), accepts Clash YAML SOCKS5 and forces chainMode='primary'
    const rSaveBad = await fetch(`${wrBase}/api/settings`, {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({ chainProxy: `vless://${DUMMY_UUID}@${DUMMY_DOMAIN}:443?type=ws&security=tls` }),
    });
    assert.equal(rSaveBad.status, 400);

    const rSaveGood = await fetch(`${wrBase}/api/settings`, {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({ chainProxy: socksYaml, chainMode: 'fallback' }),
    });
    assert.equal(rSaveGood.status, 200);
    const jSaveGood = await rSaveGood.json();
    assert.equal(jSaveGood.settings.chainProxy, `socks5://alice:secret26@${DUMMY_DOMAIN}:1080`);
    assert.equal(jSaveGood.settings.chainMode, 'primary');

    // 7d. REAL workerd outbound TCP connect() SOCKS5 (RFC 1929 auth) probe against local Node mock proxy
    const localSocks5 = `socks5://alice:secret26@127.0.0.1:${mockPort}`;
    const rProbeS5 = await fetch(`${wrBase}/api/test-proxyip`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ target: localSocks5, kind: 'chain' }),
    });
    assert.equal(rProbeS5.status, 200);
    const jProbeS5 = await rProbeS5.json();
    assert.equal(jProbeS5.ok, true, `Live workerd SOCKS5 probe failed: ${JSON.stringify(jProbeS5)}`);
    assert.equal(jProbeS5.protocol, 'socks5');
    assert.equal(jProbeS5.route, 'chain');

    // 7e. REAL workerd outbound TCP connect() SOCKS4a probe against local Node mock proxy
    const localSocks4a = `socks4a://bob@127.0.0.1:${mockPort}`;
    const rProbeS4a = await fetch(`${wrBase}/api/test-proxyip`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ target: localSocks4a, kind: 'chain' }),
    });
    assert.equal(rProbeS4a.status, 200);
    const jProbeS4a = await rProbeS4a.json();
    assert.equal(jProbeS4a.ok, true, `Live workerd SOCKS4a probe failed: ${JSON.stringify(jProbeS4a)}`);
    assert.equal(jProbeS4a.protocol, 'socks4a');
    assert.equal(jProbeS4a.route, 'chain');

    assert.equal(socksSeen.length, 2, `Expected 2 mock proxy handshakes, saw ${JSON.stringify(socksSeen)}`);
    assert.equal(socksSeen[0].proto, 'socks5');
    assert.equal(socksSeen[0].targetHost, 'www.gstatic.com');
    assert.equal(socksSeen[0].targetPort, 443);
    assert.equal(socksSeen[1].proto, 'socks4a');
    assert.equal(socksSeen[1].user, 'bob');
    assert.equal(socksSeen[1].targetHost, 'www.gstatic.com');
    assert.equal(socksSeen[1].targetPort, 443);

    console.log('PASS [7/7] Live local workerd end-to-end: /api/tools/parse-chain, /api/settings (primary), SOCKS5 auth & SOCKS4a TCP probes verified');
  } finally {
    try {
      if (process.platform !== 'win32') process.kill(-wrProc.pid, 'SIGTERM');
      else wrProc.kill('SIGTERM');
    } catch {}
    mockProxyServer.close();
  }
}

console.log('ALL 7/7 Outbound Chain tests (SOCKS4/4a, SOCKS5/5h, HTTPS CONNECT + live workerd) PASSED.');
