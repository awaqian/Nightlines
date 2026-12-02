import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { fetchLatestBundle, sha256 } from '../../src/core/releases.js';
import {
  DEFAULT_RELEASE_PUBLIC_KEY,
  resolveReleasePublicKey,
  verifyReleaseSignature,
  verifyUpdate,
} from '../../src/core/update-guard.js';
import worker from '../../src/core/worker.js';

const VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const original = globalThis.fetch;
const bytes = fs.readFileSync('worker-single-file.js');
const hash = await sha256(bytes);
let mode = 'ok';
let requests = [];

globalThis.fetch = async (url, options = {}) => {
  requests.push(url);
  assert(!options.headers?.authorization, 'CF token must never be sent to GitHub');
  assert.equal(options.credentials, 'omit');
  const u = new URL(url);
  assert.equal(u.hostname, 'raw.githubusercontent.com');
  if (mode === 'rate') return new Response('', { status: 403 });
  if (mode === 'html') return new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  if (mode === 'oversize') return new Response(bytes, { status: 200, headers: { 'content-length': String(9 * 1024 * 1024) } });
  if (mode === 'bad-header') return new Response('console.log("hi");\nexport default { fetch(){} };\n' + ' '.repeat(1200));
  if (mode === 'drifted-banner') {
    return new Response(
      `// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition (Primary Chain: SOCKS4/SOCKS5/HTTPS Anti-Leak + MLBB Gaming)\n` +
      'export default { fetch(){} };\n' + ' '.repeat(1200)
    );
  }
  return new Response(bytes, { status: 200, headers: { 'content-type': 'application/javascript' } });
};

