import assert from 'node:assert/strict';
import {
  ALLOWED_CHAIN_PROTOCOLS,
  assertChainRuntimeSupported,
  connectChain,
  isSocksChainProxy,
  parseChainProxy,
} from '../../src/core/chain.js';
import {
  buildOutboundRoutePlan,
  normalizeChainMode,
  resolveStageTimeout,
  startTcpSession,
} from '../../src/core/protocols.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/core/storage.js';
import { buildClashYaml, buildSingboxConfig, buildXrayConfigs } from '../../src/core/sub.js';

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

// =========================================================================
// [1/5] Strict Protocol Enforcement: ONLY SOCKS4 / SOCKS5 / HTTPS
// =========================================================================
assert(ALLOWED_CHAIN_PROTOCOLS.has('socks4'));
assert(ALLOWED_CHAIN_PROTOCOLS.has('socks4a'));
assert(ALLOWED_CHAIN_PROTOCOLS.has('socks5'));
assert(ALLOWED_CHAIN_PROTOCOLS.has('socks5h'));
assert(ALLOWED_CHAIN_PROTOCOLS.has('https'));
assert(!ALLOWED_CHAIN_PROTOCOLS.has('vless'));
assert(!ALLOWED_CHAIN_PROTOCOLS.has('vmess'));
assert(!ALLOWED_CHAIN_PROTOCOLS.has('trojan'));
assert(!ALLOWED_CHAIN_PROTOCOLS.has('ss'));
assert(!ALLOWED_CHAIN_PROTOCOLS.has('http'));

const validCases = [
  ['socks4://127.0.0.1:1080', 'socks4', '127.0.0.1', 1080, false],
  ['socks4://alice@127.0.0.1:1080', 'socks4', '127.0.0.1', 1080, false],
  ['socks4a://proxy.test:1080', 'socks4a', 'proxy.test', 1080, false],
  ['socks5://127.0.0.1:1080', 'socks5', '127.0.0.1', 1080, false],
  ['socks5://u:p@proxy.test:1080', 'socks5', 'proxy.test', 1080, false],
  ['socks5h://u:p@proxy.test:1080', 'socks5h', 'proxy.test', 1080, false],
  ['https://u:p@proxy.test:443', 'https', 'proxy.test', 443, true],
  ['127.0.0.1:1080', 'socks5', '127.0.0.1', 1080, false],
];
for (const [uri, proto, host, port, secure] of validCases) {
  const p = parseChainProxy(uri);
  assertChainRuntimeSupported(p);
  assert.equal(p.protocol, proto, `protocol for ${uri}`);
  assert.equal(p.host, host);
  assert.equal(p.port, port);
  assert.equal(p.secure, secure);
}

// Structured YAML/JSON for SOCKS4 / SOCKS5 / HTTPS
const clashSocks5 = parseChainProxy('name: "SG", type: socks5, server: sg.test, port: 1080, username: u, password: p');
assert.equal(clashSocks5.protocol, 'socks5');
assert.equal(clashSocks5.canonicalUri, 'socks5://u:p@sg.test:1080');

const sbSocks4a = parseChainProxy(JSON.stringify({ type: 'socks', version: '4a', server: 's4.test', server_port: 1080 }));
assert.equal(sbSocks4a.protocol, 'socks4a');

const sbHttps = parseChainProxy(JSON.stringify({ type: 'http', server: 'h.test', server_port: 443, tls: { enabled: true }, username: 'a', password: 'b' }));
assert.equal(sbHttps.protocol, 'https');
assert.equal(sbHttps.secure, true);

// Strictly REJECT VLESS, VMess, Trojan, SS, plain HTTP, Hysteria2, WG
const rejectedCases = [
  'vless://11111111-1111-4111-8111-111111111111@example.com:443?type=ws&security=tls',
  'vmess://eyJ2IjoiMiIsInBzIjoidGVzdCIsImFkZCI6ImV4YW1wbGUuY29tIiwicG9ydCI6IjQ0MyIsImlkIjoiMTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTExIn0=',
  'trojan://secret@example.com:443?security=tls',
  'ss://YWVzLTI1Ni1nY206cGFzcw==@example.com:8388',
  'http://user:pass@proxy.test:8080',
  'hy2://pass@example.com:443',
  'wg://example.com:51820',
  'name: "v", type: vless, server: example.com, port: 443, uuid: 11111111-1111-4111-8111-111111111111',
  'name: "h", type: http, server: example.com, port: 8080',
  JSON.stringify({ protocol: 'vless', settings: { vnext: [{ address: 'example.com', port: 443 }] } }),
];
for (const bad of rejectedCases) {
  assert.throws(() => parseChainProxy(bad), /tidak didukung|tidak diizinkan/i, `Must reject: ${bad}`);
}
console.log('PASS [1/5] Strict protocol scope: ONLY SOCKS4/SOCKS4a/SOCKS5/SOCKS5h/HTTPS accepted; VLESS/VMess/Trojan/SS/plain-HTTP rejected');

