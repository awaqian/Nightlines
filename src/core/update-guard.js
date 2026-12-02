import { DEC, ENC } from './crypto.js';
import { sha256 } from './releases.js';

/**
 * Build-time pinned release signing public key (RAW 32-byte Ed25519, Base64).
 * Official release keypair generated offline 2026-12-02 with
 * `node tools/gen-release-key.mjs` — the private key is held by the operator
 * (NEVER in this repo) and every release from v1.0.0 onward must be signed
 * with it (`node tools/sign-release.mjs worker-single-file.js <private.pem>`).
 * With a default key pinned, unsigned bundles are rejected fail-closed;
 * operators can override at runtime via `NL_RELEASE_PUBLIC_KEY`
 * (runtime env takes precedence). NEVER commit any private key.
 */
export const DEFAULT_RELEASE_PUBLIC_KEY = 'z5ZUCboIVK4xEn0Y07XlIbX1OJ1pMEHwXE5vraZV5EM=';

function decodeBase64Exact(s, expectedBytes, label = 'signature/key') {
  const clean = String(s || '').trim();
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw Error(`Invalid ${label} Base64`);
  }
  const b = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  if (b.length !== expectedBytes) {
    throw Error(`Invalid Ed25519 ${label} length`);
  }
  return b;
}

export function resolveReleasePublicKey(env = {}, defaultKey = DEFAULT_RELEASE_PUBLIC_KEY) {
  const envKey = String(env?.NL_RELEASE_PUBLIC_KEY || '').trim();
  const pinnedDefault = String(defaultKey || '').trim();
  const publicKey = envKey || pinnedDefault;
  if (!publicKey) {
    return { publicKey: '', source: 'none', pinned: false };
  }
  // Fail closed immediately if a pinned key is malformed
  decodeBase64Exact(publicKey, 32, 'public key');
  return {
    publicKey,
    source: envKey ? 'env' : 'default',
    pinned: true,
  };
}

export function repository(env = {}) {
  const repo = env.NL_GH_REPO || 'awaqian/Nightlines';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes('..')) {
    throw Error('Invalid NL_GH_REPO');
  }
  return repo;
}

export function bundleVersion(code) {
  const m = code.match(/^\/\/ NIGHTLINES v(\d+\.\d+\.\d+) — Cloudflare Workers Standalone Edition/);
  if (
    !m ||
    !/\bexport\s*(?:default\b|\{[^}]{0,2000}\bdefault\b[^}]*\})/.test(code.slice(-7000)) ||
    !/\/health|NIGHTLINES-HEALTH/.test(code)
  ) {
    throw Error('Bundle header, health capability or module export missing');
  }
  return m[1];
}

export function compareVersion(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

export async function verifyReleaseSignature(code, publicKey, signature) {
  const rawKey = decodeBase64Exact(publicKey, 32, 'public key');
  const rawSig = decodeBase64Exact(signature, 64, 'signature');
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'Ed25519' }, false, ['verify']);
  const ok = await crypto.subtle.verify('Ed25519', key, rawSig, ENC.encode(code));
  if (!ok) throw Error('Release signature mismatch');
  return true;
}

export async function verifyUpdate(
  code,
  {
    currentVersion,
    targetVersion,
    expectedHash = '',
    approvedHash = '',
    force = false,
    signatureVerified = false,
    publicKey = '',
    signature = '',
    requireSignature = false,
  } = {}
) {
  const version = bundleVersion(code);
  const hash = await sha256(ENC.encode(code));
  if (targetVersion && version !== targetVersion) {
    throw Error('Downloaded version does not match selected release');
  }
  if (compareVersion(version, currentVersion) <= 0 && !force) {
    throw Error('Equal/older version requires explicit force');
  }

  const cleanExpected = String(expectedHash || '').trim();
  const cleanApproved = String(approvedHash || '').trim();
  if (cleanExpected && !/^[a-f0-9]{64}$/i.test(cleanExpected)) {
    throw Error('Invalid expected SHA-256');
  }
  if (cleanExpected && hash !== cleanExpected.toLowerCase()) {
    throw Error('Release SHA-256 mismatch');
  }
  if (cleanApproved && !/^[a-f0-9]{64}$/i.test(cleanApproved)) {
    throw Error('Invalid approved SHA-256');
  }
  if (cleanApproved && hash !== cleanApproved.toLowerCase()) {
    throw Error('Bundle changed after approval');
  }

  const pinnedKey = String(publicKey || '').trim();
  const sigRequired = Boolean(pinnedKey || requireSignature);
  let verifiedSig = signatureVerified === true;
  if (pinnedKey && !verifiedSig) {
    const cleanSig = String(signature || '').trim();
    if (!cleanSig) {
      throw Error('Pinned release key requires a detached Ed25519 signature');
    }
    verifiedSig = await verifyReleaseSignature(code, pinnedKey, cleanSig);
  }
  if (sigRequired && !verifiedSig) {
    throw Error('Pinned release key requires a verified Ed25519 signature');
  }

  // Unsigned bundles without a verified checksum or explicit user hash approval NEVER auto-apply silently.
  const needsConfirmation = !verifiedSig && !cleanExpected && !cleanApproved;
  return {
    version,
    sha256: hash,
    needsConfirmation,
    verifiedHash: Boolean(cleanExpected),
    verifiedSignature: verifiedSig,
  };
}

