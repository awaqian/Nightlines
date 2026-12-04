/**
 * NIGHTLINES — Authenticated Raw TCP-over-WebSocket (/wst) & SOCKS5-over-WebSocket (/socks-ws).
 * Enables OpenSSH ProxyCommand, HTTP Custom/Injector/NetMod, wstunnel, and gost over Cloudflare port 443.
 */

import { DEC, safeDecodeURIComponent, timingSafeEqualStr } from './crypto.js';
import { enrichUserView, recordTraffic } from './storage.js';

const SOCKS5_VER = 0x05;
const SOCKS5_CMD_CONNECT = 0x01;
const MAX_HANDSHAKE_BYTES = 1024;

export function isPrivateOrLoopbackHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h.length > 253 || /[\s/\\@\r\n\0]/.test(h)) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:127.') || h.startsWith('::ffff:10.') || h.startsWith('::ffff:192.168.')) {
      return true;
    }
    return false;
  }
  return !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h);
}

export function parseWstRoute(pathname, basePath = '/wst') {
  let base = String(basePath || '/wst').trim().split('?')[0];
  if (!base || base === '/' || !base.startsWith('/')) base = '/wst';
  base = base.replace(/\/+$/, '');
  const raw = String(pathname || '');
  if (!raw.startsWith(`${base}/`)) return { matched: false };

  const parts = raw.slice(base.length + 1).split('/').filter(Boolean);
  if (parts.length !== 3) return { matched: true, valid: false, reason: 'expected /wst/<token>/<host>/<port>' };

  const token = safeDecodeURIComponent(parts[0], '').trim();
  const host = safeDecodeURIComponent(parts[1], '').trim().replace(/^\[|\]$/g, '');
  const port = Number(parts[2]);

  if (!token || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { matched: true, valid: false, reason: 'invalid token or port' };
  }
  if (isPrivateOrLoopbackHost(host)) {
    return { matched: true, valid: false, reason: 'private or invalid target host blocked' };
  }
  return { matched: true, valid: true, token, host, port };
}

export function parseSocksWsRoute(pathname, basePath = '/socks-ws') {
  let base = String(basePath || '/socks-ws').trim().split('?')[0];
  if (!base || base === '/' || !base.startsWith('/')) base = '/socks-ws';
  base = base.replace(/\/+$/, '');
  const raw = String(pathname || '');
  if (!raw.startsWith(`${base}/`)) return { matched: false };
  const token = safeDecodeURIComponent(raw.slice(base.length + 1).split('/')[0], '').trim();
  return { matched: true, valid: Boolean(token), token };
}

export function parseSocks5ConnectRequest(bytes) {
  if (!bytes || bytes.byteLength < 7) return { status: 'truncated' };
  if (bytes[0] !== SOCKS5_VER) return { status: 'error', code: 0x01, message: 'invalid socks version' };
  if (bytes[1] !== SOCKS5_CMD_CONNECT) return { status: 'error', code: 0x07, message: 'only CONNECT supported' };

  const atyp = bytes[3];
  let host = '';
  let offset = 4;

  if (atyp === 1) {
    if (bytes.byteLength < 10) return { status: 'truncated' };
    host = `${bytes[4]}.${bytes[5]}.${bytes[6]}.${bytes[7]}`;
    offset = 8;
  } else if (atyp === 3) {
    const len = bytes[4];
    if (!len || bytes.byteLength < 5 + len + 2) return { status: 'truncated' };
    host = DEC.decode(bytes.subarray(5, 5 + len));
    offset = 5 + len;
  } else if (atyp === 4) {
    if (bytes.byteLength < 22) return { status: 'truncated' };
    const segs = [];
    for (let i = 0; i < 8; i++) {
      segs.push(((bytes[4 + i * 2] << 8) | bytes[5 + i * 2]).toString(16));
    }
    host = segs.join(':');
    offset = 20;
  } else {
    return { status: 'error', code: 0x08, message: 'unsupported atyp' };
  }

  const port = (bytes[offset] << 8) | bytes[offset + 1];
  if (!port || isPrivateOrLoopbackHost(host)) {
    return { status: 'error', code: 0x02, message: 'target host not allowed' };
  }
  return { status: 'ok', host, port, payloadOffset: offset + 2 };
}

function findActiveTokenUser(runtime, token) {
  if (!token || !Array.isArray(runtime?.users)) return null;
  for (const u of runtime.users) {
    if (!u || u.revoked) continue;
    const ok =
      (u.subToken && timingSafeEqualStr(u.subToken, token)) ||
      (u.uuid && timingSafeEqualStr(u.uuid, token));
    if (ok && enrichUserView(u).status === 'active') return u;
  }
  return null;
}

