/**
 * NIGHTLINES v1.0.0 — VMess AEAD (alterId=0) Inbound & Tunnel Engine
 * Supports TCP & WebSocket, AES-128-GCM (WebCrypto) + native OpenSSL/BoringSSL
 * ChaCha20-Poly1305 / AES-128-ECB / MD5 (`node:crypto`), plus ChunkStream +
 * Shake128 Masking + GlobalPadding per v2fly/Xray AEAD specification.
 */

import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

const ENC = new TextEncoder();
const DEC = new TextDecoder();
const VMESS_MAGIC = ENC.encode('c48619fe-8f02-49e0-b9e9-edf763e17e21');
const KDF_SALT = ENC.encode('VMess AEAD KDF');

export const VMESS_SEC = {
  AUTO: 0,
  AES_128_GCM: 3,
  CHACHA20_POLY1305: 4,
  NONE: 5,
  ZERO: 6,
};

export function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) if (p) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    if (!p || !p.byteLength) continue;
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export function uuidToBytes(uuid) {
  const hex = String(uuid || '').replace(/-/g, '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('UUID tidak valid');
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

/* ------------------------------------------- Native node:crypto MD5 */
export function md5(input) {
  const msg = input instanceof Uint8Array ? input : ENC.encode(String(input || ''));
  return new Uint8Array(createHash('md5').update(msg).digest());
}

/* ----------------------------------------------------- CRC32 & FNV1a-32 */
const CRC32_TBL = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TBL[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/* ------------------------------------------- SHAKE128 (Keccak-f[1600]) */
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROTC = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
const KECCAK_PILN = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];
const MASK64 = 0xffffffffffffffffn;
const rotl64 = (x, s) => ((x << BigInt(s)) | (x >> BigInt(64 - s))) & MASK64;

function keccakF1600(st) {
  const bc = new BigUint64Array(5);
  for (let r = 0; r < 24; r++) {
    for (let i = 0; i < 5; i++) bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1);
      for (let j = 0; j < 25; j += 5) st[j + i] ^= t;
    }
    let t = st[1];
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i];
      const tmp = st[j];
      st[j] = rotl64(t, KECCAK_ROTC[i]);
      t = tmp;
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) st[j + i] ^= (~bc[(i + 1) % 5]) & bc[(i + 2) % 5];
    }
    st[0] ^= KECCAK_RC[r];
  }
}

export function createShake128Mask(seedBytes) {
  const rate = 168;
  const st = new BigUint64Array(25);
  const block = new Uint8Array(rate);
  let pos = 0;
  for (let i = 0; i < seedBytes.length; i++) {
    block[pos++] = seedBytes[i];
    if (pos === rate) {
      const dv = new DataView(block.buffer);
      for (let w = 0; w < 21; w++) st[w] ^= dv.getBigUint64(w * 8, true);
      keccakF1600(st);
      block.fill(0);
      pos = 0;
    }
  }
  block[pos] ^= 0x1f;
  block[rate - 1] ^= 0x80;
  const dv = new DataView(block.buffer);
  for (let w = 0; w < 21; w++) st[w] ^= dv.getBigUint64(w * 8, true);
  keccakF1600(st);

  let outBuf = new Uint8Array(rate);
  let outPos = rate;
  const refill = () => {
    const ov = new DataView(outBuf.buffer);
    for (let w = 0; w < 21; w++) ov.setBigUint64(w * 8, st[w], true);
    keccakF1600(st);
    outPos = 0;
  };
  return {
    nextUint16() {
      if (outPos + 2 > rate) {
        if (outPos === rate) {
          refill();
        } else {
          const hi = outBuf[outPos++];
          refill();
          const lo = outBuf[outPos++];
          return (hi << 8) | lo;
        }
      }
      const val = (outBuf[outPos] << 8) | outBuf[outPos + 1];
      outPos += 2;
      return val;
    },
  };
}

/* ---------------- Native node:crypto RFC 8439 ChaCha20-Poly1305 (~60x faster) */
export function chacha20Poly1305Encrypt(key32, nonce12, plaintext, aad = new Uint8Array(0)) {
  const cipher = createCipheriv('chacha20-poly1305', key32, nonce12, { authTagLength: 16 });
  if (aad && aad.byteLength) cipher.setAAD(aad);
  const part1 = cipher.update(plaintext);
  const part2 = cipher.final();
  const tag = cipher.getAuthTag();
  return concatBytes(part1, part2, tag);
}

