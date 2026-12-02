/**
 * NIGHTLINES v1.0.0 — Cloudflare Workers 2026-11-26 Compatibility, Native Node.js & Request.signal Tests
 *
 * Verifies:
 *   1. Request.signal propagation cancels in-flight upstream DoH fetch on client disconnect.
 *   2. Request.signal already-aborted short-circuits probeOutboundEndpoint immediately.
 *   3. Native `node:crypto` & `node:buffer` primitives (SHA-224, MD5, RFC 8439 ChaCha20-Poly1305,
 *      AES-128-ECB, constant-time SHA-256 `timingSafeEqualStr`, Hex/Base64Url/UTF-8 Base64).
 *   4. Wrangler configs align on 2026-11-26, KV-only default, explicit `upload_source_maps = false`,
 *      and generated `worker-configuration.d.ts` matches `wrangler.toml` (`wrangler types --check`).
 *   5. Self-updater preserves/injects `nodejs_compat` only for legacy `< 2026-08-04` Workers.
 *   6. Built `worker-single-file.js` complies with `new_module_registry` (pure ESM, clean `node:*`
 *      external imports, zero CJS `require()`, `< 1 MiB`, `/favicon.ico` + `/panel` native `node:zlib` unpack).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  bytesToHex,
  hexToBytes,
  sha224Hex,
  signSession,
  timingSafeEqualStr,
  utf8ToBase64,
  verifySession,
} from '../../src/core/crypto.js';
import { handlePrivateDoH, probeOutboundEndpoint } from '../../src/core/protocols.js';
import {
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  md5,
} from '../../src/core/vmess.js';

const origFetch = globalThis.fetch;

try {
  // 1. Request.signal abort propagation on handlePrivateDoH (GET ?name=example.com)
  let capturedSignal = null;
  let abortedUpstream = false;
  globalThis.fetch = (url, init = {}) =>
    new Promise((resolve, reject) => {
      capturedSignal = init.signal;
      assert(capturedSignal, 'Upstream DoH fetch must receive an AbortSignal');
      if (capturedSignal.aborted) {
        abortedUpstream = true;
        return reject(new Error('Aborted'));
      }
      capturedSignal.addEventListener(
        'abort',
        () => {
          abortedUpstream = true;
          reject(new Error('Upstream aborted on client disconnect'));
        },
        { once: true }
      );
    });

  const clientCtrl = new AbortController();
  const req = new Request('https://panel.example/dns-query/tok?name=example.com&type=A', {
    signal: clientCtrl.signal,
  });
  const pending = handlePrivateDoH(req, 'https://1.1.1.1/dns-query');
  await new Promise((r) => setTimeout(r, 15));
  clientCtrl.abort('client-disconnected');
  const res = await pending;
  assert.equal(abortedUpstream, true, 'Aborting request.signal must abort the upstream DoH fetch');
  assert.equal(res.status, 502);
  console.log('PASS [1/6] handlePrivateDoH propagates Request.signal abort to upstream fetch');

  // 2. Request.signal already-aborted short-circuits probeOutboundEndpoint
  const preAborted = new AbortController();
  preAborted.abort();
  const probeRes = await probeOutboundEndpoint('1.1.1.1:443', preAborted.signal);
  assert.equal(probeRes.ok, false);
  assert.match(probeRes.error, /dibatalkan/i);
  console.log('PASS [2/6] probeOutboundEndpoint honors pre-aborted Request.signal');

  // 3. Native node:crypto & node:buffer NIST/RFC test vectors & constant-time comparison
  assert.equal(sha224Hex('abc'), '23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7');
  assert.equal(bytesToHex(md5('abc')), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(timingSafeEqualStr('secret-token-123', 'secret-token-123'), true);
  assert.equal(timingSafeEqualStr('secret-token-123', 'secret-token-124'), false);
  assert.equal(timingSafeEqualStr('short', 'much-longer-secret-string'), false);
  assert.equal(timingSafeEqualStr('', ''), true);
  assert.equal(bytesToHex(hexToBytes('deadBEEF01')), 'deadbeef01');
  assert.equal(utf8ToBase64('NIGHTLINES ✓'), 'TklHSFRMSU5FUyDinJM=');

  const k32 = new Uint8Array(32).fill(0x11);
  const n12 = new Uint8Array(12).fill(0x22);
  const aad = new TextEncoder().encode('nightlines-aad');
  const msg = new TextEncoder().encode('ChaCha20-Poly1305 native OpenSSL round-trip');
  const sealed = chacha20Poly1305Encrypt(k32, n12, msg, aad);
  assert.deepEqual(chacha20Poly1305Decrypt(k32, n12, sealed, aad), msg);
  const tampered = sealed.slice();
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => chacha20Poly1305Decrypt(k32, n12, tampered, aad), /authentication failed/i);

  const k16 = new Uint8Array(16).fill(0x33);
  const blk16 = new Uint8Array(16).fill(0x44);
  const ecbCt = await aes128EcbEncrypt(k16, blk16);
  assert.equal(ecbCt.byteLength, 16);
  assert.deepEqual(await aes128EcbDecrypt(k16, ecbCt), blk16);

  const secretHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const sessToken = await signSession({ sub: 'admin', ver: 1, exp: Date.now() + 60_000 }, secretHex);
  const verified = await verifySession(sessToken, secretHex, 1);
  assert.equal(verified?.sub, 'admin');
  console.log('PASS [3/6] Native node:crypto & node:buffer vectors (SHA-224, MD5, ChaCha20-Poly1305, AES-128-ECB, timingSafeEqual, session)');

  // 4. Compatibility date, KV-only, source-map privacy & wrangler types alignment
  for (const cfg of ['wrangler.toml', 'config/wrangler.central.toml', 'config/wrangler.installer.toml']) {
    const text = fs.readFileSync(cfg, 'utf8');
    assert(
      text.includes('compatibility_date = "2026-11-26"'),
      `${cfg} must declare compatibility_date = "2026-11-26"`
    );
  }
  const mainWrangler = fs.readFileSync('wrangler.toml', 'utf8');
  assert(!/\[\[(d1_databases|r2_buckets|durable_objects|queues)/i.test(mainWrangler), 'wrangler.toml must not add new bindings beyond KV');
  assert(/^\s*upload_source_maps\s*=\s*false\b/m.test(mainWrangler), 'wrangler.toml must explicitly set upload_source_maps = false');
  const installerSrc = fs.readFileSync('src/installer/installer.js', 'utf8');
  assert(!installerSrc.includes("'2026-04-01'"), 'src/installer.js must not leave stale 2026-04-01 compatibility_date');
  assert(installerSrc.includes("compatibility_date:'2026-11-26'"), 'src/installer.js must target 2026-11-26');
  assert(fs.existsSync('worker-configuration.d.ts'), 'worker-configuration.d.ts must be generated via wrangler types');
  execFileSync('node_modules/.bin/wrangler', ['types', '--check'], { stdio: ['ignore', 'pipe', 'pipe'] });
  console.log('PASS [4/6] wrangler configs (2026-11-26, KV-only, upload_source_maps=false) & wrangler types --check OK');

  // 5. Self-updater smart nodejs_compat guard for pre-2026-08-04 Workers
  const workerSrc = fs.readFileSync('src/core/worker.js', 'utf8');
  assert(
    workerSrc.includes("compatDate < '2026-08-04'") && workerSrc.includes("'no_nodejs_compat'"),
    'src/worker.js self-updater must guard nodejs_compat for legacy (< 2026-08-04) Workers'
  );
  console.log('PASS [5/6] Self-updater smart nodejs_compat guard verified for legacy Workers');

  // 6. Built worker-single-file.js ESM / new_module_registry / native node:* imports & <1 MiB check
  const bundleBuf = fs.readFileSync('worker-single-file.js');
  assert(bundleBuf.byteLength < 1_048_576, `worker-single-file.js exceeds 1 MiB: ${bundleBuf.byteLength} B`);
  const bundleText = bundleBuf.toString('utf8');
  assert(!/\brequire\s*\(/.test(bundleText), 'worker-single-file.js must not contain CJS require()');
  for (const modSpec of ['"node:crypto"', '"node:buffer"', '"node:zlib"']) {
    assert(bundleText.includes(modSpec), `worker-single-file.js must import native ${modSpec}`);
  }
  const mod = await import(pathToFileURL(fs.realpathSync('worker-single-file.js')).href + `?t=${Date.now()}`);
  assert.equal(typeof mod.default?.fetch, 'function', 'worker-single-file.js must export default.fetch');
  assert.equal(typeof mod.NightlinesCoordinator, 'function', 'worker-single-file.js must export NightlinesCoordinator');
  const fav = await mod.default.fetch(new Request('https://example.com/favicon.ico'), {}, {});
  assert.equal(fav.status, 200);
  assert((fav.headers.get('content-type') || '').includes('image/svg+xml'));
  const panel = await mod.default.fetch(new Request('https://example.com/panel'), {}, {});
  assert.equal(panel.status, 200);
  assert((await panel.text()).includes('NIGHTLINES'), '/panel must unpack gzipped UI via native node:zlib gunzipSync');
  console.log(`PASS [6/6] worker-single-file.js ESM + native node:{crypto,buffer,zlib} + <1 MiB verified (${bundleBuf.byteLength} B)`);
} finally {
  globalThis.fetch = origFetch;
}
