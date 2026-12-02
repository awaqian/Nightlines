/**
 * NIGHTLINES v1.0.0 — VMess AEAD Round-Trip & Subscription Unit Test
 * Tests:
 *  1. AES-128-GCM AEAD header + response header + bidirectional body chunk stream (IPv4)
 *  2. ChaCha20-Poly1305 AEAD header + split-chunk reassembly (Domain)
 *  3. None cipher + IPv6 destination
 *  4. SHAKE128 length masking (0x04) + GlobalPadding (0x08) chunk stream round-trip
 *  5. Negative cases: wrong UUID, tampered AEAD tag, truncated header, UDP cmd=2
 *  6. Subscription vmess:// URI round-trip (makeVmessUri <-> parseVmessUri), Xray/Sing-box/Clash output, VMess-as-chain rejection & SOCKS5/HTTPS chain parsing
 *  7. VMess AEAD duplex stream loopback (inbound/tunnel) + explicit connectChain('vmess://...') rejection
 */
import assert from 'node:assert/strict';
import {
  VMESS_SEC,
  buildVmessAeadRequest,
  buildVmessUserTable,
  concatBytes,
  createVmessBodyCodec,
  parseVmessAeadHeader,
  parseVmessUri,
} from '../../src/core/vmess.js';
import { connectChain, parseChainProxy } from '../../src/core/chain.js';
import { DEFAULT_SETTINGS } from '../../src/core/storage.js';

const TEST_UUID = 'b9ac52fc-ec0f-4f3b-9ee6-c967ed402153';
const OTHER_UUID = '11111111-2222-4333-8444-555555555555';
const enc = new TextEncoder();
const dec = new TextDecoder();

const userTable = await buildVmessUserTable([{ id: 'u1', name: 'Tester', uuid: TEST_UUID }]);
assert.equal(userTable.length, 1, 'buildVmessUserTable should accept valid UUID');

// 1) AES-128-GCM round-trip with IPv4 + bidirectional payload
{
  const req = await buildVmessAeadRequest({
    uuid: TEST_UUID,
    targetHost: '1.1.1.1',
    targetPort: 443,
    sec: VMESS_SEC.AES_128_GCM,
  });
  const firstPlain = enc.encode('GET /generate_204 HTTP/1.1\r\nHost: 1.1.1.1\r\n\r\n');
  const encFirst = await req.encryptOut(firstPlain);
  const wire = concatBytes(req.headerBytes, encFirst);

  const parsed = await parseVmessAeadHeader(wire, userTable);
  assert.equal(parsed.hasError, false, `AES-GCM parse failed: ${parsed.message}`);
  assert.equal(parsed.protocol, 'vmess');
  assert.equal(parsed.user.uuid, TEST_UUID);
  assert.equal(parsed.addressRemote, '1.1.1.1');
  assert.equal(parsed.portRemote, 443);
  assert.equal(parsed.isUDP, false);
  assert.equal(dec.decode(parsed.rawClientData), dec.decode(firstPlain));

  // Client -> Server second chunk
  const secondPlain = enc.encode('second-chunk-payload-aes-gcm');
  const encSecond = await req.encryptOut(secondPlain);
  const decSecond = await parsed.vmessCodec.decryptIn(encSecond);
  assert.equal(dec.decode(decSecond), dec.decode(secondPlain));

  // Server -> Client response header + encrypted body
  const serverReply = enc.encode('HTTP/1.1 204 No Content\r\n\r\n');
  const encReply = await parsed.vmessCodec.encryptOut(serverReply);
  const serverWire = concatBytes(parsed.responseHeader, encReply);
  const tail = await req.verifyResponseHeader(serverWire);
  assert.ok(tail instanceof Uint8Array, 'verifyResponseHeader should succeed');
  const decReply = await req.decryptIn(tail);
  assert.equal(dec.decode(decReply), dec.decode(serverReply));
  console.log('PASS [1/7] VMess AEAD AES-128-GCM header + response + bidirectional body (IPv4)');
}