export function chacha20Poly1305Decrypt(key32, nonce12, ciphertextAndTag, aad = new Uint8Array(0)) {
  if (ciphertextAndTag.length < 16) throw new Error('ChaCha20-Poly1305 ciphertext too short');
  const ct = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);
  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);
  try {
    const decipher = createDecipheriv('chacha20-poly1305', key32, nonce12, { authTagLength: 16 });
    if (aad && aad.byteLength) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const part1 = decipher.update(ct);
    const part2 = decipher.final();
    return concatBytes(part1, part2);
  } catch {
    throw new Error('ChaCha20-Poly1305 authentication failed');
  }
}

export function vmessChaChaKey(key16) {
  const k1 = md5(key16);
  const k2 = md5(k1);
  return concatBytes(k1, k2);
}

/* -------------------------------- WebCrypto AES-GCM + Native AES-128-ECB */
async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function makeRecursiveHmac(innerHash, keyBytes) {
  let kPromise = null;
  return async (data) => {
    if (!kPromise) {
      kPromise = (async () => {
        const k = keyBytes.length > 64 ? await innerHash(keyBytes) : keyBytes;
        const ipad = new Uint8Array(64).fill(0x36);
        const opad = new Uint8Array(64).fill(0x5c);
        for (let i = 0; i < k.length; i++) {
          ipad[i] ^= k[i];
          opad[i] ^= k[i];
        }
        return { ipad, opad };
      })();
    }
    const { ipad, opad } = await kPromise;
    const inner = await innerHash(concatBytes(ipad, data));
    return innerHash(concatBytes(opad, inner));
  };
}

let vmessKdfCalls = 0;

export async function vmessKDF(key, paths = []) {
  vmessKdfCalls++;
  let fn = makeRecursiveHmac(sha256, KDF_SALT);
  for (const p of paths) {
    fn = makeRecursiveHmac(fn, typeof p === 'string' ? ENC.encode(p) : p);
  }
  return fn(key);
}

export function vmessCmdKey(uuid) {
  return md5(concatBytes(uuidToBytes(uuid), VMESS_MAGIC));
}

export async function aes128EcbEncrypt(key16, block16) {
  const cipher = createCipheriv('aes-128-ecb', key16, null);
  cipher.setAutoPadding(false);
  return concatBytes(cipher.update(block16), cipher.final());
}

export async function aes128EcbDecrypt(key16, block16) {
  const decipher = createDecipheriv('aes-128-ecb', key16, null);
  decipher.setAutoPadding(false);
  return concatBytes(decipher.update(block16), decipher.final());
}

async function aesGcmEncrypt(keyBytes, nonce12, plaintext, aad) {
  const ck = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  const params = aad && aad.length ? { name: 'AES-GCM', iv: nonce12, additionalData: aad } : { name: 'AES-GCM', iv: nonce12 };
  return new Uint8Array(await crypto.subtle.encrypt(params, ck, plaintext));
}

async function aesGcmDecrypt(keyBytes, nonce12, ciphertext, aad) {
  const ck = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  const params = aad && aad.length ? { name: 'AES-GCM', iv: nonce12, additionalData: aad } : { name: 'AES-GCM', iv: nonce12 };
  return new Uint8Array(await crypto.subtle.decrypt(params, ck, ciphertext));
}

/* ------------------------------------------- VMess AEAD Inbound Handling */
export async function buildVmessUserTable(users) {
  const entries = [];
  for (const u of users) {
    if (!u || !u.uuid) continue;
    try {
      const cmdKey = vmessCmdKey(u.uuid);
      const authKey = (await vmessKDF(cmdKey, ['AES Auth ID Encryption'])).subarray(0, 16);
      entries.push({ user: u, cmdKey, authKey });
    } catch {
      /* skip invalid uuid */
    }
  }
  return entries;
}

let vmessTableCache = null;
let vmessTablePending = null;
let vmessTableCacheHits = 0;
let vmessTableCacheMisses = 0;