try {
  // 0. Guard: built worker-single-file.js line 1 MUST match validateModule exact banner contract
  const firstLine = bytes.toString('utf8').split(/\r?\n/, 1)[0];
  const expectedBanner = `// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition`;
  assert.equal(
    firstLine,
    expectedBanner,
    `worker-single-file.js line 1 drifted from official validateModule banner: got ${JSON.stringify(firstLine)}`
  );
  assert.match(
    firstLine,
    /^\/\/ NIGHTLINES v(\d+\.\d+\.\d+(?:-[\w.-]+)?) — Cloudflare Workers Standalone Edition$/,
    'worker-single-file.js banner must satisfy validateModule regex'
  );

  // 1. Official installer downloader guards
  const result = await fetchLatestBundle();
  assert.equal(result.version, VERSION);
  assert.equal(result.sha256, hash);
  assert.equal(result.ref, 'main');
  assert.equal(result.verifiedHash, false);

  for (const [m, pattern] of [
    ['rate', /403/],
    ['html', /HTML/],
    ['oversize', /batas yang diizinkan/],
    ['bad-header', /Header dan versi/],
    ['drifted-banner', /Header dan versi/],
  ]) {
    mode = m;
    requests = [];
    await assert.rejects(fetchLatestBundle(), pattern);
    assert.equal(requests.length, 1);
  }
  console.log('PASS [1/4] Official downloader: direct main bundle download, exact banner guard, version/module validation, HTML/oversize/rate/drifted-banner guards, and no credential disclosure.');

  // 2. Ed25519 keypin resolution & fail-closed validation
  const kp1 = generateKeyPairSync('ed25519');
  const kp2 = generateKeyPairSync('ed25519');
  const pub1B64 = kp1.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const pub2B64 = kp2.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');

  assert.equal(typeof DEFAULT_RELEASE_PUBLIC_KEY, 'string');
  assert.match(DEFAULT_RELEASE_PUBLIC_KEY, /^[A-Za-z0-9+/]{43}=$/, 'Official release public key must be pinned by default (RAW 32-byte Base64)');
  assert.deepEqual(resolveReleasePublicKey({}), { publicKey: DEFAULT_RELEASE_PUBLIC_KEY, source: 'default', pinned: true });
  assert.deepEqual(resolveReleasePublicKey({}, ''), { publicKey: '', source: 'none', pinned: false });
  assert.deepEqual(resolveReleasePublicKey({}, pub1B64), { publicKey: pub1B64, source: 'default', pinned: true });
  assert.deepEqual(resolveReleasePublicKey({ NL_RELEASE_PUBLIC_KEY: pub2B64 }, pub1B64), {
    publicKey: pub2B64,
    source: 'env',
    pinned: true,
  });
  assert.throws(() => resolveReleasePublicKey({ NL_RELEASE_PUBLIC_KEY: 'not-valid-b64!' }), /Invalid public key Base64/);
  assert.throws(() => resolveReleasePublicKey({ NL_RELEASE_PUBLIC_KEY: Buffer.alloc(16).toString('base64') }), /Invalid Ed25519 public key length/);
  console.log('PASS [2/4] Pinned release public key resolution (none / default / env override / malformed fail-closed).');

  // 3. Unit verification of verifyUpdate() & verifyReleaseSignature()
  const sampleBundle =
    '// NIGHTLINES v9.9.9 — Cloudflare Workers Standalone Edition\n' +
    '// NIGHTLINES-HEALTH: /health\n' +
    'export default { async fetch() { return new Response("ok"); } };\n';
  const sampleHash = createHash('sha256').update(sampleBundle, 'utf8').digest('hex');
  const validSig = sign(null, Buffer.from(sampleBundle, 'utf8'), kp1.privateKey).toString('base64');
  const wrongKeySig = sign(null, Buffer.from(sampleBundle, 'utf8'), kp2.privateKey).toString('base64');

  // 3a. Pinned key + missing signature MUST reject even if expectedHash and approvedHash match
  await assert.rejects(
    verifyUpdate(sampleBundle, {
      currentVersion: VERSION,
      targetVersion: '9.9.9',
      publicKey: pub1B64,
      expectedHash: sampleHash,
      approvedHash: sampleHash,
    }),
    /Pinned release key requires a detached Ed25519 signature/
  );

  // 3b. Pinned key + wrong-key signature or tampered bundle MUST reject
  await assert.rejects(
    verifyUpdate(sampleBundle, {
      currentVersion: VERSION,
      targetVersion: '9.9.9',
      publicKey: pub1B64,
      signature: wrongKeySig,
    }),
    /Release signature mismatch/
  );
  await assert.rejects(
    verifyReleaseSignature(sampleBundle + '// tampered', pub1B64, validSig),
    /Release signature mismatch/
  );

  // 3c. Pinned key + valid Ed25519 signature MUST pass
  const sigPass = await verifyUpdate(sampleBundle, {
    currentVersion: VERSION,
    targetVersion: '9.9.9',
    publicKey: pub1B64,
    signature: validSig,
  });
  assert.equal(sigPass.version, '9.9.9');
  assert.equal(sigPass.sha256, sampleHash);
  assert.equal(sigPass.verifiedSignature, true);
  assert.equal(sigPass.needsConfirmation, false);

  // 3d. Unpinned user: unsigned + unhashed bundle MUST NEVER auto-apply silently (needsConfirmation=true)
  const unpinnedNeedsConfirm = await verifyUpdate(sampleBundle, {
    currentVersion: VERSION,
    targetVersion: '9.9.9',
    approvedHash: '   ',
  });
  assert.equal(unpinnedNeedsConfirm.needsConfirmation, true, 'Unsigned/unhashed bundle must require explicit confirmation');
  assert.equal(unpinnedNeedsConfirm.verifiedSignature, false);
  assert.equal(unpinnedNeedsConfirm.verifiedHash, false);

  // 3e. Unpinned user with explicit matching approvedHash succeeds (existing UX preserved)
  const unpinnedApproved = await verifyUpdate(sampleBundle, {
    currentVersion: VERSION,
    targetVersion: '9.9.9',
    approvedHash: sampleHash,
  });
  assert.equal(unpinnedApproved.needsConfirmation, false);
  assert.equal(unpinnedApproved.sha256, sampleHash);
  console.log('PASS [3/4] Update guard: pinned key rejects unsigned/tampered, accepts valid Ed25519 sig, and unpinned unsigned bundles require explicit confirmation.');

  // 4. End-to-end Worker /api/update/apply verification (default-pinned unsigned reject, pinned-signed pass)
  const kvMap = new Map();
  const mockKV = {
    async get(k, type) {
      const v = kvMap.get(k);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) { kvMap.set(k, String(v)); },
    async delete(k) { kvMap.delete(k); },
    async list() { return { keys: [...kvMap.keys()].map((name) => ({ name })) }; },
  };
  const currentLiveBundle =
    `// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition\n` +
    '// NIGHTLINES-HEALTH: /health\nexport default { fetch() {} };\n';

  let includeSigAsset = false;
  let includeHashAsset = false;
  let cfUploads = 0;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/repos/awaqian/Nightlines/releases/latest')) {
      const assets = [
        { name: 'worker-single-file.js', browser_download_url: 'https://github.com/awaqian/Nightlines/releases/download/v9.9.9/worker-single-file.js' },
      ];
      if (includeHashAsset) {
        assets.push({ name: 'worker-single-file.js.sha256', browser_download_url: 'https://github.com/awaqian/Nightlines/releases/download/v9.9.9/worker-single-file.js.sha256' });
      }
      if (includeSigAsset) {
        assets.push({ name: 'worker-single-file.js.sig', browser_download_url: 'https://github.com/awaqian/Nightlines/releases/download/v9.9.9/worker-single-file.js.sig' });
      }
      return Response.json({ tag_name: 'v9.9.9', html_url: 'https://github.com/awaqian/Nightlines/releases/tag/v9.9.9', assets });
    }
    if (url.endsWith('/main/package.json')) {
      return new Response('', { status: 404 });
    }
    if (url.endsWith('/worker-single-file.js')) {
      return new Response(sampleBundle, { status: 200, headers: { 'content-type': 'application/javascript' } });
    }
    if (url.endsWith('/worker-single-file.js.sha256')) {
      return new Response(`${sampleHash}  worker-single-file.js\n`, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url.endsWith('/worker-single-file.js.sig')) {
      return new Response(validSig + '\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url.includes('/client/v4/accounts') && !url.includes('/workers/')) {
      return Response.json({ success: true, result: [{ id: 'acc_test_123', name: 'Test Account' }] });
    }
    if (url.endsWith('/workers/scripts/nl-test/settings')) {
      return Response.json({
        success: true,
        result: { compatibility_date: '2026-11-26', bindings: [{ type: 'kv_namespace', name: 'KV', namespace_id: 'kv_123' }] },
      });
    }
    if (url.endsWith('/workers/scripts/nl-test')) {
      if ((init.method || 'GET').toUpperCase() === 'PUT') {
        cfUploads++;
        return Response.json({ success: true, result: { id: 'nl-test' } });
      }
      return new Response(currentLiveBundle, { status: 200, headers: { 'content-type': 'application/javascript' } });
    }
    throw new Error(`Unexpected mock URL: ${url}`);
  };

  // Setup admin session once
  const setupRes = await worker.fetch(
    new Request('https://panel.example.com/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://panel.example.com' },
      body: JSON.stringify({ password: 'ReleaseGuardPassword26!', firstUserName: 'RelTester' }),
    }),
    { KV: mockKV },
    { waitUntil() {} }
  );
  assert.equal(setupRes.status, 200);
  const cookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];

  const callApply = (envExtra = {}, bodyExtra = {}) =>
    worker.fetch(
      new Request('https://panel.example.com/api/update/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://panel.example.com', cookie },
        body: JSON.stringify({ token: 'cf-demo-token', accountId: 'acc_test_123', scriptName: 'nl-test', ...bodyExtra }),
      }),
      { KV: mockKV, ...envExtra },
      { waitUntil() {} }
    );

  // 4a. Pinned key + NO signature asset -> MUST reject (HTTP 400, 0 CF uploads)
  includeSigAsset = false;
  includeHashAsset = true;
  cfUploads = 0;
  const rReject = await callApply({ NL_RELEASE_PUBLIC_KEY: pub1B64 });
  assert.equal(rReject.status, 400, 'Pinned key without signature must return 400');
  const jReject = await rReject.json();
  assert.equal(jReject.ok, false);
  assert.match(jReject.error, /signature/i);
  assert.equal(cfUploads, 0, 'Must never upload unsigned bundle when key is pinned');

  // 4b. Default-pinned official key + NO hash/sig -> MUST reject (HTTP 400, 0 CF uploads)
  // (Since v1.0.0 the official key is pinned by default, so an unsigned bundle is
  // rejected outright instead of merely asking for confirmation.)
  includeSigAsset = false;
  includeHashAsset = false;
  cfUploads = 0;
  const rConfirm = await callApply({});
  assert.equal(rConfirm.status, 400, 'Default-pinned key without signature must return 400');
  const jConfirm = await rConfirm.json();
  assert.equal(jConfirm.ok, false);
  assert.match(jConfirm.error, /signature/i);
  assert.equal(cfUploads, 0, 'Must never upload unsigned bundle when the official key is pinned by default');

  // 4c. Pinned key + VALID Ed25519 signature -> MUST succeed and upload
  includeSigAsset = true;
  includeHashAsset = false;
  cfUploads = 0;
  const rSigned = await callApply({ NL_RELEASE_PUBLIC_KEY: pub1B64 });
  assert.equal(rSigned.status, 200);
  const jSigned = await rSigned.json();
  assert.equal(jSigned.ok, true);
  assert.equal(jSigned.updated, true);
  assert.equal(jSigned.verifiedSignature, true);
  assert.equal(cfUploads, 1, 'Valid Ed25519 signed bundle must deploy cleanly');
  console.log('PASS [4/4] End-to-end /api/update/apply: rejects unsigned when pinned (0 uploads), rejects unsigned under the default-pinned official key (0 uploads), deploys valid Ed25519 signed bundle.');
} finally {
  globalThis.fetch = original;
}
