import assert from 'node:assert/strict';
import {
  createShadowsocksAeadCodec,
  evpBytesToKeyMd5,
  parseShadowsocksRoute,
  parseSocksAddressHeader,
} from '../../src/core/shadowsocks.js';
import {
  isPrivateOrLoopbackHost,
  parseSocks5ConnectRequest,
  parseSocksWsRoute,
  parseWstRoute,
} from '../../src/core/wstunnel.js';
import {
  createGrpcFrameDecoder,
  encodeGrpcFrame,
  handleTunnelGrpc,
  normalizeGrpcServiceName,
  parseGrpcRoute,
} from '../../src/core/grpc.js';
import { parseTunnelHeader } from '../../src/core/protocols.js';
import {
  clearDoHCache,
  extractMinDnsTtl,
  getDoHCacheStats,
  handlePrivateDoH,
  isDnsttQuery,
  parseDnsQuestion,
} from '../../src/core/doh.js';
import { sanitizeSettings } from '../../src/core/storage.js';
import {
  buildClashYaml,
  buildNodeDescriptors,
  buildSingboxConfig,
  buildUriLines,
  buildXrayConfigs,
} from '../../src/core/sub.js';

function buildDnsQueryWire(txid, domain, qtype = 1) {
  const labels = domain.split('.').filter(Boolean);
  const nameBytes = [];
  for (const lbl of labels) {
    nameBytes.push(lbl.length);
    for (let i = 0; i < lbl.length; i++) nameBytes.push(lbl.charCodeAt(i));
  }
  nameBytes.push(0);
  const out = new Uint8Array(12 + nameBytes.length + 4);
  out[0] = (txid >> 8) & 0xff;
  out[1] = txid & 0xff;
  out[2] = 0x01; // RD=1
  out[5] = 0x01; // QDCOUNT=1
  out.set(nameBytes, 12);
  const off = 12 + nameBytes.length;
  out[off] = (qtype >> 8) & 0xff;
  out[off + 1] = qtype & 0xff;
  out[off + 2] = 0x00;
  out[off + 3] = 0x01; // IN
  return out;
}

function buildDnsResponseWire(queryWire, ttlSec = 120) {
  // Append 1 A-record answer with pointer 0xc00c
  const out = new Uint8Array(queryWire.byteLength + 16);
  out.set(queryWire, 0);
  out[2] = 0x81;
  out[3] = 0x80;
  out[7] = 0x01; // ANCOUNT=1
  const off = queryWire.byteLength;
  out[off] = 0xc0;
  out[off + 1] = 0x0c;
  out[off + 2] = 0x00;
  out[off + 3] = 0x01; // A
  out[off + 4] = 0x00;
  out[off + 5] = 0x01; // IN
  out[off + 6] = (ttlSec >>> 24) & 0xff;
  out[off + 7] = (ttlSec >>> 16) & 0xff;
  out[off + 8] = (ttlSec >>> 8) & 0xff;
  out[off + 9] = ttlSec & 0xff;
  out[off + 10] = 0x00;
  out[off + 11] = 0x04;
  out[off + 12] = 1;
  out[off + 13] = 1;
  out[off + 14] = 1;
  out[off + 15] = 1;
  return out;
}