function buildVmessCacheKey(users, configRevision) {
  const rev = configRevision === undefined || configRevision === null ? '' : String(configRevision);
  const uuids = [];
  for (const u of users) {
    if (!u || !u.uuid) continue;
    uuids.push(String(u.uuid).trim().toLowerCase());
  }
  return `${rev}|${uuids.join(',')}`;
}

function hydrateVmessTable(users, derivedKeys) {
  const byUuid = new Map();
  for (const u of users) {
    if (!u || !u.uuid) continue;
    const uuid = String(u.uuid).trim().toLowerCase();
    if (!byUuid.has(uuid)) byUuid.set(uuid, u);
  }
  const entries = [];
  for (const dk of derivedKeys) {
    const user = byUuid.get(dk.uuid);
    if (user) entries.push({ user, cmdKey: dk.cmdKey, authKey: dk.authKey });
  }
  return entries;
}

export function clearVmessUserTableCache() {
  vmessTableCache = null;
  vmessTablePending = null;
}

export function getVmessUserTableCacheStats() {
  return {
    kdfCalls: vmessKdfCalls,
    cacheHits: vmessTableCacheHits,
    cacheMisses: vmessTableCacheMisses,
    cachedKey: vmessTableCache ? vmessTableCache.key : '',
  };
}

export async function getMemoizedVmessUserTable(users, configRevision) {
  if (!Array.isArray(users) || users.length === 0) return [];
  const key = buildVmessCacheKey(users, configRevision);
  if (vmessTableCache && vmessTableCache.key === key) {
    vmessTableCacheHits++;
    return hydrateVmessTable(users, vmessTableCache.keys);
  }
  if (vmessTablePending && vmessTablePending.key === key) {
    vmessTableCacheHits++;
    const derivedKeys = await vmessTablePending.promise;
    return hydrateVmessTable(users, derivedKeys);
  }
  vmessTableCacheMisses++;
  const promise = (async () => {
    const built = await buildVmessUserTable(users);
    const derivedKeys = built.map((e) => ({
      uuid: String(e.user.uuid).trim().toLowerCase(),
      cmdKey: e.cmdKey,
      authKey: e.authKey,
    }));
    vmessTableCache = { key, keys: derivedKeys };
    return derivedKeys;
  })();
  vmessTablePending = { key, promise };
  try {
    const derivedKeys = await promise;
    return hydrateVmessTable(users, derivedKeys);
  } finally {
    if (vmessTablePending && vmessTablePending.promise === promise) {
      vmessTablePending = null;
    }
  }
}

function formatIPv6(slice16) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((slice16[i] << 8) | slice16[i + 1]).toString(16));
  return groups.join(':');
}

function makeChunkNonce(count, iv16) {
  const nonce = new Uint8Array(12);
  nonce[0] = (count >> 8) & 0xff;
  nonce[1] = count & 0xff;
  nonce.set(iv16.subarray(2, 12), 2);
  return nonce;
}

