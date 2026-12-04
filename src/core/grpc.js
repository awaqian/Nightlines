/**
 * NIGHTLINES — HTTP/2 gRPC Transport (Xray / Sing-box / Mihomo `gun` / `Hunk` compatible).
 * Carries VLESS or Trojan payloads over Cloudflare Edge HTTP/2 (`content-type: application/grpc`).
 */

import { enrichUserView, recordTraffic } from './storage.js';

const GRPC_MAX_FRAME_BYTES = 256 * 1024;

export function encodeVarint(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

export function decodeVarint(bytes, offset = 0) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.byteLength && shift <= 28) {
    const b = bytes[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, nextOffset: pos };
    shift += 7;
  }
  return null;
}

/**
 * Wraps raw payload bytes in a standard Xray/Sing-box gRPC Hunk frame:
 * [0x00 compressed=0][4B BE msgLen][0x0a protobuf field 1][varint payloadLen][payload]
 */
export function encodeGrpcFrame(payload) {
  if (!payload || payload.byteLength === 0) return new Uint8Array(0);
  const lenVarint = encodeVarint(payload.byteLength);
  const msgLen = 1 + lenVarint.length + payload.byteLength;
  const out = new Uint8Array(5 + msgLen);
  out[0] = 0x00;
  out[1] = (msgLen >>> 24) & 0xff;
  out[2] = (msgLen >>> 16) & 0xff;
  out[3] = (msgLen >>> 8) & 0xff;
  out[4] = msgLen & 0xff;
  out[5] = 0x0a;
  for (let i = 0; i < lenVarint.length; i++) out[6 + i] = lenVarint[i];
  out.set(payload, 6 + lenVarint.length);
  return out;
}

/**
 * Stateful decoder extracting raw payload chunks from a gRPC byte stream.
 */
export function createGrpcFrameDecoder() {
  let buf = new Uint8Array(0);
  return {
    push(chunk) {
      if (!chunk || chunk.byteLength === 0) return [];
      if (buf.byteLength + chunk.byteLength > GRPC_MAX_FRAME_BYTES * 2) {
        throw new Error('grpc buffer overflow');
      }
      if (buf.byteLength === 0) {
        buf = new Uint8Array(chunk);
      } else {
        const merged = new Uint8Array(buf.byteLength + chunk.byteLength);
        merged.set(buf, 0);
        merged.set(chunk, buf.byteLength);
        buf = merged;
      }

      const payloads = [];
      while (buf.byteLength >= 5) {
        const compressed = buf[0];
        if (compressed !== 0) throw new Error('compressed grpc frames unsupported');
        const msgLen = ((buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4]) >>> 0;
        if (msgLen > GRPC_MAX_FRAME_BYTES) throw new Error('grpc frame too large');
        if (buf.byteLength < 5 + msgLen) break;

        const msg = buf.subarray(5, 5 + msgLen);
        buf = buf.subarray(5 + msgLen);
        if (msg.byteLength >= 2 && msg[0] === 0x0a) {
          const vi = decodeVarint(msg, 1);
          if (!vi || vi.nextOffset + vi.value > msg.byteLength) {
            throw new Error('malformed grpc protobuf payload');
          }
          payloads.push(msg.slice(vi.nextOffset, vi.nextOffset + vi.value));
        }
      }
      return payloads;
    },
  };
}

export function normalizeGrpcServiceName(raw) {
  const clean = String(raw || 'NightlinesTun').trim().replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]/g, '');
  return clean ? clean.slice(0, 48) : 'NightlinesTun';
}

export function parseGrpcRoute(pathname, serviceName = 'NightlinesTun') {
  const svc = normalizeGrpcServiceName(serviceName);
  const raw = String(pathname || '');
  return raw === `/${svc}/Tun` || raw === `/${svc}/TunMulti`;
}