// 2) ChaCha20-Poly1305 round-trip with Domain + fragmented/split wire reads
{
  const req = await buildVmessAeadRequest({
    uuid: TEST_UUID,
    targetHost: 'example.com',
    targetPort: 8443,
    sec: VMESS_SEC.CHACHA20_POLY1305,
  });
  const parsed = await parseVmessAeadHeader(req.headerBytes, userTable);
  assert.equal(parsed.hasError, false, `ChaCha20 parse failed: ${parsed.message}`);
  assert.equal(parsed.addressRemote, 'example.com');
  assert.equal(parsed.portRemote, 8443);

  const bigPayload = new Uint8Array(24000);
  for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 31) & 0xff;
  const encBig = await req.encryptOut(bigPayload);
  // Feed in odd-sized slices to verify chunk-stream reassembly
  const parts = [];
  for (let off = 0; off < encBig.length; off += 777) {
    const out = await parsed.vmessCodec.decryptIn(encBig.subarray(off, Math.min(off + 777, encBig.length)));
    if (out.length) parts.push(out);
  }
  const reassembled = concatBytes(...parts);
  assert.deepEqual(reassembled, bigPayload, 'ChaCha20 multi-chunk split reassembly mismatch');
  console.log('PASS [2/7] VMess AEAD ChaCha20-Poly1305 + split multi-chunk reassembly (Domain)');
}

// 3) None cipher + IPv6 target
{
  const req = await buildVmessAeadRequest({
    uuid: TEST_UUID,
    targetHost: '2606:4700:4700::1111',
    targetPort: 443,
    sec: VMESS_SEC.NONE,
  });
  const parsed = await parseVmessAeadHeader(req.headerBytes, userTable);
  assert.equal(parsed.hasError, false, `IPv6/none parse failed: ${parsed.message}`);
  assert.equal(parsed.addressRemote, '[2606:4700:4700:0:0:0:0:1111]');
  assert.equal(parsed.portRemote, 443);

  const msg = enc.encode('ipv6-none-payload');
  const wireMsg = await req.encryptOut(msg);
  const plainMsg = await parsed.vmessCodec.decryptIn(wireMsg);
  assert.equal(dec.decode(plainMsg), 'ipv6-none-payload');
  console.log('PASS [3/7] VMess AEAD NONE cipher + IPv6 destination');
}

// 4) SHAKE128 length masking (0x04) + GlobalPadding (0x08) chunk stream
{
  const key16 = crypto.getRandomValues(new Uint8Array(16));
  const iv16 = crypto.getRandomValues(new Uint8Array(16));
  const opt = 0x01 | 0x04 | 0x08;
  const tx = createVmessBodyCodec({ key16, iv16, sec: VMESS_SEC.AES_128_GCM, opt });
  const rx = createVmessBodyCodec({ key16, iv16, sec: VMESS_SEC.AES_128_GCM, opt });

  const sample1 = enc.encode('masked-and-padded-chunk-one');
  const sample2 = enc.encode('masked-and-padded-chunk-two-with-more-bytes');
  const frame1 = await tx.encryptChunk(sample1);
  const frame2 = await tx.encryptChunk(sample2);
  const combined = concatBytes(frame1, frame2);

  // Split right inside the 2-byte header and middle of frame1
  const o1 = await rx.decryptChunk(combined.subarray(0, 1));
  const o2 = await rx.decryptChunk(combined.subarray(1, 10));
  const o3 = await rx.decryptChunk(combined.subarray(10));
  assert.equal(dec.decode(concatBytes(o1, o2, o3)), dec.decode(concatBytes(sample1, sample2)));
  console.log('PASS [4/7] VMess SHAKE128 length masking + GlobalPadding chunk stream');
}