export function createVmessBodyCodec({ key16, iv16, sec, opt }) {
  const useMask = Boolean(opt & 0x04);
  const useGlobalPad = Boolean(opt & 0x08);
  const useChunkStream = Boolean(opt & 0x01);
  const shakeIn = useMask || useGlobalPad ? createShake128Mask(iv16) : null;
  const isGcm = sec === VMESS_SEC.AES_128_GCM || sec === VMESS_SEC.AUTO;
  const isChaCha = sec === VMESS_SEC.CHACHA20_POLY1305;
  const isNone = sec === VMESS_SEC.NONE || sec === VMESS_SEC.ZERO;
  const chachaKey = isChaCha ? vmessChaChaKey(key16) : null;
  let aesKeyPromise = null;
  const getAesKey = () => {
    if (!aesKeyPromise) aesKeyPromise = crypto.subtle.importKey('raw', key16, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return aesKeyPromise;
  };
  let count = 0;
  let rxBuf = new Uint8Array(0);

  return {
    async decryptChunk(incoming) {
      if (!incoming || !incoming.length) return new Uint8Array(0);
      if (!useChunkStream || sec === VMESS_SEC.ZERO) return incoming;
      rxBuf = rxBuf.length ? concatBytes(rxBuf, incoming) : incoming;
      const outputs = [];
      while (rxBuf.length >= 2) {
        let padLen = 0;
        let size = (rxBuf[0] << 8) | rxBuf[1];
        // Peek pad/mask only once we have enough bytes? No — we must know size first, so cache current frame meta!
        if (this._pendingSize === undefined) {
          if (useGlobalPad && shakeIn) padLen = shakeIn.nextUint16() % 64;
          if (useMask && shakeIn) size ^= shakeIn.nextUint16();
          this._pendingSize = size;
          this._pendingPad = padLen;
        } else {
          size = this._pendingSize;
          padLen = this._pendingPad;
        }
        if (rxBuf.length < 2 + size) break;
        const body = rxBuf.subarray(2, 2 + size);
        rxBuf = rxBuf.subarray(2 + size);
        this._pendingSize = undefined;
        this._pendingPad = 0;
        const encLen = size - padLen;
        if (encLen <= 0) continue;
        const encPart = body.subarray(0, encLen);
        if (isNone) {
          if (encPart.length > 0) outputs.push(encPart);
          continue;
        }
        if (encPart.length < 16) throw new Error('VMess chunk too short');
        const nonce = makeChunkNonce(count++, iv16);
        let plain;
        if (isGcm) {
          const ck = await getAesKey();
          plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, ck, encPart));
        } else if (isChaCha) {
          plain = chacha20Poly1305Decrypt(chachaKey, nonce, encPart);
        } else {
          throw new Error('Unsupported VMess cipher: ' + sec);
        }
        if (plain.length > 0) outputs.push(plain);
      }
      return outputs.length ? concatBytes(...outputs) : new Uint8Array(0);
    },
    async encryptChunk(plain) {
      if (!plain || !plain.length) return new Uint8Array(0);
      if (!useChunkStream || sec === VMESS_SEC.ZERO) return plain;
      const MAX_CHUNK = 16300;
      const frames = [];
      for (let off = 0; off < plain.length; off += MAX_CHUNK) {
        const part = plain.subarray(off, Math.min(off + MAX_CHUNK, plain.length));
        let payload;
        if (isNone) {
          payload = part;
        } else {
          const nonce = makeChunkNonce(count++, iv16);
          if (isGcm) {
            const ck = await getAesKey();
            payload = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, ck, part));
          } else if (isChaCha) {
            payload = chacha20Poly1305Encrypt(chachaKey, nonce, part);
          } else {
            throw new Error('Unsupported VMess cipher: ' + sec);
          }
        }
        const padLen = useGlobalPad && shakeIn ? shakeIn.nextUint16() % 64 : 0;
        const totalLen = payload.length + padLen;
        const maskedLen = useMask && shakeIn ? (totalLen ^ shakeIn.nextUint16()) & 0xffff : totalLen;
        const frame = new Uint8Array(2 + totalLen);
        frame[0] = (maskedLen >> 8) & 0xff;
        frame[1] = maskedLen & 0xff;
        frame.set(payload, 2);
        if (padLen > 0) crypto.getRandomValues(frame.subarray(2 + payload.length));
        frames.push(frame);
      }
      return concatBytes(...frames);
    },
  };
}