// 1) Shadowsocks SIP003 AEAD round-trip + ATYP parsing + wrong password rejection
{
  const key = evpBytesToKeyMd5('nightlines-secret', 16);
  assert.equal(key.byteLength, 16);

  const clientCodec = createShadowsocksAeadCodec('nightlines-secret');
  const serverCodec = createShadowsocksAeadCodec('nightlines-secret');

  const domain = new TextEncoder().encode('example.com');
  const ssHeader = new Uint8Array(1 + 1 + domain.length + 2 + 5);
  ssHeader[0] = 0x03; // Domain
  ssHeader[1] = domain.length;
  ssHeader.set(domain, 2);
  ssHeader[2 + domain.length] = 0x01;
  ssHeader[3 + domain.length] = 0xbb; // 443
  ssHeader.set(new TextEncoder().encode('HELLO'), 4 + domain.length);

  const wire1 = await clientCodec.encryptOut(ssHeader);
  const wire2 = await clientCodec.encryptOut(new TextEncoder().encode('WORLD'));
  const combined = new Uint8Array(wire1.length + wire2.length);
  combined.set(wire1, 0);
  combined.set(wire2, wire1.length);

  // Feed fragmented chunks to verify stateful AEAD reassembly + nonce increment
  const decA = await serverCodec.decryptIn(combined.subarray(0, 20));
  const decB = await serverCodec.decryptIn(combined.subarray(20));
  const fullPlain = new Uint8Array(decA.length + decB.length);
  fullPlain.set(decA, 0);
  fullPlain.set(decB, decA.length);

  const parsed = parseSocksAddressHeader(fullPlain);
  assert.equal(parsed.hasError, false);
  assert.equal(parsed.addressRemote, 'example.com');
  assert.equal(parsed.portRemote, 443);
  assert.equal(new TextDecoder().decode(fullPlain.subarray(parsed.payloadOffset)), 'HELLOWORLD');

  // Wrong password must throw AEAD tag mismatch
  const badCodec = createShadowsocksAeadCodec('wrong-password');
  await assert.rejects(() => badCodec.decryptIn(wire1));

  // Route matching
  assert.deepEqual(parseShadowsocksRoute('/ss/tok123', '/ss'), { matched: true, token: 'tok123' });
  assert.deepEqual(parseShadowsocksRoute('/other/tok123', '/ss'), { matched: false, token: '' });
}

