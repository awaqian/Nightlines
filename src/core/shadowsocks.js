/**
 * NIGHTLINES — Shadowsocks SIP003 over WebSocket (aes-128-gcm AEAD + none).
 * Uses native Cloudflare Workers node:crypto (MD5 EVP_BytesToKey) and Web Crypto (HKDF-SHA1 + AES-128-GCM).
 */

import { createHash } from 'node:crypto';
import { DEC, ENC, timingSafeEqualStr } from './crypto.js';
import { enrichUserView, recordTraffic } from './storage.js';

export const SS_ALLOWED_METHODS = Object.freeze(['aes-128-gcm', 'none']);
const SS_SALT_LEN = 16;
const SS_TAG_LEN = 16;
const SS_MAX_CHUNK = 0x3fff; // 16383 bytes per SIP003 AEAD spec
const SS_MAX_BUFFER_BYTES = 256 * 1024;
const SS_SUBKEY_INFO = ENC.encode('ss-subkey');

export function evpBytesToKeyMd5(password, keyLen = 16) {
  const pw = typeof password === 'string' ? ENC.encode(password) : password;
  const out = new Uint8Array(keyLen);
  let filled = 0;
  let prev = null;
  while (filled < keyLen) {
    const h = createHash('md5');
    if (prev) h.update(prev);
    h.update(pw);
    prev = new Uint8Array(h.digest());
    const take = Math.min(prev.byteLength, keyLen - filled);
    out.set(prev.subarray(0, take), filled);
    filled += take;
  }
  return out;
}

export async function deriveShadowsocksSubkey(masterKey, salt) {
  const baseKey = await crypto.subtle.importKey('raw', masterKey, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-1', salt, info: SS_SUBKEY_INFO },
    baseKey,
    { name: 'AES-GCM', length: 128 },
    false,
    ['encrypt', 'decrypt']
  );
}

export function incrementNonceLE(nonce) {
  for (let i = 0; i < nonce.length; i++) {
    nonce[i] = (nonce[i] + 1) & 0xff;
    if (nonce[i] !== 0) break;
  }
}

export function parseSocksAddressHeader(bytes) {
  if (!bytes || bytes.byteLength < 4) return { hasError: true, message: 'truncated ss header' };
  const atyp = bytes[0];
  let offset = 1;
  let addressRemote = '';

  if (atyp === 1) {
    if (bytes.byteLength < 7) return { hasError: true, message: 'truncated ss header' };
    addressRemote = `${bytes[1]}.${bytes[2]}.${bytes[3]}.${bytes[4]}`;
    offset = 5;
  } else if (atyp === 3) {
    const domainLen = bytes[1];
    if (!domainLen || bytes.byteLength < 2 + domainLen + 2) {
      return { hasError: true, message: 'truncated ss header' };
    }
    addressRemote = DEC.decode(bytes.subarray(2, 2 + domainLen));
    offset = 2 + domainLen;
  } else if (atyp === 4) {
    if (bytes.byteLength < 19) return { hasError: true, message: 'truncated ss header' };
    const segs = [];
    for (let i = 0; i < 8; i++) {
      segs.push(((bytes[1 + i * 2] << 8) | bytes[2 + i * 2]).toString(16));
    }
    addressRemote = segs.join(':');
    offset = 17;
  } else {
    return { hasError: true, message: `unsupported ss atyp ${atyp}` };
  }

  const portRemote = (bytes[offset] << 8) | bytes[offset + 1];
  if (!portRemote || !addressRemote) return { hasError: true, message: 'invalid ss target' };
  return {
    hasError: false,
    addressRemote,
    portRemote,
    payloadOffset: offset + 2,
  };
}