export async function parseVmessAeadHeader(bytes, vmessUsers) {
  if (!vmessUsers || !vmessUsers.length) return { hasError: true, message: 'vmess disabled' };
  if (!bytes || bytes.byteLength < 42) return { hasError: true, message: 'frame too short' };

  const authID = bytes.subarray(0, 16);
  const nowSec = Math.floor(Date.now() / 1000);
  let matched = null;

  for (const entry of vmessUsers) {
    try {
      const dec = await aes128EcbDecrypt(entry.authKey, authID);
      const dv = new DataView(dec.buffer, dec.byteOffset, 16);
      const expectedCrc = dv.getUint32(12, false);
      if (crc32(dec.subarray(0, 12)) !== expectedCrc) continue;
      const ts = Number(dv.getBigInt64(0, false));
      if (Math.abs(ts - nowSec) > 120) continue;
      matched = entry;
      break;
    } catch {
      /* try next user */
    }
  }
  if (!matched) return { hasError: true, message: 'invalid vmess auth' };

  const encLen = bytes.subarray(16, 34);
  const connNonce = bytes.subarray(34, 42);
  const lenKey = (await vmessKDF(matched.cmdKey, ['VMess Header AEAD Key_Length', authID, connNonce])).subarray(0, 16);
  const lenNonce = (await vmessKDF(matched.cmdKey, ['VMess Header AEAD Nonce_Length', authID, connNonce])).subarray(0, 12);

  let hdrLenBytes;
  try {
    hdrLenBytes = await aesGcmDecrypt(lenKey, lenNonce, encLen, authID);
  } catch {
    return { hasError: true, message: 'invalid vmess header length' };
  }
  const hdrLen = (hdrLenBytes[0] << 8) | hdrLenBytes[1];
  if (hdrLen < 42 || hdrLen > 2048) return { hasError: true, message: 'invalid vmess header size' };
  if (bytes.byteLength < 42 + hdrLen + 16) return { hasError: true, message: 'truncated vmess header' };

  const hdrKey = (await vmessKDF(matched.cmdKey, ['VMess Header AEAD Key', authID, connNonce])).subarray(0, 16);
  const hdrNonce = (await vmessKDF(matched.cmdKey, ['VMess Header AEAD Nonce', authID, connNonce])).subarray(0, 12);
  let hdr;
  try {
    hdr = await aesGcmDecrypt(hdrKey, hdrNonce, bytes.subarray(42, 42 + hdrLen + 16), authID);
  } catch {
    return { hasError: true, message: 'invalid vmess header' };
  }

  if (hdr.length < 42 || hdr[0] !== 1) return { hasError: true, message: 'unsupported vmess version' };
  const fnvActual = fnv1a32(hdr.subarray(0, hdr.length - 4));
  const fnvExpected = new DataView(hdr.buffer, hdr.byteOffset, hdr.length).getUint32(hdr.length - 4, false);
  if (fnvActual !== fnvExpected) return { hasError: true, message: 'vmess header checksum mismatch' };

  const bodyIV = hdr.subarray(1, 17).slice();
  const bodyKey = hdr.subarray(17, 33).slice();
  const respV = hdr[33];
  const opt = hdr[34];
  const sec = hdr[35] & 0x0f;
  const cmd = hdr[37];
  if (cmd !== 1 && cmd !== 2) return { hasError: true, message: 'unsupported vmess command' };
  const isUDP = cmd === 2;
  const portRemote = (hdr[38] << 8) | hdr[39];
  if (portRemote < 1 || portRemote > 65535) return { hasError: true, message: 'invalid vmess port' };

  const atyp = hdr[40];
  let addressRemote = '';
  if (atyp === 1) {
    if (hdr.length < 45) return { hasError: true, message: 'truncated vmess ipv4' };
    addressRemote = `${hdr[41]}.${hdr[42]}.${hdr[43]}.${hdr[44]}`;
  } else if (atyp === 2) {
    if (hdr.length < 42) return { hasError: true, message: 'truncated vmess domain len' };
    const dLen = hdr[41];
    if (hdr.length < 42 + dLen) return { hasError: true, message: 'truncated vmess domain' };
    addressRemote = DEC.decode(hdr.subarray(42, 42 + dLen));
  } else if (atyp === 3) {
    if (hdr.length < 57) return { hasError: true, message: 'truncated vmess ipv6' };
    addressRemote = `[${formatIPv6(hdr.subarray(41, 57))}]`;
  } else {
    return { hasError: true, message: 'invalid vmess atyp' };
  }

  // Build AEAD response header (encrypted length + encrypted 4-byte response)
  const respKey = (await sha256(bodyKey)).subarray(0, 16);
  const respIV = (await sha256(bodyIV)).subarray(0, 16);
  const respLenKey = (await vmessKDF(respKey, ['AEAD Resp Header Len Key'])).subarray(0, 16);
  const respLenNonce = (await vmessKDF(respIV, ['AEAD Resp Header Len IV'])).subarray(0, 12);
  const respHdrKey = (await vmessKDF(respKey, ['AEAD Resp Header Key'])).subarray(0, 16);
  const respHdrNonce = (await vmessKDF(respIV, ['AEAD Resp Header IV'])).subarray(0, 12);
  const encRespLen = await aesGcmEncrypt(respLenKey, respLenNonce, new Uint8Array([0, 4]));
  const encRespHdr = await aesGcmEncrypt(respHdrKey, respHdrNonce, new Uint8Array([respV, 0, 0, 0]));
  const responseHeader = concatBytes(encRespLen, encRespHdr);

  const reqCodec = createVmessBodyCodec({ key16: bodyKey, iv16: bodyIV, sec, opt });
  const respCodec = createVmessBodyCodec({ key16: respKey, iv16: respIV, sec, opt });

  const trailing = bytes.subarray(42 + hdrLen + 16);
  const rawClientData = trailing.length ? await reqCodec.decryptChunk(trailing) : new Uint8Array(0);

  return {
    hasError: false,
    protocol: 'vmess',
    user: matched.user,
    addressRemote,
    portRemote,
    rawClientData,
    responseHeader,
    isUDP,
    vmessCodec: {
      decryptIn: (chunk) => reqCodec.decryptChunk(chunk),
      encryptOut: (chunk) => respCodec.encryptChunk(chunk),
    },
  };
}