export async function handleTunnelGrpc(request, env, ctx, runtime, deps) {
  const settings = runtime?.settings || {};
  if (settings.enableGrpc !== true || settings.killSwitch) {
    return new Response('gRPC disabled', { status: 403 });
  }
  if (request.method.toUpperCase() !== 'POST' || !request.body) {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
  }

  const { parseTunnelHeader, dialXhttpOutbound, safeCloseSocket, safeWriteSocket, extractPathProxyOverride } = deps;
  const vlessMap = new Map();
  const trojanMap = new Map();
  for (const u of runtime?.users || []) {
    if (!u || u.revoked || enrichUserView(u).status !== 'active') continue;
    if (settings.enableVless !== false && u.uuid) vlessMap.set(u.uuid.toLowerCase(), u);
    if (settings.enableTrojan !== false && u.trojanHash) trojanMap.set(u.trojanHash.toLowerCase(), u);
  }

  const decoder = createGrpcFrameDecoder();
  const reader = request.body.getReader();
  let headerBytes = new Uint8Array(0);
  let parsed = null;
  // Frames decoded from the same request chunk *after* the frame that completed the tunnel header.
  // They are already payload and must be forwarded in order (a `break` used to discard them).
  const pendingPayloads = [];

  try {
    while (!parsed) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const frames = decoder.push(value);
      for (const f of frames) {
        if (parsed) {
          if (f.byteLength > 0) pendingPayloads.push(f);
          continue;
        }
        if (headerBytes.byteLength + f.byteLength > 8192) {
          reader.releaseLock();
          return new Response('gRPC header too large', { status: 400 });
        }
        const merged = new Uint8Array(headerBytes.byteLength + f.byteLength);
        merged.set(headerBytes, 0);
        merged.set(f, headerBytes.byteLength);
        headerBytes = merged;

        const attempt = parseTunnelHeader(headerBytes, vlessMap, trojanMap);
        if (!attempt.hasError) {
          parsed = attempt;
          continue;
        }
        if (attempt.message !== 'frame too short' && !attempt.message.startsWith('truncated')) {
          reader.releaseLock();
          return new Response('Forbidden', { status: 403 });
        }
      }
    }
  } catch {
    try { reader.releaseLock(); } catch {}
    return new Response('Bad gRPC frame', { status: 400 });
  }

  if (!parsed || parsed.isUDP) {
    try { reader.releaseLock(); } catch {}
    return new Response('Unsupported gRPC stream', { status: 400 });
  }

  const url = new URL(request.url);
  // parseTunnelHeader() exposes the post-header payload as `rawClientData` (there is no `rawDataIndex`
  // field, so the old `headerBytes.subarray(undefined)` forwarded the whole VLESS/Trojan header).
  const initialPayload = parsed.rawClientData instanceof Uint8Array ? parsed.rawClientData : new Uint8Array(0);
  // dialXhttpOutbound() resolves with { socket, initialPreRead, route, mode, attempts } and reports every
  // failure by throwing (ALL_ROUTES_FAILED) after closing its own socket — there is NO `ok` field, so a
  // guard on `dialRes.ok` rejected every successful production dial (502 + leaked socket).
  let dialRes = null;
  try {
    dialRes = await dialXhttpOutbound({
      addressRemote: parsed.addressRemote,
      portRemote: parsed.portRemote,
      settings,
      pathProxy: extractPathProxyOverride(url),
      env,
      ctx,
      signal: request.signal,
      onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
    });
  } catch {
    dialRes = null;
  }

  // Guard on the real contract only: a socket that can actually be streamed. If the dial handed back a
  // socket without streams, close it so the failure path never leaks the opened connection.
  const remoteSocket = dialRes?.socket;
  if (!remoteSocket || !remoteSocket.readable || !remoteSocket.writable) {
    if (remoteSocket) safeCloseSocket(remoteSocket);
    try { reader.releaseLock(); } catch {}
    return new Response('Bad Gateway', { status: 502 });
  }

  let upBytes = 0;
  let downBytes = 0;
  let flushed = false;
  const flushUsage = () => {
    if (flushed) return;
    flushed = true;
    if (upBytes > 0 || downBytes > 0) recordTraffic(env, ctx, parsed.user, upBytes, downBytes);
  };

  // Writes bytes to the remote socket and only then accounts them as upstream traffic.
  const writeUpstream = async (bytes) => {
    if (!bytes || bytes.byteLength === 0) return;
    await safeWriteSocket(remoteSocket, bytes);
    upBytes += bytes.byteLength;
  };

  // Forward the payload that was already decoded with the header, then every frame that followed it
  // in the same chunk, in order, before the streaming pump takes over.
  try {
    await writeUpstream(initialPayload);
    for (const p of pendingPayloads) await writeUpstream(p);
  } catch {
    /* remote socket rejected the initial payload; the pump below will surface the failure */
  }

  // Upstream pump: gRPC request stream -> remote TCP socket
  const upPump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const frames = decoder.push(value);
        for (const f of frames) {
          if (f.byteLength === 0) continue;
          await writeUpstream(f);
        }
      }
    } catch {
      /* client disconnected */
    } finally {
      try { reader.releaseLock(); } catch {}
      try {
        if (remoteSocket.writable && typeof remoteSocket.writable.close === 'function') {
          await remoteSocket.writable.close();
        }
      } catch {}
    }
  })();

  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(upPump);
  else upPump.catch(() => {});

  // Downstream stream: remote TCP socket -> gRPC Hunk frames
  let sentRespHeader = false;
  const respHeader = parsed.protocol === 'vless' ? (parsed.responseHeader || new Uint8Array([0, 0])) : null;
  // A chained dial (HTTPS CONNECT proxy) consumes the first bytes of the tunnel while negotiating and
  // hands them back as initialPreRead; they must be replayed ahead of the socket reads or the stream is
  // corrupted. Same handling as the XHTTP path (protocols.js).
  const preRead = dialRes.initialPreRead instanceof Uint8Array && dialRes.initialPreRead.byteLength > 0
    ? dialRes.initialPreRead
    : null;
  const downStream = new ReadableStream({
    async start(controller) {
      const sockReader = remoteSocket.readable.getReader();
      try {
        if (preRead) {
          downBytes += preRead.byteLength;
          if (respHeader) {
            sentRespHeader = true;
            const merged = new Uint8Array(respHeader.byteLength + preRead.byteLength);
            merged.set(respHeader, 0);
            merged.set(preRead, respHeader.byteLength);
            controller.enqueue(encodeGrpcFrame(merged));
          } else {
            controller.enqueue(encodeGrpcFrame(preRead));
          }
        }
        while (true) {
          const { value, done } = await sockReader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downBytes += value.byteLength;
          if (!sentRespHeader && respHeader) {
            sentRespHeader = true;
            const merged = new Uint8Array(respHeader.byteLength + value.byteLength);
            merged.set(respHeader, 0);
            merged.set(value, respHeader.byteLength);
            controller.enqueue(encodeGrpcFrame(merged));
          } else {
            controller.enqueue(encodeGrpcFrame(value));
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        try { sockReader.releaseLock(); } catch {}
        safeCloseSocket(remoteSocket);
        flushUsage();
      }
    },
    cancel() {
      safeCloseSocket(remoteSocket);
      flushUsage();
    },
  });

  return new Response(downStream, {
    status: 200,
    headers: {
      'content-type': 'application/grpc',
      'cache-control': 'no-store',
      'x-nightlines-transport': 'grpc',
    },
  });
}
