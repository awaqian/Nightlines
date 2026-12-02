#!/usr/bin/env node
/**
 * NIGHTLINES — Offline Ed25519 Release Keypair Generator.
 *
 * Generates an Ed25519 private PEM (0600) strictly outside the git repository
 * and prints the RAW 32-byte Base64 public key for pinning via `NL_RELEASE_PUBLIC_KEY`
 * or `DEFAULT_RELEASE_PUBLIC_KEY` in `src/update-guard.js`.
 *
 * NEVER commit, upload, or store the private key inside this repository, KV, or wrangler.toml.
 *
 * Usage:
 *   node tools/gen-release-key.mjs /secure/path/ed25519-private.pem
 */

import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [outArg] = process.argv.slice(2);

if (!outArg || outArg === '-h' || outArg === '--help') {
  console.log(
    'Usage: node tools/gen-release-key.mjs /secure/path/ed25519-private.pem\n' +
      'Generates an offline Ed25519 keypair. Private key MUST be stored outside this git repo.'
  );
  process.exit(outArg ? 0 : 1);
}

const outPath = path.resolve(outArg);
const rel = path.relative(repoRoot, outPath);
if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
  throw Error(
    `Refusing to write private key inside repository (${outPath}). ` +
      'Choose a secure path outside the git tree (e.g. ~/.nightlines-keys/ed25519-private.pem).'
  );
}
if (fs.existsSync(outPath)) {
  throw Error(`File already exists: ${outPath} (refusing to overwrite existing private key).`);
}

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const rawPubBase64 = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');

fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
fs.writeFileSync(outPath, privatePem, { mode: 0o600 });

console.log(`Private key written (mode 0600, KEEP OFFLINE, NEVER COMMIT): ${outPath}`);
console.log(`RAW 32-byte Ed25519 Public Key (Base64):\n${rawPubBase64}`);
console.log('\nNext steps:');
console.log('  1. Sign release artifact offline:');
console.log(`     node tools/sign-release.mjs worker-single-file.js "${outPath}"`);
console.log('  2. Pin public key at runtime (Cloudflare Workers secret / env var):');
console.log('     npx wrangler secret put NL_RELEASE_PUBLIC_KEY');
console.log('     (or set DEFAULT_RELEASE_PUBLIC_KEY in src/update-guard.js for a custom build)');