/* ------------------------------------------- VMess AEAD Outbound Builder */
export function parseVmessUri(uri) {
  const raw = String(uri || '').trim();
  if (!raw.toLowerCase().startsWith('vmess://')) throw new Error('Format link vmess:// tidak valid');
  const b64 = raw.slice(8).trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64 + '==='.slice((b64.length + 3) % 4);
  const cfg = JSON.parse(DEC.decode(Uint8Array.from(atob(pad), (c) => c.charCodeAt(0))));
  if (!cfg || !cfg.add || !cfg.port || !cfg.id) throw new Error('Konfigurasi VMess tidak lengkap (add/port/id wajib)');
  const secStr = String(cfg.scy || cfg.security || 'aes-128-gcm').toLowerCase();
  const sec = secStr === 'chacha20-poly1305'
    ? VMESS_SEC.CHACHA20_POLY1305
    : secStr === 'none'
      ? VMESS_SEC.NONE
      : VMESS_SEC.AES_128_GCM;
  return {
    host: String(cfg.add).trim(),
    port: Number(cfg.port),
    uuid: String(cfg.id).trim(),
    aid: Number(cfg.aid || 0),
    name: String(cfg.ps || '').trim(),
    net: String(cfg.net || 'tcp').toLowerCase(),
    tls: String(cfg.tls || '').toLowerCase() === 'tls',
    sni: String(cfg.sni || cfg.host || cfg.add).trim(),
    wsHost: String(cfg.host || cfg.add).trim(),
    wsPath: String(cfg.path || '/').trim() || '/',
    fp: String(cfg.fp || '').trim(),
    alpn: String(cfg.alpn || '').trim(),
    sec,
  };
}

