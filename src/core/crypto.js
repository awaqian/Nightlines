/**
 * NIGHTLINES — Cryptographic & safe-decoding primitives (Cloudflare Workers 2026-11-26 native node:crypto + node:buffer).
 */

import { Buffer } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';

export const ENC = new TextEncoder();
export const DEC = new TextDecoder();
export const PBKDF2_DEFAULT_ITER = 10000;

export function safeDecodeURIComponent(str, fallback = '') {
  if (typeof str !== 'string') return fallback;
  try {
    return decodeURIComponent(str);
  } catch {
    return str || fallback;
  }
}

export function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Compute 56-character lowercase hex SHA-224 digest of a UTF-8 string (Trojan auth format)
 * via native OpenSSL/BoringSSL `node:crypto`.
 */
export function sha224Hex(input) {
  return createHash('sha224').update(String(input ?? ''), 'utf8').digest('hex');
}

export function sha256Hex(input) {
  return createHash('sha256').update(String(input ?? ''), 'utf8').digest('hex');
}

export function bytesToHex(bytes) {
  if (!bytes || !bytes.length) return '';
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

export function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const evenLen = clean.length & ~1;
  if (!evenLen) return new Uint8Array(0);
  return new Uint8Array(Buffer.from(clean.slice(0, evenLen), 'hex'));
}

/**
 * Constant-time string comparison using SHA-256 fixed-length digests + native `node:crypto`
 * `timingSafeEqual` so mismatched lengths never short-circuit or leak secret length.
 */
export function timingSafeEqualStr(a, b) {
  const h1 = createHash('sha256').update(String(a || ''), 'utf8').digest();
  const h2 = createHash('sha256').update(String(b || ''), 'utf8').digest();
  return timingSafeEqual(h1, h2);
}

export function randomUUID() {
  try {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {}
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function randomToken(len = 16) {
  const safeLen = Math.max(4, Math.min(64, Number(len) || 16));
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = new Uint8Array(safeLen);
  crypto.getRandomValues(b);
  let out = '';
  for (let i = 0; i < safeLen; i++) out += alphabet[b[i] % alphabet.length];
  return out;
}

export function randomStrongToken(byteLen = 24) {
  const safeBytes = Math.max(16, Math.min(48, Number(byteLen) || 24));
  const b = new Uint8Array(safeBytes);
  crypto.getRandomValues(b);
  return toBase64Url(b);
}

export function randomPassword(len = 14) {
  const safeLen = Math.max(6, Math.min(64, Number(len) || 14));
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const b = new Uint8Array(safeLen);
  crypto.getRandomValues(b);
  let out = '';
  for (let i = 0; i < safeLen; i++) out += alphabet[b[i] % alphabet.length];
  return out;
}

export function isValidUUID(uuid) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(uuid || '').trim());
}

/**
 * PBKDF2-SHA256 password hashing (10,000 iterations = ~1.2ms CPU, safely below
 * Cloudflare Workers Free Plan's 10ms per-request CPU limit & 100k WebCrypto ceiling).
 */
export async function hashPassword(password, saltHex = null, iterations = PBKDF2_DEFAULT_ITER) {
  const safeIter = Math.max(1000, Math.min(100000, Number(iterations) || PBKDF2_DEFAULT_ITER));
  const parsedSalt = saltHex ? hexToBytes(saltHex) : null;
  const salt = parsedSalt && parsedSalt.length >= 8 ? parsedSalt : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    ENC.encode(String(password ?? '')),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: safeIter, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return {
    salt: bytesToHex(salt),
    hash: bytesToHex(new Uint8Array(bits)),
    iter: safeIter,
  };
}

export async function verifyPassword(password, authRecord) {
  try {
    if (!authRecord || typeof authRecord !== 'object' || !authRecord.salt || !authRecord.hash) {
      return false;
    }
    const derived = await hashPassword(password, authRecord.salt, authRecord.iter || PBKDF2_DEFAULT_ITER);
    return timingSafeEqualStr(derived.hash, authRecord.hash);
  } catch {
    return false;
  }
}

function toBase64Url(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

function fromBase64Url(str) {
  return new Uint8Array(Buffer.from(String(str || ''), 'base64url'));
}

export function utf8ToBase64(str) {
  try {
    return Buffer.from(String(str ?? ''), 'utf8').toString('base64');
  } catch {
    return '';
  }
}

async function hmacSha256(dataStr, secretHex) {
  const keyBytes = hexToBytes(secretHex);
  if (!keyBytes.length) throw new Error('Empty HMAC secret');
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, ENC.encode(String(dataStr ?? '')));
  return toBase64Url(new Uint8Array(sig));
}