// 5) Negative security & edge cases
{
  const wrongReq = await buildVmessAeadRequest({ uuid: OTHER_UUID, targetHost: 'example.com', targetPort: 443 });
  const badAuth = await parseVmessAeadHeader(wrongReq.headerBytes, userTable);
  assert.equal(badAuth.hasError, true);
  assert.equal(badAuth.message, 'invalid vmess auth');

  const okReq = await buildVmessAeadRequest({ uuid: TEST_UUID, targetHost: 'example.com', targetPort: 443 });
  const tampered = okReq.headerBytes.slice();
  tampered[tampered.length - 1] ^= 0xff;
  const badTag = await parseVmessAeadHeader(tampered, userTable);
  assert.equal(badTag.hasError, true);
  assert.equal(badTag.message, 'invalid vmess header');

  const trunc = await parseVmessAeadHeader(okReq.headerBytes.subarray(0, 50), userTable);
  assert.equal(trunc.hasError, true);
  assert.equal(trunc.message, 'truncated vmess header');

  const udpReq = await buildVmessAeadRequest({ uuid: TEST_UUID, targetHost: '1.1.1.1', targetPort: 53, isUDP: true });
  const udpParsed = await parseVmessAeadHeader(udpReq.headerBytes, userTable);
  assert.equal(udpParsed.hasError, false);
  assert.equal(udpParsed.isUDP, true);
  assert.equal(udpParsed.portRemote, 53);

  // Tampered response header must throw
  const badResp = udpParsed.responseHeader.slice();
  badResp[badResp.length - 1] ^= 0x01;
  await assert.rejects(() => udpReq.verifyResponseHeader(badResp));
  console.log('PASS [5/7] VMess negative security checks (wrong UUID, tampered tag, truncation, UDP cmd=2)');
}

// 6) Subscription vmess:// URI round-trip & generator check
{
  const { build } = await import('esbuild');
  const fs = await import('node:fs');
  fs.mkdirSync('.arena', { recursive: true });
  await build({
    entryPoints: ['src/core/sub.js'],
    outfile: '.arena/sub-vmess-test.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    plugins: [{
      name: 'sockets-stub',
      setup(b) {
        b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: 'export function connect(){throw Error("mock");}' }));
      },
    }],
  });
  const sub = await import('../../.arena/sub-vmess-test.mjs');
  const uri = sub.makeVmessUri(
    TEST_UUID,
    { address: '104.18.2.14', sni: 'panel.example.com', hostHeader: 'panel.example.com', tls: true },
    443,
    '/?ed=2048',
    { ...DEFAULT_SETTINGS, vmessSecurity: 'aes-128-gcm' },
    'VMess · Edge'
  );
  assert.ok(uri.startsWith('vmess://'));
  const parsedUri = parseVmessUri(uri);
  assert.equal(parsedUri.host, '104.18.2.14');
  assert.equal(parsedUri.port, 443);
  assert.equal(parsedUri.uuid, TEST_UUID);
  assert.equal(parsedUri.net, 'ws');
  assert.equal(parsedUri.tls, true);
  assert.equal(parsedUri.wsHost, 'panel.example.com');
  assert.equal(parsedUri.sec, VMESS_SEC.AES_128_GCM);

  // v1.0.0 Primary Chain policy: VMess is supported as INBOUND/tunnel protocol only, NOT as Outbound Chain
  assert.throws(
    () => parseChainProxy(uri),
    /VMess tidak didukung|tidak didukung/i,
    'VMess URI must be rejected as Outbound Chain (only SOCKS4/SOCKS5/HTTPS allowed)'
  );
  const socksChain = parseChainProxy('socks5://alice:secret@proxy.example.com:1080');
  assert.equal(socksChain.protocol, 'socks5');
  assert.equal(socksChain.host, 'proxy.example.com');
  assert.equal(socksChain.port, 1080);
  const httpsChain = parseChainProxy('https://alice:secret@proxy.example.com:443');
  assert.equal(httpsChain.protocol, 'https');
  assert.equal(httpsChain.secure, true);

  const user = { id: 'u1', name: 'Pengguna', uuid: TEST_UUID, trojanPassword: 'secret', subToken: 'tok', usedBytes: 0, limitBytes: 0, effectiveExpiresAt: 0 };
  const lines = sub.buildUriLines(user, { ...DEFAULT_SETTINGS, enableVmess: true }, 'panel.example.com');
  assert.ok(lines.some((l) => l.startsWith('vmess://')), 'buildUriLines must include vmess:// when enableVmess=true');
  const linesOff = sub.buildUriLines(user, { ...DEFAULT_SETTINGS, enableVmess: false }, 'panel.example.com');
  assert.ok(!linesOff.some((l) => l.startsWith('vmess://')), 'buildUriLines must omit vmess:// when enableVmess=false');
  console.log('PASS [6/7] Subscription vmess:// URI + parseVmessUri + VMess-as-chain rejection + SOCKS5/HTTPS chain parse verified');
}

