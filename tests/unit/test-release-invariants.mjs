import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_RELEASE_PUBLIC_KEY, resolveReleasePublicKey } from '../../src/core/update-guard.js';
import { decryptCfApiToken, encryptCfApiToken, resolveCfApiKeyBytes } from '../../src/core/crypto.js';

const VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
assert.equal(VERSION, '1.0.0', 'package.json version must be 1.0.0');

// 1. Bundle banner must match the current version (validateModule contract)
const bytes = fs.readFileSync('worker-single-file.js');
const firstLine = bytes.toString('utf8').split(/\r?\n/, 1)[0];
assert.equal(firstLine, `// NIGHTLINES v${VERSION} — Cloudflare Workers Standalone Edition`);
console.log('PASS [1/5] Bundle banner matches v1.0.0.');

// 2. Test private key purged from the working tree and git-ignored
assert.equal(fs.existsSync('tests/fixtures/revised/TEST-ONLY-keys.json'), false, 'TEST-ONLY-keys.json must not exist in the working tree');
assert.match(fs.readFileSync('.gitignore', 'utf8'), /tests\/fixtures\/revised\/TEST-ONLY-keys\.json/, '.gitignore must block the test key fixture');
console.log('PASS [2/5] Test private-key fixture removed from working tree and git-ignored.');

// 3. Official Ed25519 release key pinned by default
assert.match(DEFAULT_RELEASE_PUBLIC_KEY, /^[A-Za-z0-9+/]{43}=$/, 'Official release public key must be a pinned RAW 32-byte Base64 key');
assert.deepEqual(resolveReleasePublicKey({}), { publicKey: DEFAULT_RELEASE_PUBLIC_KEY, source: 'default', pinned: true });
console.log('PASS [3/5] Official Ed25519 release public key pinned as default (unsigned bundles rejected fail-closed).');

// 4. CI workflow + obfuscate config + build size gate present
const ci = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
for (const needle of ['actions/checkout@v5', 'actions/setup-node@v5', 'actions/setup-python@v6', 'fonttools[woff]', 'node-version: 24', 'npm ci', 'npm run lint', 'npm run types && npm run types:check', 'npm run build', 'javascript-obfuscator@4.1.1', 'node --check worker-single-file.js', 'node --check worker-single-file.obf.js', 'npm run test:all', 'npm audit --audit-level=high', '1048576']) {
  assert(ci.includes(needle), `ci.yml must contain: ${needle}`);
}
const obfCfg = JSON.parse(fs.readFileSync('config/obfuscate-config.json', 'utf8'));
assert.equal(obfCfg.seed, 218, 'Obfuscate config seed must be 218 (deterministic)');
for (const flag of ['controlFlowFlattening', 'deadCodeInjection', 'selfDefending', 'debugProtection', 'stringArray', 'splitStrings', 'transformObjectKeys', 'renameGlobals']) {
  assert.equal(obfCfg[flag], false, `Obfuscate config ${flag} must be false (safe options)`);
}
assert.equal(obfCfg.compact, true);
assert.equal(obfCfg.identifierNamesGenerator, 'mangled');
const buildSrc = fs.readFileSync('scripts/build.mjs', 'utf8');
assert(buildSrc.includes('1048576'), 'build.mjs must contain the 1 MiB size gate');
assert(buildSrc.includes('900000'), 'build.mjs must contain the 900,000 B warning threshold');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
assert.equal(pkg.overrides?.['cross-spawn'], '7.1.2', 'package.json overrides must pin cross-spawn 7.1.2 (GHSA-ghv9-86vm-4v8m)');
assert.equal(pkg.overrides?.['ws'], '^8.23.1', 'package.json overrides must force ws ^8.23.1 (GHSA-37g9-w4hg-h9qr)');
console.log('PASS [4/5] CI workflow (lint, types, build, obfuscate, test:all, audit, size gate), obfuscate config (seed 218, safe options), build.mjs size gate, and security overrides (cross-spawn 7.1.2, ws ^8.23.1) present.');

// 5. cfApi.token at-rest encryption smoke: derived-key round-trip
const key = await resolveCfApiKeyBytes({}, 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90');
const enc = await encryptCfApiToken('cf-v100-smoke-token', key);
assert(enc.startsWith('v1.'), 'Encrypted token must carry v1. prefix');
assert.equal(await decryptCfApiToken(enc, key), 'cf-v100-smoke-token');
console.log('PASS [5/5] cfApi.token AES-256-GCM at-rest encryption round-trip (derived key).');