export function createShadowsocksAeadCodec(password) {
  const masterKey = evpBytesToKeyMd5(password, 16);
  let decKey = null;
  let encKey = null;
  const decNonce = new Uint8Array(12);
  const encNonce = new Uint8Array(12);
  let decBuf = new Uint8Array(0);
  let pendingLen = -1;
  let sentSalt = false;

  const appendBuf = (chunk) => {
    if (!chunk || chunk.byteLength === 0) return;
    if (decBuf.byteLength + chunk.byteLength > SS_MAX_BUFFER_BYTES) {
      throw new Error('ss buffer overflow');
    }
    if (decBuf.byteLength === 0) {
      decBuf = new Uint8Array(chunk);
      return;
    }
    const merged = new Uint8Array(decBuf.byteLength + chunk.byteLength);
    merged.set(decBuf, 0);
    merged.set(chunk, decBuf.byteLength);
    decBuf = merged;
  };

  return {
    async decryptIn(chunk) {
      appendBuf(chunk);
      if (!decKey) {
        if (decBuf.byteLength < SS_SALT_LEN) return new Uint8Array(0);
        const salt = decBuf.slice(0, SS_SALT_LEN);
        decBuf = decBuf.subarray(SS_SALT_LEN);
        decKey = await deriveShadowsocksSubkey(masterKey, salt);
      }

      const outParts = [];
      let outTotal = 0;
      while (true) {
        if (pendingLen < 0) {
          if (decBuf.byteLength < 2 + SS_TAG_LEN) break;
          const encLen = decBuf.subarray(0, 2 + SS_TAG_LEN);
          const plainLen = new Uint8Array(
            await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decNonce }, decKey, encLen)
          );
          incrementNonceLE(decNonce);
          pendingLen = ((plainLen[0] << 8) | plainLen[1]) & SS_MAX_CHUNK;
          decBuf = decBuf.subarray(2 + SS_TAG_LEN);
        }
        if (decBuf.byteLength < pendingLen + SS_TAG_LEN) break;
        const encPayload = decBuf.subarray(0, pendingLen + SS_TAG_LEN);
        const plainPayload = new Uint8Array(
          await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decNonce }, decKey, encPayload)
        );
        incrementNonceLE(decNonce);
        decBuf = decBuf.subarray(pendingLen + SS_TAG_LEN);
        pendingLen = -1;
        outParts.push(plainPayload);
        outTotal += plainPayload.byteLength;
      }

      if (outParts.length === 0) return new Uint8Array(0);
      if (outParts.length === 1) return outParts[0];
      const merged = new Uint8Array(outTotal);
      let pos = 0;
      for (const p of outParts) {
        merged.set(p, pos);
        pos += p.byteLength;
      }
      return merged;
    },

    async encryptOut(plainBytes) {
      if (!plainBytes || plainBytes.byteLength === 0) return new Uint8Array(0);
      const parts = [];
      let total = 0;

      if (!sentSalt) {
        const salt = crypto.getRandomValues(new Uint8Array(SS_SALT_LEN));
        encKey = await deriveShadowsocksSubkey(masterKey, salt);
        parts.push(salt);
        total += salt.byteLength;
        sentSalt = true;
      }

      for (let off = 0; off < plainBytes.byteLength; off += SS_MAX_CHUNK) {
        const slice = plainBytes.subarray(off, Math.min(off + SS_MAX_CHUNK, plainBytes.byteLength));
        const lenBytes = new Uint8Array([(slice.byteLength >> 8) & 0x3f, slice.byteLength & 0xff]);
        const encLen = new Uint8Array(
          await crypto.subtle.encrypt({ name: 'AES-GCM', iv: encNonce }, encKey, lenBytes)
        );
        incrementNonceLE(encNonce);
        const encPayload = new Uint8Array(
          await crypto.subtle.encrypt({ name: 'AES-GCM', iv: encNonce }, encKey, slice)
        );
        incrementNonceLE(encNonce);
        parts.push(encLen, encPayload);
        total += encLen.byteLength + encPayload.byteLength;
      }

      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    },
  };
}

export function parseShadowsocksRoute(pathname, configuredPath = '/ss') {
  let base = String(configuredPath || '/ss').trim().split('?')[0];
  if (!base || base === '/' || !base.startsWith('/')) base = '/ss';
  base = base.replace(/\/+$/, '');
  const raw = String(pathname || '');
  if (raw === base || raw === `${base}/`) {
    return { matched: true, token: '' };
  }
  if (!raw.startsWith(`${base}/`)) return { matched: false, token: '' };
  const token = raw.slice(base.length + 1).split('/')[0].trim();
  return { matched: Boolean(token), token };
}

function findActiveSsUser(runtime, token) {
  if (!token || !Array.isArray(runtime?.users)) return null;
  for (const u of runtime.users) {
    if (!u || u.revoked) continue;
    const matchToken =
      (u.subToken && timingSafeEqualStr(u.subToken, token)) ||
      (u.uuid && timingSafeEqualStr(u.uuid, token));
    if (matchToken && enrichUserView(u).status === 'active') return u;
  }
  return null;
}