// 7) VMess AEAD bidirectional duplex stream loopback (inbound/tunnel) + connectChain('vmess://...') rejection
{
  const tcpVmessObj = {
    v: '2', ps: 'local-tcp', add: '127.0.0.1', port: '10086',
    id: TEST_UUID, aid: '0', scy: 'aes-128-gcm', net: 'tcp', tls: '',
  };
  const tcpUri = 'vmess://' + Buffer.from(JSON.stringify(tcpVmessObj)).toString('base64');

  // Outbound chain MUST reject VMess explicitly without dialing
  let dialCalled = false;
  await assert.rejects(
    () => connectChain(tcpUri, 'target.internal', 443, async () => { dialCalled = true; }, 5000),
    /VMess tidak didukung|tidak didukung/i,
    'connectChain must reject vmess:// URIs'
  );
  assert.equal(dialCalled, false, 'connectChain must never dial when rejecting vmess://');

  // Verify full VMess AEAD duplex stream loopback (inbound server <-> client AEAD codec)
  let serverCtrl;
  const serverToClient = new ReadableStream({ start(c) { serverCtrl = c; } });
  let parsedServer = null;
  const clientToServer = new WritableStream({
    async write(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (!parsedServer) {
        parsedServer = await parseVmessAeadHeader(bytes, userTable);
        assert.equal(parsedServer.hasError, false, `Mock server parse failed: ${parsedServer.message}`);
        assert.equal(parsedServer.addressRemote, 'target.internal');
        assert.equal(parsedServer.portRemote, 443);
        const reply = await parsedServer.vmessCodec.encryptOut(enc.encode('ECHO:' + dec.decode(parsedServer.rawClientData)));
        serverCtrl.enqueue(concatBytes(parsedServer.responseHeader, reply));
      } else {
        const plain = await parsedServer.vmessCodec.decryptIn(bytes);
        const reply = await parsedServer.vmessCodec.encryptOut(enc.encode('ECHO:' + dec.decode(plain)));
        serverCtrl.enqueue(reply);
      }
    },
    close() { try { serverCtrl.close(); } catch {} },
  });

  const clientReq = await buildVmessAeadRequest({
    uuid: TEST_UUID,
    targetHost: 'target.internal',
    targetPort: 443,
    sec: VMESS_SEC.AES_128_GCM,
  });
  const writer = clientToServer.getWriter();
  const reader = serverToClient.getReader();

  await writer.write(concatBytes(clientReq.headerBytes, await clientReq.encryptOut(enc.encode('hello-vmess'))));
  const r1 = await reader.read();
  const body1 = await clientReq.verifyResponseHeader(r1.value);
  assert.equal(dec.decode(await clientReq.decryptIn(body1)), 'ECHO:hello-vmess');

  await writer.write(await clientReq.encryptOut(enc.encode('second-msg')));
  const r2 = await reader.read();
  assert.equal(dec.decode(await clientReq.decryptIn(r2.value)), 'ECHO:second-msg');
  await writer.close();
  console.log('PASS [7/7] VMess AEAD duplex stream loopback (inbound/tunnel) + connectChain(vmess://) rejection verified');
}

console.log('ALL 7 VMess AEAD unit tests PASSED.');