// 2) Raw TCP-over-WS (/wst) SSRF guard & SOCKS5-over-WS (/socks-ws) RFC 1928 parser
{
  assert.equal(isPrivateOrLoopbackHost('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackHost('10.0.0.5'), true);
  assert.equal(isPrivateOrLoopbackHost('169.254.169.254'), true);
  assert.equal(isPrivateOrLoopbackHost('::1'), true);
  assert.equal(isPrivateOrLoopbackHost('localhost'), true);
  assert.equal(isPrivateOrLoopbackHost('1.1.1.1'), false);
  assert.equal(isPrivateOrLoopbackHost('vps.example.org'), false);

  const okWst = parseWstRoute('/wst/myToken/vps.example.org/22', '/wst');
  assert.equal(okWst.matched, true);
  assert.equal(okWst.valid, true);
  assert.equal(okWst.host, 'vps.example.org');
  assert.equal(okWst.port, 22);

  const blockedWst = parseWstRoute('/wst/myToken/127.0.0.1/22', '/wst');
  assert.equal(blockedWst.matched, true);
  assert.equal(blockedWst.valid, false);

  assert.deepEqual(parseSocksWsRoute('/socks-ws/abc123', '/socks-ws'), {
    matched: true,
    valid: true,
    token: 'abc123',
  });

  // SOCKS5 CONNECT domain request
  const hostBytes = new TextEncoder().encode('ssh.example.org');
  const req = new Uint8Array(4 + 1 + hostBytes.length + 2);
  req[0] = 0x05;
  req[1] = 0x01;
  req[2] = 0x00;
  req[3] = 0x03;
  req[4] = hostBytes.length;
  req.set(hostBytes, 5);
  req[5 + hostBytes.length] = 0x00;
  req[6 + hostBytes.length] = 0x16; // 22
  const parsedS5 = parseSocks5ConnectRequest(req);
  assert.equal(parsedS5.status, 'ok');
  assert.equal(parsedS5.host, 'ssh.example.org');
  assert.equal(parsedS5.port, 22);

  // SOCKS5 CONNECT to private IP blocked
  const privReq = new Uint8Array([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]);
  assert.equal(parseSocks5ConnectRequest(privReq).status, 'error');
}

// 3) HTTP/2 gRPC Hunk frame codec & route matching
{
  const p1 = new TextEncoder().encode('vless-header-chunk');
  const p2 = new TextEncoder().encode('payload-stream-bytes');
  const f1 = encodeGrpcFrame(p1);
  const f2 = encodeGrpcFrame(p2);
  const wire = new Uint8Array(f1.length + f2.length);
  wire.set(f1, 0);
  wire.set(f2, f1.length);

  const dec = createGrpcFrameDecoder();
  const out1 = dec.push(wire.subarray(0, 7));
  const out2 = dec.push(wire.subarray(7));
  const all = [...out1, ...out2].map((b) => new TextDecoder().decode(b));
  assert.deepEqual(all, ['vless-header-chunk', 'payload-stream-bytes']);

  assert.equal(normalizeGrpcServiceName('/NightlinesTun/'), 'NightlinesTun');
  assert.equal(parseGrpcRoute('/NightlinesTun/Tun', 'NightlinesTun'), true);
  assert.equal(parseGrpcRoute('/Other/Tun', 'NightlinesTun'), false);
}

// 4) DNSTT-aware Private DoH: wire parser, TTL clamping, POST canonical cache with TXID rewrite, TXT passthrough & failover
{
  clearDoHCache();
  const qA1 = buildDnsQueryWire(0x1234, 'cloudflare.com', 1);
  const qA2 = buildDnsQueryWire(0xabcd, 'cloudflare.com', 1);
  const qTxt = buildDnsQueryWire(0x5678, 'a1b2c3.t.example.com', 16);

  const pA = parseDnsQuestion(qA1);
  assert.equal(pA.qname, 'cloudflare.com');
  assert.equal(pA.qtype, 1);
  assert.equal(isDnsttQuery(pA, 't.example.com'), false);

  const pTxt = parseDnsQuestion(qTxt);
  assert.equal(pTxt.qtype, 16);
  assert.equal(isDnsttQuery(pTxt, 't.example.com'), true);

  const respWire = buildDnsResponseWire(qA1, 145);
  assert.equal(extractMinDnsTtl(respWire, 30, 300), 145);

  // Mock fetch: first resolver 503 -> failover to second resolver 200
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (url, init) => {
    fetchCalls++;
    if (fetchCalls === 1) return new Response('overload', { status: 503 });
    const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body).arrayBuffer());
    return new Response(buildDnsResponseWire(body, 145), {
      status: 200,
      headers: { 'content-type': 'application/dns-message' },
    });
  };

  try {
    // First POST A query: fails over once, caches answer
    const r1 = await handlePrivateDoH(
      new Request('https://worker.example.com/dns-query/tok', {
        method: 'POST',
        headers: { 'content-type': 'application/dns-message' },
        body: qA1,
      }),
      'https://1.1.1.1/dns-query',
      { dnsttDomain: 't.example.com', cachePost: true }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-nightlines-doh-cache'), 'MISS');
    assert.equal(fetchCalls, 2);

    // Second POST A query with DIFFERENT TXID (0xabcd): must HIT cache & patch TXID!
    const r2 = await handlePrivateDoH(
      new Request('https://worker.example.com/dns-query/tok', {
        method: 'POST',
        headers: { 'content-type': 'application/dns-message' },
        body: qA2,
      }),
      'https://1.1.1.1/dns-query',
      { dnsttDomain: 't.example.com', cachePost: true }
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-nightlines-doh-cache'), 'HIT');
    assert.equal(fetchCalls, 2); // zero extra upstream fetch!
    const r2Bytes = new Uint8Array(await r2.arrayBuffer());
    assert.equal((r2Bytes[0] << 8) | r2Bytes[1], 0xabcd);

    // DNSTT TXT query: must bypass cache completely with dnstt-passthrough header
    const r3 = await handlePrivateDoH(
      new Request('https://worker.example.com/dns-query/tok', {
        method: 'POST',
        headers: { 'content-type': 'application/dns-message' },
        body: qTxt,
      }),
      'https://1.1.1.1/dns-query',
      { dnsttDomain: 't.example.com', cachePost: true }
    );
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-nightlines-doh-mode'), 'dnstt-passthrough');
    assert.equal(r3.headers.get('cache-control'), 'no-store');
    assert.equal(getDoHCacheStats().dnsttPassthrough >= 1, true);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 5) Subscription export validation for Shadowsocks WS & VLESS gRPC
{
  const settings = sanitizeSettings({
    enableVless: true,
    enableVmess: false,
    enableTrojan: false,
    enableShadowsocks: true,
    ssMethod: 'aes-128-gcm',
    ssPath: '/ss',
    enableGrpc: true,
    grpcServiceName: 'NightlinesTun',
    tlsPorts: [443],
    cleanIPs: [],
  });
  const user = {
    id: 'u1',
    name: 'tester',
    uuid: '11111111-2222-4333-8444-555555555555',
    subToken: 'subTokABCDEF123456',
    trojanPassword: 'pw',
    status: 'active',
    usedBytes: 0,
    quotaBytes: 0,
  };

  const nodes = buildNodeDescriptors(user, settings, 'edge.example.com');
  assert.ok(nodes.some((n) => n.protocol === 'shadowsocks' && n.wsPath === '/ss/subTokABCDEF123456'));
  assert.ok(nodes.some((n) => n.protocol === 'vless' && n.transport === 'grpc' && n.grpcServiceName === 'NightlinesTun'));

  const uris = buildUriLines(user, settings, 'edge.example.com');
  assert.ok(uris.some((u) => u.startsWith('ss://') && u.includes('v2ray-plugin')));
  assert.ok(uris.some((u) => u.startsWith('vless://') && u.includes('type=grpc') && u.includes('serviceName=NightlinesTun')));

  const sb = buildSingboxConfig(user, settings, 'edge.example.com');
  assert.ok(sb.outbounds.some((o) => o.type === 'shadowsocks' && o.plugin === 'v2ray-plugin' && o.method === 'aes-128-gcm'));
  assert.ok(sb.outbounds.some((o) => o.type === 'vless' && o.transport?.type === 'grpc' && o.transport?.service_name === 'NightlinesTun'));

  const clash = buildClashYaml(user, settings, 'edge.example.com');
  assert.ok(clash.includes('type: ss') && clash.includes('plugin: v2ray-plugin'));
  assert.ok(clash.includes('network: grpc') && clash.includes('grpc-service-name: "NightlinesTun"'));

  // REGRESSION (RUN 4b / defect 3): every VLESS transport must carry its UUID. The sing-box gate used to
  // be `n.transport !== 'grpc'`, so gRPC nodes fell through to `out.password = n.password` and shipped
  // with NO usable credential at all (vless requires uuid). A transport marker alone is not a credential.
  const sbGrpc = sb.outbounds.find((o) => o.type === 'vless' && o.transport?.type === 'grpc');
  assert.equal(sbGrpc.uuid, user.uuid, 'sing-box VLESS gRPC outbound must carry the user UUID');
  assert.equal(sbGrpc.password, undefined, 'sing-box VLESS gRPC outbound must not fall through to password auth');
  const sbWs = sb.outbounds.find((o) => o.type === 'vless' && o.transport?.type === 'ws');
  assert.equal(sbWs?.uuid, user.uuid, 'sing-box VLESS WS outbound must still carry the user UUID');

  // Twin gate (sub.js Clash exporter): verify the gRPC proxy block itself carries the UUID.
  const clashGrpcIdx = clash.indexOf('network: grpc');
  const clashGrpcBlock = clash.slice(Math.max(0, clashGrpcIdx - 700), clashGrpcIdx + 200);
  assert.ok(
    clashGrpcBlock.includes(`uuid: "${user.uuid}"`),
    'Clash VLESS gRPC proxy block must carry the user UUID (twin gate in buildClashYaml)',
  );

  // REGRESSION (RUN 4b / defect 4): Xray exports must emit real gRPC stream settings (they used to fall
  // through to a bogus WS config) and Shadowsocks server settings must include the required cipher method.
  const xrayOutbounds = buildXrayConfigs(user, settings, 'edge.example.com').flatMap((c) => c.outbounds);
  const xrayGrpc = xrayOutbounds.find((o) => o.protocol === 'vless' && o.streamSettings?.network === 'grpc');
  assert.ok(xrayGrpc, 'Xray export must describe gRPC nodes as network=grpc');
  assert.equal(xrayGrpc.streamSettings.grpcSettings?.serviceName, 'NightlinesTun');
  assert.equal(xrayGrpc.streamSettings.wsSettings, undefined, 'gRPC node must not emit wsSettings');
  assert.equal(xrayGrpc.settings?.vnext?.[0]?.users?.[0]?.id, user.uuid, 'Xray gRPC outbound must carry the UUID');
  const xraySs = xrayOutbounds.find((o) => o.protocol === 'shadowsocks');
  assert.equal(xraySs.settings?.servers?.[0]?.method, 'aes-128-gcm', 'Xray Shadowsocks servers must include the cipher method');
  // The SS AEAD key is derived from the user UUID server-side (src/core/shadowsocks.js:248
  // `createShadowsocksAeadCodec(matchedUser.uuid || matchedUser.subToken)`), so the exported client
  // password MUST be the UUID — asserting the subToken here would export a client that cannot decrypt.
  assert.equal(xraySs.settings?.servers?.[0]?.password, user.uuid, 'Xray Shadowsocks servers must carry the UUID-derived password');
}

// 6) gRPC tunnel handler actually invoked: forwards the exact client payload and keeps every frame
//    decoded from the same request chunk.
//    REGRESSION (RUN 4b / defects 1+2): the handler sliced `parsed.rawDataIndex` (never returned by
//    parseTunnelHeader) and `break`ed out of the decode loop on successful auth, so the first payload
//    bytes were dropped and any later frame in the same chunk was discarded.
function concatBytesForTest(chunks) {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function buildVlessPayloadFrame(uuid, port, ipv4, payload, version = 0) {
  const uuidHex = uuid.replace(/-/g, '');
  const raw = new Uint8Array(26 + payload.byteLength);
  raw[0] = version; // VLESS version — the parser echoes it back in `responseHeader`
  for (let i = 0; i < 16; i++) raw[1 + i] = parseInt(uuidHex.slice(i * 2, i * 2 + 2), 16);
  raw[17] = 0; // optLength
  raw[18] = 1; // cmd = TCP
  raw[19] = (port >> 8) & 0xff;
  raw[20] = port & 0xff;
  raw[21] = 1; // atyp = ipv4
  raw.set(ipv4, 22);
  raw.set(payload, 26);
  return encodeGrpcFrame(raw);
}

function singleChunkBody(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

{
  const grpcUuid = '11111111-2222-4333-8444-555555555555';
  const grpcUser = {
    id: 'u-grpc-1',
    name: 'grpc-tester',
    uuid: grpcUuid,
    subToken: 'tokGrpc123',
    trojanPassword: 'pw',
    enabled: true, // evaluateUserStatus() marks a user without `enabled` as 'paused' -> handler 403
    status: 'active',
    usedBytes: 0,
    quotaBytes: 0,
  };
  const grpcRuntime = {
    settings: { enableGrpc: true, enableVless: true, enableTrojan: false, killSwitch: false },
    users: [grpcUser],
  };
  const downBytes = new Uint8Array([0xaa, 0xbb]);
  const written = [];
  const dialCalls = [];
  const grpcDeps = {
    parseTunnelHeader,
    dialXhttpOutbound: async (opts) => {
      dialCalls.push(opts);
      // Production return shape of src/core/protocols.js dialXhttpOutbound(): there is NO `ok` field.
      // Success resolves with { socket, initialPreRead, route, mode, attempts }; every failure throws.
      return {
        initialPreRead: null,
        route: 'direct',
        mode: 'primary',
        attempts: [{ route: 'direct', ok: true }],
        socket: {
          opened: Promise.resolve(),
          writable: new WritableStream({
            write(chunk) {
              written.push(new Uint8Array(chunk));
            },
          }),
          readable: new ReadableStream({
            start(controller) {
              controller.enqueue(downBytes);
              controller.close();
            },
          }),
        },
      };
    },
    safeCloseSocket: () => {},
    safeWriteSocket: async (sock, bytes) => {
      if (!sock || !bytes || bytes.byteLength === 0) return;
      const writer = sock.writable.getWriter();
      try {
        await writer.write(bytes);
      } finally {
        writer.releaseLock();
      }
    },
    extractPathProxyOverride: () => '',
  };
  const grpcRequest = (body) =>
    new Request('https://edge.example.com/NightlinesTun/Tun', {
      method: 'POST',
      body: singleChunkBody(body),
      duplex: 'half',
      headers: { 'content-type': 'application/grpc' },
    });

  // 6a) header + payload inside one frame: only the payload may reach the remote socket.
  // The request version byte is 0x2a so the reply header is distinguishable from the [0,0] that a
  // hardcoded fallback (the old `parsed.vlessVersion` bug) would produce.
  const RESP_VER = 0x2a;
  const payloadA = new TextEncoder().encode('HELLO-WORLD');
  const resA = await handleTunnelGrpc(
    grpcRequest(buildVlessPayloadFrame(grpcUuid, 443, new Uint8Array([93, 184, 216, 34]), payloadA, RESP_VER)),
    {},
    null,
    grpcRuntime,
    grpcDeps,
  );
  assert.equal(resA.status, 200);
  assert.equal(dialCalls.length, 1);
  assert.equal(dialCalls[0].addressRemote, '93.184.216.34');
  assert.equal(dialCalls[0].portRemote, 443);
  const forwardedA = concatBytesForTest(written);
  assert.equal(
    new TextDecoder().decode(forwardedA),
    'HELLO-WORLD',
    'gRPC handler must forward exactly the VLESS payload, never the 26-byte header',
  );
  const downA = new Uint8Array(await resA.arrayBuffer());
  // The response is a gRPC/Hunk byte stream, so decode the frames before inspecting the VLESS reply.
  const downPayloadsA = createGrpcFrameDecoder().push(downA);
  assert.equal(downPayloadsA.length, 1, 'downstream must be exactly one gRPC Hunk frame');
  assert.deepEqual(
    [...downPayloadsA[0].subarray(0, 2)],
    [RESP_VER, 0],
    'VLESS response header must be the parser-provided [version,0] — 0x2a fails if [0,0] is hardcoded',
  );
  assert.deepEqual([...downPayloadsA[0].subarray(2)], [0xaa, 0xbb], 'remote bytes must follow the VLESS response header');

  // 6b) two frames in the same request chunk: the second frame must not be discarded after auth
  written.length = 0;
  dialCalls.length = 0;
  const headerOnly = buildVlessPayloadFrame(grpcUuid, 8443, new Uint8Array([1, 2, 3, 4]), new Uint8Array(0));
  const secondFrame = encodeGrpcFrame(new TextEncoder().encode('SECOND-FRAME'));
  const resB = await handleTunnelGrpc(
    grpcRequest(concatBytesForTest([headerOnly, secondFrame])),
    {},
    null,
    grpcRuntime,
    grpcDeps,
  );
  assert.equal(resB.status, 200);
  assert.equal(dialCalls[0].portRemote, 8443);
  assert.equal(
    new TextDecoder().decode(concatBytesForTest(written)),
    'SECOND-FRAME',
    'gRPC handler must forward frames that follow the auth frame within the same chunk',
  );

  // 6c) Failure paths of the REAL dialer contract. dialXhttpOutbound() has no `ok` field: success
  //     resolves { socket, initialPreRead, route, mode, attempts } (covered by 6a/6b above, whose mock
  //     no longer invents `ok`), while every failure throws. A failed dial must not leak the socket.
  const grpcDepsWith = (dial) => {
    const closes = [];
    return {
      closes,
      deps: {
        ...grpcDeps,
        dialXhttpOutbound: async (opts) => {
          dialCalls.push(opts);
          return dial();
        },
        safeCloseSocket: (sock) => closes.push(sock),
      },
    };
  };
  const failureFrame = () =>
    grpcRequest(buildVlessPayloadFrame(grpcUuid, 9443, new Uint8Array([93, 184, 216, 34]), new Uint8Array([1])));

  // 6c-i) a dial result that carries an opened socket but no usable streams must be rejected AND closed.
  written.length = 0;
  dialCalls.length = 0;
  const unusableSocket = { close() {} };
  const unusable = grpcDepsWith(() => ({
    initialPreRead: null,
    route: 'direct',
    mode: 'primary',
    attempts: [{ route: 'direct', ok: true }],
    socket: unusableSocket,
  }));
  const resUnusable = await handleTunnelGrpc(failureFrame(), {}, null, grpcRuntime, unusable.deps);
  assert.equal(resUnusable.status, 502, 'an unusable dial result must be a Bad Gateway');
  assert.equal(unusable.closes.length, 1, 'the opened socket must be closed exactly once on the failure path');
  assert.equal(unusable.closes[0], unusableSocket, 'the failure path must close the socket it was handed');
  assert.equal(written.length, 0, 'nothing may be written upstream when the dial result is unusable');

  // 6c-ii) the real failure contract is a throw (ALL_ROUTES_FAILED), not `{ ok: false }`: the handler
  //        must answer 502 instead of leaking the exception, and must not write anything upstream.
  written.length = 0;
  dialCalls.length = 0;
  const rejected = grpcDepsWith(() => {
    const err = new Error('XHTTP outbound failed (fail-closed)');
    err.code = 'ALL_ROUTES_FAILED';
    throw err;
  });
  const resRejected = await handleTunnelGrpc(failureFrame(), {}, null, grpcRuntime, rejected.deps);
  assert.equal(resRejected.status, 502, 'a throwing dial must be reported as Bad Gateway');
  assert.equal(rejected.closes.length, 0, 'the throwing dial owns its socket: nothing was handed to the handler');
  assert.equal(written.length, 0, 'nothing may be written upstream when the dial throws');

  // 6d) A chained dial (HTTPS CONNECT proxy) hands back the bytes it already consumed while negotiating
  //     the tunnel: src/core/chain.js:733 returns them as `leftover`, protocols.js:2431/:2489 surfaces
  //     them as `initialPreRead`, and the XHTTP path replays them (protocols.js:2829/:3069). They are the
  //     first bytes of the tunnel, so the gRPC handler must replay them too - after the VLESS reply
  //     header and before anything it reads from the socket.
  written.length = 0;
  dialCalls.length = 0;
  const preReadBytes = new TextEncoder().encode('SSH-2.0-NIGHTLINES\r\n');
  const tailBytes = new TextEncoder().encode('TAIL-AFTER-PREREAD');
  const chained = grpcDepsWith(() => ({
    initialPreRead: preReadBytes,
    route: 'chain',
    mode: 'primary',
    attempts: [{ route: 'chain', ok: true }],
    socket: {
      opened: Promise.resolve(),
      writable: new WritableStream({ write() {} }),
      readable: new ReadableStream({
        start(controller) {
          controller.enqueue(tailBytes);
          controller.close();
        },
      }),
    },
  }));
  const resChained = await handleTunnelGrpc(
    grpcRequest(buildVlessPayloadFrame(grpcUuid, 443, new Uint8Array([93, 184, 216, 34]), new Uint8Array([1]), RESP_VER)),
    {},
    null,
    grpcRuntime,
    chained.deps,
  );
  assert.equal(resChained.status, 200, 'a chained dial with a pre-read must still tunnel');
  const downChained = createGrpcFrameDecoder().push(new Uint8Array(await resChained.arrayBuffer()));
  assert.equal(downChained.length, 2, 'the replayed pre-read and the socket read must be two gRPC frames');
  assert.deepEqual(
    [...downChained[0].subarray(0, 2)],
    [RESP_VER, 0],
    'the VLESS reply header must still be the first two downstream bytes',
  );
  assert.equal(
    new TextDecoder().decode(downChained[0].subarray(2)),
    'SSH-2.0-NIGHTLINES\r\n',
    'bytes consumed by the chained dial (initialPreRead) must be replayed behind the reply header',
  );
  assert.equal(
    new TextDecoder().decode(downChained[1]),
    'TAIL-AFTER-PREREAD',
    'socket reads must follow the replayed pre-read, in order',
  );
}

console.log(
  'PASS: test-extended-protocols.mjs (Shadowsocks SIP003 AEAD, WSTunnel, SOCKS5-WS, gRPC handler+codec, DNSTT DoH, Subscriptions)',
);