export async function fetchUpdateText(url, env = {}, max = 8 * 1024 * 1024) {
  let current = new URL(url);
  const local = [env.NL_GH_RAW_BASE, env.NL_GH_API_BASE, env.NL_CF_API_BASE]
    .filter(Boolean)
    .map((x) => new URL(x).origin);
  for (let i = 0; i < 4; i++) {
    if (current.protocol !== 'https:' && !(current.hostname === '127.0.0.1' && local.includes(current.origin))) {
      throw Error('Unsafe update URL');
    }
    if (
      ![
        'github.com',
        'raw.githubusercontent.com',
        'release-assets.githubusercontent.com',
        'objects.githubusercontent.com',
        'api.cloudflare.com',
      ].includes(current.hostname) &&
      !local.includes(current.origin)
    ) {
      throw Error('Untrusted update host');
    }
    const r = await fetch(current, {
      redirect: 'manual',
      credentials: 'omit',
      headers: { accept: 'application/javascript, text/plain' },
      signal: AbortSignal.timeout(25000),
    });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      current = new URL(r.headers.get('location'), current);
      continue;
    }
    if (!r.ok) throw Error('Download HTTP ' + r.status);
    if (/text\/html/i.test(r.headers.get('content-type') || '')) throw Error('Unexpected HTML');
    const reader = r.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (;;) {
        const n = await reader.read();
        if (n.done) break;
        length += n.value.length;
        if (length > max) {
          await reader.cancel();
          throw Error('Bundle too large');
        }
        chunks.push(n.value);
      }
    } finally {
      reader.releaseLock();
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const c of chunks) {
      data.set(c, offset);
      offset += c.length;
    }
    return DEC.decode(data);
  }
  throw Error('Too many redirects');
}

export async function saveLastGood(kv, code) {
  if (!kv?.put || !kv?.get) throw Error('KV backup storage required');
  const version = bundleVersion(code);
  const hash = await sha256(ENC.encode(code));
  const key = 'nl:lastgood:' + version;
  const item = { version, code, sha256: hash, at: Date.now() };
  await kv.put(key, JSON.stringify(item));
  const existing = JSON.parse((await kv.get('nl:lastgood:index', 'text')) || '[]');
  const next = [{ key, version, sha256: hash, at: item.at }, ...existing.filter((x) => x.key !== key)].slice(0, 2);
  await kv.put('nl:lastgood:index', JSON.stringify(next));
  for (const old of existing) {
    if (!next.some((x) => x.key === old.key)) await kv.delete(old.key);
  }
  return item;
}

export async function readLastGood(kv) {
  const list = JSON.parse((await kv.get('nl:lastgood:index', 'text')) || '[]');
  if (!list.length) throw Error('No previous bundle is backed up');
  const item = JSON.parse((await kv.get(list[0].key, 'text')) || 'null');
  if (!item || (await sha256(ENC.encode(item.code))) !== item.sha256) {
    throw Error('Rollback backup is missing/corrupt');
  }
  bundleVersion(item.code);
  return item;
}

export async function downloadCurrentBundle(url, headers) {
  const r = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw Error('Cannot back up deployed bundle: HTTP ' + r.status);
  const type = r.headers.get('content-type') || '';
  let code;
  if (type.includes('multipart/form-data')) {
    const form = await r.formData();
    const metaValue = form.get('metadata');
    let main = 'worker.js';
    if (metaValue) {
      const meta = JSON.parse(typeof metaValue === 'string' ? metaValue : await metaValue.text());
      main = meta.main_module || main;
    }
    const files = [...form.entries()].filter(([k, v]) => k !== 'metadata' && typeof v !== 'string');
    if (files.length !== 1) throw Error('Only standalone Worker rollback is supported');
    const file = form.get(main) || files[0][1];
    code = typeof file === 'string' ? file : await file.text();
  } else {
    code = await r.text();
  }
  if (code.length > 8 * 1024 * 1024) throw Error('Backup bundle too large');
  bundleVersion(code);
  return code;
}