export async function handleRawWsTunnel(request, env, ctx, runtime, deps) {
  const settings = runtime?.settings || {};
  if (settings.enableWstunnel !== true || settings.killSwitch) {
    return new Response('WSTunnel disabled', { status: 403 });
  }

  const url = new URL(request.url);
  const route = parseWstRoute(url.pathname, settings.wstPath || '/wst');
  if (!route.matched || !route.valid) {
    return new Response(route.reason || 'Invalid WSTunnel target', { status: 400 });
  }

  const user = findActiveTokenUser(runtime, route.token);
  if (!user) return new Response('Forbidden WSTunnel token', { status: 403 });

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const { startTcpSession, safeCloseWS, safeCloseSocket, safeWriteSocket, makeReadableWS, toBytes, extractPathProxyOverride } = deps;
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

  let upBytes = 0;
  let downBytes = 0;
  let flushed = false;
  const flushUsage = () => {
    if (flushed) return;
    flushed = true;
    if (upBytes > 0 || downBytes > 0) recordTraffic(env, ctx, user, upBytes, downBytes);
  };

  const sessionPromise = startTcpSession({
    remote,
    addressRemote: route.host,
    portRemote: route.port,
    ws: server,
    responseHeader: null,
    settings,
    pathProxy: extractPathProxyOverride(url),
    env,
    ctx,
    transport: 'wst',
    onDownBytes: (n) => { downBytes += n; },
    onClose: flushUsage,
    onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(sessionPromise.catch(() => {}));
  else sessionPromise.catch(() => {});

  const readable = makeReadableWS(server, request.headers.get('sec-websocket-protocol') || '');
  const pump = readable
    .pipeTo(
      new WritableStream({
        async write(chunk) {
          if (remote.dead) return;
          const bytes = await toBytes(chunk);
          if (!bytes || bytes.byteLength === 0) return;
          upBytes += bytes.byteLength;
          if (remote.socket) {
            await safeWriteSocket(remote.socket, bytes);
          } else if (remote.pendingBytes + bytes.byteLength <= 128 * 1024) {
            remote.pendingQueue.push(bytes);
            remote.pendingBytes += bytes.byteLength;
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

  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(pump);
  return new Response(null, { status: 101, webSocket: client });
}

export async function handleSocks5OverWS(request, env, ctx, runtime, deps) {
  const settings = runtime?.settings || {};
  if (settings.enableWstunnel !== true || settings.killSwitch) {
    return new Response('SOCKS5-WS disabled', { status: 403 });
  }

  const url = new URL(request.url);
  const route = parseSocksWsRoute(url.pathname, settings.socksWsPath || '/socks-ws');
  if (!route.matched || !route.valid) return new Response('Invalid SOCKS5-WS path', { status: 400 });

  const user = findActiveTokenUser(runtime, route.token);
  if (!user) return new Response('Forbidden SOCKS5-WS token', { status: 403 });

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const { startTcpSession, safeCloseWS, safeSendWS, safeCloseSocket, safeWriteSocket, makeReadableWS, toBytes, extractPathProxyOverride } = deps;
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

  let stage = 'greeting'; // 'greeting' -> 'connect' -> 'stream'
  let buf = new Uint8Array(0);
  let upBytes = 0;
  let downBytes = 0;
  let flushed = false;
  const flushUsage = () => {
    if (flushed) return;
    flushed = true;
    if (upBytes > 0 || downBytes > 0) recordTraffic(env, ctx, user, upBytes, downBytes);
  };

  const readable = makeReadableWS(server, request.headers.get('sec-websocket-protocol') || '');
  const pump = readable
    .pipeTo(
      new WritableStream({
        async write(chunk) {
          if (remote.dead) return;
          const bytes = await toBytes(chunk);
          if (!bytes || bytes.byteLength === 0) return;

          if (stage === 'stream') {
            upBytes += bytes.byteLength;
            if (remote.socket) {
              await safeWriteSocket(remote.socket, bytes);
            } else if (remote.pendingBytes + bytes.byteLength <= 128 * 1024) {
              remote.pendingQueue.push(bytes);
              remote.pendingBytes += bytes.byteLength;
            }
            return;
          }

          if (buf.byteLength + bytes.byteLength > MAX_HANDSHAKE_BYTES) {
            throw new Error('socks5-ws handshake overflow');
          }
          const merged = new Uint8Array(buf.byteLength + bytes.byteLength);
          merged.set(buf, 0);
          merged.set(bytes, buf.byteLength);
          buf = merged;

          if (stage === 'greeting') {
            if (buf.byteLength < 2) return;
            if (buf[0] !== SOCKS5_VER) throw new Error('invalid socks5 greeting');
            const nMethods = buf[1];
            if (buf.byteLength < 2 + nMethods) return;
            const methods = buf.subarray(2, 2 + nMethods);
            buf = buf.subarray(2 + nMethods);
            if (!methods.includes(0x00)) {
              safeSendWS(server, new Uint8Array([SOCKS5_VER, 0xff]));
              throw new Error('no supported socks5 auth method');
            }
            safeSendWS(server, new Uint8Array([SOCKS5_VER, 0x00]));
            stage = 'connect';
            if (buf.byteLength === 0) return;
          }

          if (stage === 'connect') {
            const req = parseSocks5ConnectRequest(buf);
            if (req.status === 'truncated') return;
            if (req.status === 'error') {
              safeSendWS(server, new Uint8Array([SOCKS5_VER, req.code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              throw new Error(req.message);
            }
            const extra = buf.subarray(req.payloadOffset);
            buf = new Uint8Array(0);
            stage = 'stream';

            // RFC 1928 success reply: VER=5, REP=0, RSV=0, ATYP=1, BND=0.0.0.0:0
            const socksReply = new Uint8Array([SOCKS5_VER, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
            if (extra.byteLength > 0) {
              upBytes += extra.byteLength;
              remote.pendingQueue.push(extra);
              remote.pendingBytes += extra.byteLength;
            }

            const sessionPromise = startTcpSession({
              remote,
              addressRemote: req.host,
              portRemote: req.port,
              ws: server,
              responseHeader: socksReply,
              settings,
              pathProxy: extractPathProxyOverride(url),
              env,
              ctx,
              transport: 'socks5-ws',
              onDownBytes: (n) => { downBytes += n; },
              onClose: flushUsage,
              onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
            });
            if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(sessionPromise.catch(() => {}));
            else sessionPromise.catch(() => {});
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

  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(pump);
  return new Response(null, { status: 101, webSocket: client });
}