export async function signSession(payload, secretHex) {
  const body = toBase64Url(ENC.encode(JSON.stringify(payload || {})));
  const sig = await hmacSha256(body, secretHex);
  return `${body}.${sig}`;
}

export async function verifySession(token, secretHex, expectedVer = 1) {
  try {
    if (!token || !secretHex || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [body, sig] = parts;
    const expectedSig = await hmacSha256(body, secretHex);
    if (!timingSafeEqualStr(sig, expectedSig)) return null;
    const payload = safeJsonParse(DEC.decode(fromBase64Url(body)), null);
    if (!payload || typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;
    if (expectedVer && payload.ver !== expectedVer) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * At-rest encryption for the Cloudflare API token (cfApi.token) stored in KV/DO.
 * AES-256-GCM with a DETERMINISTIC IV derived from the key + plaintext
 * (HMAC-SHA256(key, 'nl-cfapi-iv-v1:' + token)[0:12]).
 *
 * Why deterministic: the persisted document is three-way merged (state-commit.js)
 * by exact JSON comparison — a random IV would make the ciphertext differ on
 * every save and bump configRevision forever. The IV is a function of the
 * plaintext, so the same token always encrypts identically and a different
 * token always uses a different IV (no GCM nonce reuse across plaintexts).
 * Deterministic encryption leaks only whether the token changed — acceptable
 * for a single stored credential. The key itself never leaves memory.
 *
 * Threat model (honest): this hides the token from plaintext exposure in the
 * stored document, KV/DO consoles, backups and state exports. It does NOT
 * protect against full-document compromise when the key is derived from the
 * instance auth.secret (same document) — for that, set a dedicated env key
 * (NL_CF_API_ENC_KEY) or migrate the token to a Cloudflare secret binding.
 */
export const CF_API_TOKEN_CIPHER_PREFIX = 'v1.';

function base64ToBytes(str) {
  const clean = String(str || '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return new Uint8Array(0);
  return new Uint8Array(Buffer.from(clean, 'base64'));
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

async function hmacSha256Bytes(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, dataBytes);
  return new Uint8Array(sig);
}

/**
 * Resolve the 32-byte encryption key for cfApi.token.
 * Precedence: env NL_CF_API_ENC_KEY (Base64 32-byte key, operator-managed) >
 * HKDF-SHA256 derived from the instance auth.secret (stable for the instance
 * lifetime) > null (no encryption possible yet — e.g. before first setup).
 * An invalid env key is ignored (derived key is used instead) and never
 * breaks load/save; a dedicated valid env key decouples the token from the
 * instance secret so a password/secret change cannot orphan the token.
 */
export async function resolveCfApiKeyBytes(env, authSecretHex) {
  const envKey = String(env?.NL_CF_API_ENC_KEY || '').trim();
  if (envKey) {
    const raw = base64ToBytes(envKey);
    if (raw.length === 32) return raw;
  }
  const secretBytes = hexToBytes(authSecretHex);
  if (secretBytes.length < 16) return null;
  const ikm = await crypto.subtle.importKey('raw', secretBytes, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: ENC.encode('nl-cfapi-enc-v1'), info: ENC.encode('cf-api-token') },
    ikm,
    256
  );
  return new Uint8Array(bits);
}

export function isEncryptedCfApiToken(value) {
  return typeof value === 'string' && value.startsWith(CF_API_TOKEN_CIPHER_PREFIX);
}

export async function encryptCfApiToken(token, keyBytes) {
  const plain = String(token ?? '');
  if (!plain || !keyBytes || keyBytes.length !== 32) return plain;
  const iv = (await hmacSha256Bytes(keyBytes, ENC.encode(`nl-cfapi-iv-v1:${plain}`))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, ENC.encode(plain));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return CF_API_TOKEN_CIPHER_PREFIX + bytesToBase64(out);
}

export async function decryptCfApiToken(enc, keyBytes) {
  if (!isEncryptedCfApiToken(enc)) throw new Error('Not an encrypted cfApi token');
  if (!keyBytes || keyBytes.length !== 32) throw new Error('No decryption key available');
  const raw = base64ToBytes(String(enc).slice(CF_API_TOKEN_CIPHER_PREFIX.length));
  if (raw.length < 12 + 16) throw new Error('Encrypted cfApi token too short');
  const iv = raw.slice(0, 12);
  const ct = raw.slice(12);
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return DEC.decode(pt);
}