// =========================================================================
// [2/5] Wire-level Handshake Tests: SOCKS4, SOCKS4a (Anti-DNS-Leak), SOCKS5, HTTPS
// =========================================================================
{
  // SOCKS4a domain handshake (must send 0.0.0.1 + domain to avoid local DNS leak)
  let capturedReq = null;
  const mockConnect = async () => makeMemorySocket((chunk, io) => {
    capturedReq = chunk;
    io.push(new Uint8Array([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
  });
  const res = await connectChain('socks4://alice@proxy.test:1080', 'api.example.com', 443, mockConnect, 2000);
  assert(capturedReq, 'SOCKS4a request must be sent');
  assert.equal(capturedReq[0], 4);
  assert.equal(capturedReq[1], 1);
  assert.equal((capturedReq[2] << 8) | capturedReq[3], 443);
  assert.deepEqual([...capturedReq.slice(4, 8)], [0, 0, 0, 1], 'SOCKS4a must use 0.0.0.1 sentinel IP for remote DNS');
  const tail = dec.decode(capturedReq.slice(8));
  assert.equal(tail, 'alice\0api.example.com\0');
  await res.socket.close();

  // SOCKS4 rejects IPv6 literal clearly
  await assert.rejects(
    () => connectChain('socks4://proxy.test:1080', '2001:db8::1', 443, mockConnect, 2000),
    /IPv6 literal/i
  );

  // SOCKS5 auth + ATYP=0x03 remote domain
  let step = 0;
  let s5Req = null;
  const mockS5Connect = async () => makeMemorySocket((chunk, io) => {
    step++;
    if (step === 1) {
      assert.deepEqual([...chunk], [5, 2, 0, 2]);
      io.push(new Uint8Array([5, 2]));
    } else if (step === 2) {
      io.push(new Uint8Array([1, 0]));
    } else if (step === 3) {
      s5Req = chunk;
      io.push(new Uint8Array([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
    }
  });
  const s5Res = await connectChain('socks5://u:p@proxy.test:1080', 'target.example.com', 443, mockS5Connect, 2000);
  assert.equal(s5Req[3], 3, 'SOCKS5 must send ATYP=0x03 for remote DNS');
  await s5Res.socket.close();

  // HTTPS CONNECT verifies secureTransport === 'on' and Proxy-Authorization header
  let usedTlsOpts = null;
  let httpReqText = '';
  const mockHttpsConnect = async (_host, _port, opts) => {
    usedTlsOpts = opts;
    return makeMemorySocket((chunk, io) => {
      httpReqText += dec.decode(chunk);
      io.push(enc.encode('HTTP/1.1 200 Connection Established\r\n\r\n'));
    });
  };
  const hRes = await connectChain('https://u:p@proxy.test:443', 'target.example.com', 443, mockHttpsConnect, 2000);
  assert.equal(usedTlsOpts.secureTransport, 'on', 'HTTPS proxy MUST use TLS secureTransport: on');
  assert.equal(usedTlsOpts.allowHalfOpen, true);
  assert(httpReqText.includes('CONNECT target.example.com:443 HTTP/1.1'));
  assert(httpReqText.includes('Proxy-Authorization: Basic '));
  await hRes.socket.close();
}
console.log('PASS [2/5] Wire-level handshakes verified: SOCKS4a remote DNS, SOCKS5 auth + remote DNS, HTTPS TLS CONNECT');

// =========================================================================
// [3/5] Chain is ALWAYS Primary (Never in Fallback) & Fail-Closed Anti-Leak
// =========================================================================
assert.equal(DEFAULT_SETTINGS.chainMode, 'primary');
assert.equal(sanitizeSettings({}).chainMode, 'primary');
assert.equal(sanitizeSettings({ chainMode: 'fallback', chainAsFallback: true }).chainMode, 'primary');
assert.equal(normalizeChainMode({ chainProxy: 'socks5://127.0.0.1:1080', chainMode: 'fallback' }), 'primary');

const planWithChain = buildOutboundRoutePlan({
  settings: { chainProxy: 'socks5://127.0.0.1:1080', chainMode: 'fallback', enableNAT64: true },
});
assert.equal(planWithChain.mode, 'primary');
assert.equal(planWithChain.chainPrimary, true);
assert.equal(planWithChain.antiLeak, true);
assert.deepEqual(planWithChain.steps, [{ type: 'chain' }], 'Chain MUST be the sole primary step, never after direct');

const planWithoutChain = buildOutboundRoutePlan({
  settings: { chainProxy: '', enableNAT64: true },
});
assert.equal(planWithoutChain.mode, 'direct');
assert.equal(planWithoutChain.steps[0].type, 'direct');
assert(planWithoutChain.steps.some((s) => s.type === 'proxyip'));
assert(planWithoutChain.steps.some((s) => s.type === 'nat64'));

console.log('PASS [3/5] Chain is ALWAYS primary & fail-closed anti-leak (never in fallback queue)');

// =========================================================================
// [4/5] Resilience (1x Transient Retry) + Zero Direct/ProxyIP/NAT64 Leakage
// =========================================================================
{
  let directCalls = 0;
  let chainCalls = 0;
  const ws = makeFakeWS();
  const remote = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };

  const res = await startTcpSession({
    remote,
    addressRemote: 'target.test',
    portRemote: 443,
    ws,
    responseHeader: new Uint8Array([0, 0]),
    settings: { chainProxy: 'socks5://127.0.0.1:1080', gamingPreset: true },
    deps: {
      connect: async () => { directCalls++; throw new Error('direct must never be called'); },
      connectChain: async () => {
        chainCalls++;
        if (chainCalls === 1) throw new Error('ECONNRESET transient hiccup');
        const sock = makeMemorySocket((_chunk, io) => {
          io.push(enc.encode('PONG'));
          io.close();
        });
        return { socket: sock, leftover: null };
      },
    },
  });
  assert.equal(res.ok, true, 'Primary chain must recover via 1x transient retry');
  assert.equal(res.route, 'chain');
  assert.equal(res.mode, 'primary');
  assert.equal(chainCalls, 2, 'Should retry once on transient chain error');
  assert.equal(directCalls, 0, 'ZERO direct/ProxyIP/NAT64 dials allowed when chain is primary');
}

{
  // Permanent failure -> fail-closed with ZERO direct/ProxyIP/NAT64 calls
  let directCalls = 0;
  let chainCalls = 0;
  const ws = makeFakeWS();
  const remote = { dead: false, confirmed: false, canFallback: true, replayChunks: [enc.encode('PING')], replayBytes: 4 };

  await assert.rejects(
    () => startTcpSession({
      remote,
      addressRemote: 'target.test',
      portRemote: 443,
      ws,
      responseHeader: new Uint8Array([0, 0]),
      settings: { chainProxy: 'socks5://127.0.0.1:1080' },
      deps: {
        connect: async () => { directCalls++; throw new Error('direct leak'); },
        connectChain: async () => {
          chainCalls++;
          throw new Error('Nama pengguna atau kata sandi SOCKS5 ditolak');
        },
      },
    }),
    /anti-bocor|fail-closed/i
  );
  assert.equal(chainCalls, 1, 'Auth rejection should fail fast without useless retry');
  assert.equal(directCalls, 0, 'ZERO direct/ProxyIP/NAT64 leak on permanent chain failure');
}
console.log('PASS [4/5] Primary chain transient retry (1x) + strict zero-leak fail-closed verified');

// =========================================================================
// [5/5] SOCKS + Gaming MLBB Option Compatibility
// =========================================================================
{
  const socksGamingSettings = sanitizeSettings({
    chainProxy: 'socks5://user:pass@sg-socks.example.com:1080',
    gamingPreset: true,
    gamingBypassMlbb: true,
    gamingUdpOverTcp: true,
    earlyData: 2560,
  });
  assert.equal(isSocksChainProxy(socksGamingSettings.chainProxy), true);
  assert.equal(socksGamingSettings.chainMode, 'primary');
  assert.equal(socksGamingSettings.gamingPreset, true);
  assert.equal(socksGamingSettings.gamingBypassMlbb, true);

  const gTimeout = resolveStageTimeout('chain', { settings: socksGamingSettings, mode: 'primary' });
  const sTimeout = resolveStageTimeout('chain', { settings: { ...socksGamingSettings, gamingPreset: false }, mode: 'primary' });
  assert.equal(gTimeout.connectMs, 2500, 'Gaming primary chain timeout must be 2500ms');
  assert.equal(sTimeout.connectMs, 5500, 'Standard primary chain timeout must be 5500ms');

  const user = {
    id: 'u1',
    name: 'Gamer',
    uuid: '11111111-1111-4111-8111-111111111111',
    subToken: 'tok123',
    enabled: true,
    quotaGB: 0,
    usedBytes: 0,
    expiresAt: 0,
  };
  const userView = { ...user, active: true, status: 'active' };

  const xrayArr = buildXrayConfigs(userView, socksGamingSettings, 'worker.example.com');
  const xrayCfg = xrayArr[0];
  assert(JSON.stringify(xrayCfg.routing.rules).includes('mobilelegends.com'), 'Xray must include MLBB domain bypass with SOCKS chain');
  assert(JSON.stringify(xrayCfg.routing.rules).includes('5000-5221'), 'Xray must include MLBB port bypass with SOCKS chain');

  const sbCfg = buildSingboxConfig(userView, socksGamingSettings, 'worker.example.com');
  assert(JSON.stringify(sbCfg.route.rules).includes('.mobilelegends.com'), 'Sing-box must include MLBB domain bypass with SOCKS chain');
  assert(JSON.stringify(sbCfg.route.rules).includes('5000:5221'), 'Sing-box must include MLBB port range bypass with SOCKS chain');

  const clashYaml = buildClashYaml(userView, socksGamingSettings, 'worker.example.com');
  assert(clashYaml.includes('DOMAIN-SUFFIX,mobilelegends.com,DIRECT'), 'Clash must include MLBB domain bypass with SOCKS chain');
  assert(clashYaml.includes('fake-ip-filter:'), 'Clash must include MLBB fake-ip-filter with SOCKS chain');
  assert(clashYaml.includes('AND,((NETWORK,UDP),(DST-PORT,5000-5221)),DIRECT'), 'Clash must include MLBB UDP port bypass with SOCKS chain');
}
console.log('PASS [5/5] SOCKS + Gaming MLBB compatibility verified across Worker timeouts & Xray/Sing-box/Clash subscriptions');

// =========================================================================
// [6/6] Outbound Deploy Mode (Standalone vs +VPS Cloady)
// =========================================================================
{
  assert.equal(DEFAULT_SETTINGS.outboundDeployMode, 'standalone', 'Default outboundDeployMode must be standalone');

  const vpsState = sanitizeSettings({
    outboundDeployMode: 'vps',
    chainProxy: 'socks5h://nl_user:nl_pass@demo.cloady.io:1080',
  });
  assert.equal(vpsState.outboundDeployMode, 'vps');
  assert.equal(vpsState.chainProxy, 'socks5h://nl_user:nl_pass@demo.cloady.io:1080');
  assert.equal(vpsState.chainMode, 'primary');
  const vpsPlan = buildOutboundRoutePlan({ settings: vpsState });
  assert.equal(vpsPlan.mode, 'primary');
  assert.equal(vpsPlan.antiLeak, true);
  assert.deepEqual(vpsPlan.steps.map((s) => s.type), ['chain']);

  const standaloneReset = sanitizeSettings({ outboundDeployMode: 'standalone' }, vpsState);
  assert.equal(standaloneReset.outboundDeployMode, 'standalone');
  assert.equal(standaloneReset.chainProxy, '');
  const standalonePlan = buildOutboundRoutePlan({ settings: standaloneReset });
  assert.equal(standalonePlan.mode, 'direct');
  assert.equal(standalonePlan.hasChain, false);
  assert(!standalonePlan.steps.some((s) => s.type === 'chain'), 'Standalone must never route via chain');

  const inferredVps = sanitizeSettings({ chainProxy: 'socks5h://nl_user:nl_pass@demo.cloady.io:1080' });
  assert.equal(inferredVps.outboundDeployMode, 'vps');
}
console.log('PASS [6/6] Outbound deploy mode (Standalone vs +VPS Cloady) state & fail-closed routing verified');
console.log('\nALL 6/6 PRIMARY CHAIN + SOCKS/HTTPS + MLBB GAMING + DEPLOY MODE TESTS PASSED!');