export async function buildVmessAeadRequest({ uuid, targetHost, targetPort, sec = VMESS_SEC.AES_128_GCM, isUDP = false }) {
  const cmdKey = vmessCmdKey(uuid);
  const authKey = (await vmessKDF(cmdKey, ['AES Auth ID Encryption'])).subarray(0, 16);

  const authPlain = new Uint8Array(16);
  const adv = new DataView(authPlain.buffer);
  adv.setBigInt64(0, BigInt(Math.floor(Date.now() / 1000)), false);
  crypto.getRandomValues(authPlain.subarray(8, 12));
  adv.setUint32(12, crc32(authPlain.subarray(0, 12)), false);
  const authID = await aes128EcbEncrypt(authKey, authPlain);

  const bodyIV = crypto.getRandomValues(new Uint8Array(16));
  const bodyKey = crypto.getRandomValues(new Uint8Array(16));
  const respV = crypto.getRandomValues(new Uint8Array(1))[0];
  const opt = 0x01; // Standard AEAD ChunkStream
  const padLen = crypto.getRandomValues(new Uint8Array(1))[0] & 0x0f;
  const padding = crypto.getRandomValues(new Uint8Array(padLen));

  const cleanHost = String(targetHost || '').replace(/^\[|\]$/g, '');
  let atyp, addrBytes;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(cleanHost)) {
    atyp = 1;
    addrBytes = Uint8Array.from(cleanHost.split('.').map(Number));
  } else if (cleanHost.includes(':')) {
    atyp = 3;
    const canonical = new URL('http://[' + cleanHost + ']/').hostname.slice(1, -1);
    const sides = canonical.split('::');
    const left = sides[0] ? sides[0].split(':') : [];
    const right = sides[1] ? sides[1].split(':') : [];
    const words = sides.length === 2 ? left.concat(Array(8 - left.length - right.length).fill('0'), right) : left;
    addrBytes = new Uint8Array(16);
    words.forEach((w, i) => {
      const n = parseInt(w, 16);
      addrBytes[i * 2] = n >> 8;
      addrBytes[i * 2 + 1] = n & 255;
    });
  } else {
    atyp = 2;
    const enc = ENC.encode(cleanHost);
    addrBytes = concatBytes(new Uint8Array([enc.length]), enc);
  }

  const hdrBody = concatBytes(
    new Uint8Array([1]),
    bodyIV,
    bodyKey,
    new Uint8Array([respV, opt, (padLen << 4) | (sec & 0x0f), 0, isUDP ? 2 : 1, (targetPort >> 8) & 0xff, targetPort & 0xff, atyp]),
    addrBytes,
    padding
  );
  const fnv = new Uint8Array(4);
  new DataView(fnv.buffer).setUint32(0, fnv1a32(hdrBody), false);
  const hdrPlain = concatBytes(hdrBody, fnv);

  const connNonce = crypto.getRandomValues(new Uint8Array(8));
  const lenKey = (await vmessKDF(cmdKey, ['VMess Header AEAD Key_Length', authID, connNonce])).subarray(0, 16);
  const lenNonce = (await vmessKDF(cmdKey, ['VMess Header AEAD Nonce_Length', authID, connNonce])).subarray(0, 12);
  const hdrKey = (await vmessKDF(cmdKey, ['VMess Header AEAD Key', authID, connNonce])).subarray(0, 16);
  const hdrNonce = (await vmessKDF(cmdKey, ['VMess Header AEAD Nonce', authID, connNonce])).subarray(0, 12);

  const encLen = await aesGcmEncrypt(lenKey, lenNonce, new Uint8Array([(hdrPlain.length >> 8) & 0xff, hdrPlain.length & 0xff]), authID);
  const encHdr = await aesGcmEncrypt(hdrKey, hdrNonce, hdrPlain, authID);

  const respKey = (await sha256(bodyKey)).subarray(0, 16);
  const respIV = (await sha256(bodyIV)).subarray(0, 16);
  const respLenKey = (await vmessKDF(respKey, ['AEAD Resp Header Len Key'])).subarray(0, 16);
  const respLenNonce = (await vmessKDF(respIV, ['AEAD Resp Header Len IV'])).subarray(0, 12);
  const respHdrKey = (await vmessKDF(respKey, ['AEAD Resp Header Key'])).subarray(0, 16);
  const respHdrNonce = (await vmessKDF(respIV, ['AEAD Resp Header IV'])).subarray(0, 12);

  const encCodec = createVmessBodyCodec({ key16: bodyKey, iv16: bodyIV, sec, opt });
  const decCodec = createVmessBodyCodec({ key16: respKey, iv16: respIV, sec, opt });

  return {
    headerBytes: concatBytes(authID, encLen, connNonce, encHdr),
    respV,
    async verifyResponseHeader(buf) {
      if (buf.length < 18) return null;
      const lenPlain = await aesGcmDecrypt(respLenKey, respLenNonce, buf.subarray(0, 18));
      const rLen = (lenPlain[0] << 8) | lenPlain[1];
      if (buf.length < 18 + rLen + 16) return null;
      const rHdr = await aesGcmDecrypt(respHdrKey, respHdrNonce, buf.subarray(18, 18 + rLen + 16));
      if (rHdr[0] !== respV) throw new Error('VMess response verification mismatch');
      return buf.subarray(18 + rLen + 16);
    },
    encryptOut: (chunk) => encCodec.encryptChunk(chunk),
    decryptIn: (chunk) => decCodec.decryptChunk(chunk),
  };
}