export async function handleTunnelShadowsocks(request, env, ctx, runtime, deps) {
  const settings = runtime?.settings || {};
  if (settings.enableShadowsocks !== true || settings.killSwitch) {
    return new Response('Shadowsocks disabled', { status: 403 });
  }

  const url = new URL(request.url);
  const route = parseShadowsocksRoute(url.pathname, settings.ssPath || '/ss');
  const method = SS_ALLOWED_METHODS.includes(settings.ssMethod) ? settings.ssMethod : 'aes-128-gcm';
  const matchedUser = findActiveSsUser(runtime, route.token);
  if (!matchedUser) {
    return new Response('Forbidden Shadowsocks token', { status: 403 });
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const { startTcpSession, safeCloseWS, safeCloseSocket, safeWriteSocket, makeReadableWS, toBytes, extractPathProxyOverride } = deps;
  const pathProxy = extractPathProxyOverride(url);
  const earlyDataHeader = request.headers.get('sec-websocket-protocol') || '';

  const codec = method === 'aes-128-gcm' ? createShadowsocksAeadCodec(matchedUser.uuid || matchedUser.subToken) : null;
  const remote = {
    socket: null,
    dead: false,
    confirmed: false,
    canFallback: false,
    replayChunks: [],
    replayBytes: 0,
    pendingQueue: [],
    pendingBytes: 0,
  };

  let headerDone = false;
  let preBuf = new Uint8Array(0);
  let upBytes = 0;
  let downBytes = 0;
  let flushed = false;

  const flushUsage = () => {
    if (flushed) return;
    flushed = true;
    if (upBytes > 0 || downBytes > 0) {
      recordTraffic(env, ctx, matchedUser, upBytes, downBytes);
    }
  };

  const readable = makeReadableWS(server, earlyDataHeader);
  const pump = readable
    .pipeTo(
      new WritableStream({
        async write(chunk) {
          if (remote.dead) return;
          const raw = await toBytes(chunk);
          if (!raw || raw.byteLength === 0) return;

          const plain = codec ? await codec.decryptIn(raw) : raw;
          if (!plain || plain.byteLength === 0) return;

          if (headerDone) {
            upBytes += plain.byteLength;
            if (remote.socket) {
              await safeWriteSocket(remote.socket, plain);
            } else if (remote.pendingBytes + plain.byteLength <= 128 * 1024) {
              remote.pendingQueue.push(plain);
              remote.pendingBytes += plain.byteLength;
            }
            return;
          }

          if (preBuf.byteLength + plain.byteLength > 8192) {
            throw new Error('ss header too large');
          }
          const combined = new Uint8Array(preBuf.byteLength + plain.byteLength);
          combined.set(preBuf, 0);
          combined.set(plain, preBuf.byteLength);
          preBuf = combined;

          const parsed = parseSocksAddressHeader(preBuf);
          if (parsed.hasError) {
            if (parsed.message === 'truncated ss header') return;
            throw new Error(parsed.message);
          }

          headerDone = true;
          const initialPayload = preBuf.subarray(parsed.payloadOffset);
          preBuf = new Uint8Array(0);

          if (initialPayload.byteLength > 0) {
            upBytes += initialPayload.byteLength;
            remote.pendingQueue.push(initialPayload);
            remote.pendingBytes += initialPayload.byteLength;
          }

          const sessionPromise = startTcpSession({
            remote,
            addressRemote: parsed.addressRemote,
            portRemote: parsed.portRemote,
            ws: server,
            responseHeader: null,
            settings,
            pathProxy,
            vmessCodec: codec,
            env,
            ctx,
            transport: 'ss-ws',
            onDownBytes: (n) => { downBytes += n; },
            onClose: flushUsage,
            onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
          });
          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(sessionPromise.catch(() => {}));
          } else {
            sessionPromise.catch(() => {});
          }
        },
        close() {
          remote.dead = true;
          safeCloseSocket(remote.socket);
          flushUsage();
        },
        abort() {
          remote.dead = true;
          safeCloseSocket(remote.socket);
          flushUsage();
        },
      })
    )
    .catch(() => {
      remote.dead = true;
      safeCloseSocket(remote.socket);
      safeCloseWS(server);
      flushUsage();
    });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(pump);
  }

  return new Response(null, { status: 101, webSocket: client });
}
