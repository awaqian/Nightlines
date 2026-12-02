/* Outbound chain engine for Cloudflare Workers (Strictly SOCKS4 / SOCKS4a, SOCKS5 / SOCKS5h, and HTTPS CONNECT):
 * - SOCKS4 / SOCKS4a (remote domain resolution via SOCKS4a — zero local DNS leak)
 * - SOCKS5 / SOCKS5h (RFC 1928/1929, ATYP=0x03 remote domain resolution — zero local DNS leak)
 * - HTTPS CONNECT (RFC 9110 over TLS secureTransport: "on" — encrypted credentials & target)
 * - Structured Config Importer: URI, Clash/Mihomo YAML, Sing-box JSON, Xray/V2Ray JSON (SOCKS4/SOCKS5/HTTPS only)
 * Explicitly rejected to prevent insecure/unsupported relay chaining:
 * - VLESS, VMess, Trojan, Shadowsocks, plain HTTP (no TLS), Reality, Hysteria/TUIC/WireGuard. */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const ALLOWED_CHAIN_PROTOCOLS = new Set([
  'socks4', 'socks4a', 'socks5', 'socks5h', 'socks', 'https',
]);

const REJECTED_TUNNEL_PROTOCOLS = new Set([
  'vless', 'vmess', 'trojan', 'ss', 'shadowsocks',
  'hy', 'hy2', 'hysteria', 'hysteria2', 'tuic', 'wg', 'wireguard', 'quic',
]);

function formatHostForUrl(host) {
  const clean = String(host || '').trim().replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]` : clean;
}

function normalizeChainProtocol(rawProto, tlsFlag = false) {
  const p = String(rawProto || '').trim().toLowerCase();
  if (p === 'socks' || p === 'socks5' || p === 'socks5h') return p === 'socks5h' ? 'socks5h' : 'socks5';
  if (p === 'socks4' || p === 'socks4a') return p;
  if (p === 'https') return 'https';
  if (p === 'http' && tlsFlag) return 'https';
  return p;
}

function assertAllowedProtocol(protoRaw, tlsFlag = false) {
  const proto = normalizeChainProtocol(protoRaw, tlsFlag);
  if (proto === 'http' && !tlsFlag) {
    throw Error(
      'Protokol HTTP (tanpa TLS) tidak diizinkan untuk Outbound Chain demi mencegah kebocoran kredensial/trafik. ' +
      'Gunakan HTTPS (https://), SOCKS4 (socks4://), atau SOCKS5 (socks5://).'
    );
  }
  if (REJECTED_TUNNEL_PROTOCOLS.has(proto)) {
    throw Error(
      `Protokol ${proto.toUpperCase()} tidak didukung untuk Outbound Chain. ` +
      'Chain hanya mendukung SOCKS4 (socks4://, socks4a://), SOCKS5 (socks5://, socks5h://), dan HTTPS (https://).'
    );
  }
  if (!ALLOWED_CHAIN_PROTOCOLS.has(proto)) {
    throw Error(
      `Protokol chain "${protoRaw || 'unknown'}" tidak didukung. ` +
      'Hanya SOCKS4 (socks4://, socks4a://), SOCKS5 (socks5://, socks5h://), dan HTTPS (https://) yang diizinkan.'
    );
  }
  return proto;
}

export function isSocksChainProxy(spec) {
  const raw = String(spec || '').trim();
  if (!raw) return false;
  try {
    const parsed = parseChainProxy(raw);
    return Boolean(parsed && parsed.protocol && parsed.protocol.startsWith('socks'));
  } catch {
    return false;
  }
}

export function getChainRuntimeError(proxy) {
  if (!proxy || typeof proxy !== 'object') return 'Konfigurasi chain kosong';
  const proto = String(proxy.protocol || '').toLowerCase();
  if (!ALLOWED_CHAIN_PROTOCOLS.has(proto)) {
    return 'Hanya protokol SOCKS4, SOCKS5, dan HTTPS yang didukung untuk Outbound Chain.';
  }
  if (!proxy.host || !String(proxy.host).trim()) {
    return 'Host outbound chain tidak boleh kosong.';
  }
  const port = Number(proxy.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return 'Port outbound chain tidak valid (harus 1-65535).';
  }
  if (proto === 'https' && !proxy.secure) {
    return 'Chain HTTPS wajib memakai enkripsi TLS (secureTransport: on).';
  }
  return null;
}

export function assertChainRuntimeSupported(proxy) {
  const err = getChainRuntimeError(proxy);
  if (err) throw Error(err);
  return proxy;
}

export function serializeChainUri(proxy) {
  if (!proxy || !proxy.protocol) return '';
  const hostFmt = formatHostForUrl(proxy.host);
  const proto = proxy.protocol === 'socks' ? 'socks5' : proxy.protocol;
  let creds = '';
  if (proto === 'socks4' || proto === 'socks4a') {
    if (proxy.username) creds = `${encodeURIComponent(proxy.username)}@`;
  } else if (proxy.hasAuth || proxy.username || proxy.password) {
    creds = `${encodeURIComponent(proxy.username || '')}:${encodeURIComponent(proxy.password || '')}@`;
  }
  return `${proto}://${creds}${hostFmt}:${proxy.port}`;
}

function finalizeParsedProxy(proxy, sourceFormat = 'uri') {
  const proto = proxy.protocol === 'socks' ? 'socks5' : proxy.protocol;
  const normalized = {
    ...proxy,
    protocol: proto,
    net: 'tcp',
    tls: proto === 'https',
    secure: proto === 'https',
    sourceFormat,
    ignoredRuntime: [],
  };
  normalized.runtimeError = getChainRuntimeError(normalized);
  normalized.canonicalUri = serializeChainUri(normalized);
  return normalized;
}

/* ------------------------------------------- Lightweight YAML/JSON parsers */

function parseScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner;
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

function splitTopLevel(str, delim = ',') {
  const out = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && inDouble && i + 1 < str.length) {
      cur += ch + str[++i];
      continue;
    }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; cur += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; cur += ch; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '{') brace++;
      else if (ch === '}') brace = Math.max(0, brace - 1);
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      else if (ch === delim && brace === 0 && bracket === 0) {
        out.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function findUnquotedColon(str) {
  let inSingle = false;
  let inDouble = false;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && inDouble) { i++; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '{') brace++;
      else if (ch === '}') brace = Math.max(0, brace - 1);
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      else if (ch === ':' && brace === 0 && bracket === 0) {
        const next = str[i + 1];
        if (next === undefined || next === ' ' || next === '\t' || next === '\r' || next === '\n') return i;
      }
    }
  }
  return -1;
}

function parseFlowValue(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith('{') && s.endsWith('}')) return parseFlowObject(s.slice(1, -1));
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitTopLevel(s.slice(1, -1), ',').map((item) => parseFlowValue(item));
  }
  return parseScalar(s);
}

function parseFlowObject(inner) {
  const obj = {};
  const parts = splitTopLevel(inner, ',');
  for (const part of parts) {
    const colon = findUnquotedColon(part);
    if (colon < 0) continue;
    const key = String(parseScalar(part.slice(0, colon))).trim();
    const valRaw = part.slice(colon + 1).trim();
    if (!key) continue;
    obj[key] = parseFlowValue(valRaw);
  }
  return obj;
}

function parseIndentedYamlObject(text) {
  const cleanedLines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      let inS = false, inD = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '\\' && inD) { i++; continue; }
        if (c === "'" && !inD) inS = !inS;
        else if (c === '"' && !inS) inD = !inD;
        else if (c === '#' && !inS && !inD && (i === 0 || /\s/.test(line[i - 1]))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .filter((l) => l.trim().length > 0);

  if (!cleanedLines.length) return null;

  if (cleanedLines.length === 1) {
    const one = cleanedLines[0].trim().replace(/^-\s*/, '');
    if (one.startsWith('{') && one.endsWith('}')) return parseFlowObject(one.slice(1, -1));
    return parseFlowObject(one);
  }

  let startIdx = 0;
  if (/^proxies\s*:\s*$/i.test(cleanedLines[0].trim())) startIdx = 1;
  const itemLines = [];
  let firstDashIndent = null;
  for (let i = startIdx; i < cleanedLines.length; i++) {
    const line = cleanedLines[i];
    const m = line.match(/^(\s*)-\s+(.*)$/);
    if (m) {
      if (firstDashIndent === null) {
        firstDashIndent = m[1].length;
        const rest = m[2].trim();
        if (rest.startsWith('{') && rest.endsWith('}')) return parseFlowObject(rest.slice(1, -1));
        itemLines.push(' '.repeat(firstDashIndent + 2) + rest);
        continue;
      }
      if (m[1].length <= firstDashIndent) break;
    }
    itemLines.push(line);
  }
  const source = itemLines.length ? itemLines : cleanedLines.slice(startIdx);
  const root = {};
  const stack = [{ indent: -1, obj: root }];
  for (let i = 0; i < source.length; i++) {
    const line = source[i];
    const indent = line.match(/^(\s*)/)[1].length;
    const trimmed = line.trim();
    if (!trimmed) continue;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const cur = stack[stack.length - 1].obj;
    const colon = findUnquotedColon(trimmed);
    if (colon < 0) continue;
    const key = String(parseScalar(trimmed.slice(0, colon))).trim();
    const valRaw = trimmed.slice(colon + 1).trim();
    if (!key) continue;
    if (!valRaw) {
      const child = {};
      cur[key] = child;
      stack.push({ indent, obj: child });
    } else {
      cur[key] = parseFlowValue(valRaw);
    }
  }
  return root;
}

function pickProxyOutbound(list) {
  if (!Array.isArray(list)) return null;
  const skip = new Set(['direct', 'block', 'blackhole', 'freedom', 'dns', 'dns-out', 'selector', 'urltest']);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const kind = String(item.type || item.protocol || '').toLowerCase();
    if (kind && !skip.has(kind)) return item;
  }
  return list[0] || null;
}

function validateProxyCredentials(proto, username, password) {
  if (encoder.encode(username).length > 255 || encoder.encode(password).length > 255 || /[\r\n\0]/.test(username + password)) {
    throw Error('Kredensial proxy tidak valid');
  }
  if (proto === 'https' && username.includes(':')) {
    throw Error('Nama pengguna HTTPS proxy tidak boleh mengandung tanda :');
  }
  if ((proto === 'socks5' || proto === 'socks5h') && (username || password) && !username) {
    throw Error('Nama pengguna SOCKS5 kosong');
  }
}

function parseClashProxyObject(obj) {
  if (!obj || typeof obj !== 'object') throw Error('Objek proxy Clash tidak valid');
  const rawType = String(obj.type || '').trim().toLowerCase();
  const tls = obj.tls === true || String(obj.tls || '').toLowerCase() === 'true';
  const proto = assertAllowedProtocol(rawType, tls);
  const host = String(obj.server || '').trim().replace(/^\[|\]$/g, '');
  const port = Number(obj.port) || (proto === 'https' ? 443 : 1080);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('Host atau port proxy tidak valid');
  }
  const username = String(obj.username || obj.user || '');
  const password = String(obj.password || obj.pass || '');
  validateProxyCredentials(proto, username, password);
  return finalizeParsedProxy({
    protocol: proto,
    name: String(obj.name || ''),
    host,
    port,
    hasAuth: Boolean(username || password),
    username,
    password,
    secure: proto === 'https',
  }, 'clash-yaml');
}

function parseSingboxOutbound(obj) {
  const rawType = String(obj.type || '').trim().toLowerCase();
  const version = String(obj.version || '').trim().toLowerCase();
  const tlsEnabled = Boolean(obj.tls && (obj.tls === true || obj.tls.enabled === true));
  const resolvedType =
    rawType === 'socks' && (version === '4' || version === '4a')
      ? (version === '4a' ? 'socks4a' : 'socks4')
      : rawType;
  const proto = assertAllowedProtocol(resolvedType, tlsEnabled);
  const host = String(obj.server || '').trim().replace(/^\[|\]$/g, '');
  const port = Number(obj.server_port || obj.port) || (proto === 'https' ? 443 : 1080);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('Host atau port proxy Sing-box tidak valid');
  }
  const username = String(obj.username || '');
  const password = String(obj.password || '');
  validateProxyCredentials(proto, username, password);
  return finalizeParsedProxy({
    protocol: proto,
    name: String(obj.tag || ''),
    host,
    port,
    hasAuth: Boolean(username || password),
    username,
    password,
    secure: proto === 'https',
  }, 'singbox-json');
}

function parseXrayOutbound(obj) {
  const rawProto = String(obj.protocol || '').trim().toLowerCase();
  const stream = obj.streamSettings || {};
  const security = String(stream.security || 'none').toLowerCase();
  const proto = assertAllowedProtocol(rawProto, security === 'tls');
  const srv = obj.settings?.servers?.[0];
  if (!srv) throw Error('Struktur outbound Xray tidak lengkap (servers[0] kosong)');
  const host = String(srv.address || '').trim().replace(/^\[|\]$/g, '');
  const port = Number(srv.port) || (proto === 'https' ? 443 : 1080);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('Host atau port outbound Xray tidak valid');
  }
  const user = srv.users?.[0] || {};
  const username = String(user.user || '');
  const password = String(user.pass || '');
  validateProxyCredentials(proto, username, password);
  return finalizeParsedProxy({
    protocol: proto,
    name: String(obj.tag || ''),
    host,
    port,
    hasAuth: Boolean(username || password),
    username,
    password,
    secure: proto === 'https',
  }, 'xray-json');
}

export function isStructuredChainConfig(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (s.startsWith('{') || s.startsWith('[')) return true;
  if (/^proxies\s*:/im.test(s)) return true;
  if (/(?:^|[\n,])\s*(?:-\s*)?(?:type|server|protocol)\s*:/i.test(s)) return true;
  return false;
}

export function parseChainConfig(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.length > 32768) throw Error('Konfigurasi outbound/chain terlalu panjang (maks 32 KiB)');

  // 1) JSON (Sing-box / Xray / Clash JSON)
  if (raw.startsWith('{') || raw.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (raw.startsWith('{') && raw.endsWith('}')) {
        const obj = parseFlowObject(raw.slice(1, -1));
        if (obj && obj.type) return parseClashProxyObject(obj);
      }
      throw Error('Format JSON tidak valid (periksa tanda kutip/koma atau gunakan URI socks4://, socks5://, https://)');
    }
    const target = Array.isArray(parsed)
      ? pickProxyOutbound(parsed)
      : (Array.isArray(parsed.outbounds) ? pickProxyOutbound(parsed.outbounds)
        : (Array.isArray(parsed.proxies) ? parsed.proxies[0] : parsed));
    if (!target || typeof target !== 'object') throw Error('Tidak ditemukan blok outbound proxy pada JSON');
    if (target.protocol && (target.settings || target.streamSettings)) return parseXrayOutbound(target);
    if (target.type && (target.server_port !== undefined || target.version !== undefined || (target.tls && typeof target.tls === 'object'))) {
      return parseSingboxOutbound(target);
    }
    if (target.type && target.server) return parseClashProxyObject(target);
    throw Error('Struktur JSON outbound tidak dikenali (didukung: Sing-box JSON, Xray JSON, Clash JSON untuk SOCKS4/SOCKS5/HTTPS)');
  }

  // 2) URI schemes
  const schemeMatch = raw.match(/^([a-z][a-z\d+.-]*):\/\//i);
  if (schemeMatch) {
    return parseChainUri(raw);
  }

  // 3) Clash / Mihomo YAML (multi-line OR single-line comma-separated)
  if (isStructuredChainConfig(raw)) {
    const obj = parseIndentedYamlObject(raw);
    if (!obj || !obj.type) {
      throw Error('Format YAML tidak lengkap (minimal wajib ada type, server, port untuk socks4/socks5/https)');
    }
    return parseClashProxyObject(obj);
  }

  // 4) Fallback bare SOCKS5 host:port
  return parseChainUri(raw);
}

function parseChainUri(value) {
  let raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.length > 4096) throw Error('Alamat outbound/chain terlalu panjang');

  const schemeMatch = raw.match(/^([a-z][a-z\d+.-]*):\/\//i);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    assertAllowedProtocol(scheme, scheme === 'https');
  } else {
    raw = 'socks5://' + raw;
  }

  let u;
  try {
    u = new URL(raw);
  } catch {
    throw Error('Format chain tidak valid; gunakan URI socks4://, socks4a://, socks5://, socks5h://, atau https://');
  }

  const protocol = assertAllowedProtocol(u.protocol.slice(0, -1).toLowerCase(), u.protocol.toLowerCase() === 'https:');
  if (!u.hostname || u.search || u.hash || (u.pathname && u.pathname !== '/')) {
    throw Error('Chain SOCKS4/SOCKS5/HTTPS hanya boleh berisi host, port, dan kredensial opsional');
  }

  const decode = (v) => {
    try {
      return decodeURIComponent(v);
    } catch {
      throw Error('Encoding nama pengguna atau kata sandi tidak valid');
    }
  };
  let username = decode(u.username);
  let password = decode(u.password);

  // Support base64-encoded user:pass in SOCKS5 URI (e.g. socks5://base64(user:pass)@host:port)
  if ((protocol === 'socks5' || protocol === 'socks5h') && username && !password) {
    try {
      const decoded = decoder.decode(
        Uint8Array.from(atob(username.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
      );
      if (decoded.includes(':')) {
        const i = decoded.indexOf(':');
        username = decoded.slice(0, i);
        password = decoded.slice(i + 1);
      }
    } catch {}
  }

  if (u.port === '0') throw Error('Port 0 tidak valid');
  const port = Number(u.port) || (protocol === 'https' ? 443 : 1080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('Port proxy tidak valid (harus 1-65535)');
  }

  validateProxyCredentials(protocol, username, password);
  const hasAuth = Boolean(username || password);

  return finalizeParsedProxy({
    protocol,
    hasAuth,
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port,
    username,
    password,
    secure: protocol === 'https',
  }, 'uri');
}

export function parseChainProxy(value) {
  return parseChainConfig(value);
}

/* ------------------------------------------- Target address encoding helpers */

function ipv4(host) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split('.').map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? new Uint8Array(parts) : null;
}

function ipv6(host) {
  const clean = host.replace(/^\[|\]$/g, '');
  if (!clean.includes(':') || /[^0-9a-f:.]/i.test(clean)) return null;
  let source = clean;
  if (source.includes('.')) {
    const i = source.lastIndexOf(':');
    const v4 = ipv4(source.slice(i + 1));
    if (!v4) return null;
    source = source.slice(0, i) + ':' + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = source.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/i.test(groups[i])) return null;
    const value = parseInt(groups[i], 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 255;
  }
  return bytes;
}

function destination(host, port) {
  const clean = String(host || '').trim().replace(/^\[|\]$/g, '');
  if (!clean || /[\r\n\0\s]/.test(clean)) throw Error('Host tujuan tidak valid');
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw Error('Port tujuan tidak valid');
  const v4 = ipv4(clean);
  if (v4) return { atyp: 1, data: v4, ipv4Bytes: v4, authority: `${clean}:${p}`, host: clean, port: p };
  const v6 = ipv6(clean);
  if (v6) return { atyp: 4, data: v6, ipv4Bytes: null, authority: `[${clean}]:${p}`, host: clean, port: p };
  const name = encoder.encode(clean);
  if (name.length > 255) throw Error('Nama host tujuan terlalu panjang');
  const data = new Uint8Array(1 + name.length);
  data[0] = name.length;
  data.set(name, 1);
  return { atyp: 3, data, domainBytes: name, ipv4Bytes: null, authority: `${clean}:${p}`, host: clean, port: p };
}

/* ------------------------------------------- Main connectChain (SOCKS4 / SOCKS5 / HTTPS) */

export async function connectChain(spec, targetHost, targetPort, connect, timeoutMs = 4500, signal = null) {
  if (signal?.aborted) throw Error('Koneksi chain dibatalkan');
  const proxy = parseChainProxy(spec);
  if (!proxy) throw Error('Chain proxy kosong');
  assertChainRuntimeSupported(proxy);
  const dest = destination(targetHost, Number(targetPort));

  let socket, reader, writer, timer, onAbort = null, finished = false;

  const job = (async () => {
    socket = await connect(proxy.host, proxy.port, {
      secureTransport: proxy.secure ? 'on' : 'off',
      allowHalfOpen: true,
    });
    if (finished || signal?.aborted) {
      try { socket.close(); } catch {}
      throw Error(signal?.aborted ? 'Koneksi chain dibatalkan' : 'Batas waktu chain habis');
    }
    socket.closed?.catch(() => {});
    if (socket.opened) await socket.opened;
    if (finished || signal?.aborted) {
      try { socket.close(); } catch {}
      throw Error(signal?.aborted ? 'Koneksi chain dibatalkan' : 'Batas waktu chain habis');
    }

    writer = socket.writable.getWriter();
    reader = socket.readable.getReader();
    writer.closed?.catch(() => {});
    reader.closed?.catch(() => {});

    let buffer = new Uint8Array(0);
    async function take(n) {
      while (buffer.length < n) {
        if (finished || signal?.aborted) {
          throw Error(signal?.aborted ? 'Koneksi chain dibatalkan' : 'Batas waktu negosiasi proxy habis');
        }
        const r = await reader.read();
        if (r.done) throw Error('Proxy menutup koneksi sebelum negosiasi selesai');
        const v = r.value;
        const all = new Uint8Array(buffer.length + v.length);
        all.set(buffer);
        all.set(v, buffer.length);
        buffer = all;
        if (buffer.length > 131072) throw Error('Handshake proxy melebihi batas buffer');
      }
      const out = buffer.slice(0, n);
      buffer = buffer.slice(n);
      return out;
    }

    if (proxy.protocol === 'socks4' || proxy.protocol === 'socks4a') {
      // SOCKS4 / SOCKS4a: hostnames use 0.0.0.1 + domain so DNS resolves remotely at proxy (zero DNS leak)
      if (dest.atyp === 4) {
        throw Error('SOCKS4/SOCKS4a tidak mendukung alamat IPv6 literal; gunakan SOCKS5 atau HTTPS.');
      }
      const userBytes = proxy.username ? encoder.encode(proxy.username) : new Uint8Array(0);
      const isDomain = dest.atyp === 3;
      const ipField = isDomain ? new Uint8Array([0, 0, 0, 1]) : dest.ipv4Bytes;
      const domBytes = isDomain ? dest.domainBytes : null;
      const reqLen = 8 + userBytes.length + 1 + (domBytes ? domBytes.length + 1 : 0);
      const request = new Uint8Array(reqLen);
      request[0] = 4; // VN = 4
      request[1] = 1; // CD = 1 (CONNECT)
      request[2] = dest.port >> 8;
      request[3] = dest.port & 255;
      request.set(ipField, 4);
      let off = 8;
      if (userBytes.length) {
        request.set(userBytes, off);
        off += userBytes.length;
      }
      request[off++] = 0; // NULL terminator for USERID
      if (domBytes) {
        request.set(domBytes, off);
        off += domBytes.length;
        request[off++] = 0; // NULL terminator for SOCKS4a DOMAIN
      }
      await writer.write(request);
      const reply = await take(8);
      if (reply[0] !== 0) throw Error('Respons SOCKS4 tidak valid (VN != 0)');
      if (reply[1] !== 0x5a) {
        const reason =
          reply[1] === 0x5b ? 'ditolak atau gagal (0x5B)' :
          reply[1] === 0x5c ? 'identd tidak tersedia (0x5C)' :
          reply[1] === 0x5d ? 'user ID tidak cocok (0x5D)' : `kode 0x${reply[1].toString(16)}`;
        throw Error('SOCKS4 CONNECT ditolak: ' + reason);
      }
    } else if (proxy.protocol === 'socks5' || proxy.protocol === 'socks5h') {
      // SOCKS5 / SOCKS5h (RFC 1928/1929): ATYP=0x03 keeps DNS resolution remote at proxy (zero DNS leak)
      await writer.write(proxy.username ? new Uint8Array([5, 2, 0, 2]) : new Uint8Array([5, 1, 0]));
      const greeting = await take(2);
      if (greeting[0] !== 5 || ![0, 2].includes(greeting[1]) || (greeting[1] === 2 && !proxy.username)) {
        throw Error('Metode autentikasi SOCKS5 tidak diterima');
      }
      if (greeting[1] === 2) {
        const u = encoder.encode(proxy.username);
        const p = encoder.encode(proxy.password);
        const auth = new Uint8Array(3 + u.length + p.length);
        auth.set([1, u.length]);
        auth.set(u, 2);
        auth[2 + u.length] = p.length;
        auth.set(p, 3 + u.length);
        await writer.write(auth);
        const reply = await take(2);
        if (reply[0] !== 1 || reply[1] !== 0) throw Error('Nama pengguna atau kata sandi SOCKS5 ditolak');
      }
      const request = new Uint8Array(6 + dest.data.length);
      request.set([5, 1, 0, dest.atyp]);
      request.set(dest.data, 4);
      request[request.length - 2] = dest.port >> 8;
      request[request.length - 1] = dest.port & 255;
      await writer.write(request);
      const head = await take(4);
      if (head[0] !== 5 || head[2] !== 0 || head[1] !== 0) {
        throw Error('SOCKS5 CONNECT ditolak: ' + head[1]);
      }
      if (head[3] === 1) await take(6);
      else if (head[3] === 4) await take(18);
      else if (head[3] === 3) {
        const n = (await take(1))[0];
        await take(n + 2);
      } else {
        throw Error('Tipe alamat SOCKS5 tidak valid');
      }
    } else if (proxy.protocol === 'https') {
      // HTTPS CONNECT over TLS (secureTransport: 'on') — credentials and target host stay encrypted
      let auth = '';
      if (proxy.hasAuth) {
        const bytes = encoder.encode(proxy.username + ':' + proxy.password);
        let bin = '';
        for (const b of bytes) bin += String.fromCharCode(b);
        auth = 'Proxy-Authorization: Basic ' + btoa(bin) + '\r\n';
      }
      await writer.write(
        encoder.encode(
          'CONNECT ' + dest.authority + ' HTTP/1.1\r\n' +
          'Host: ' + dest.authority + '\r\n' +
          auth +
          'Proxy-Connection: Keep-Alive\r\n\r\n'
        )
      );
      let header = '';
      while (!header.endsWith('\r\n\r\n')) {
        header += String.fromCharCode((await take(1))[0]);
        if (header.length > 16384) throw Error('Header HTTPS proxy melebihi batas');
      }
      if (!/^HTTP\/1\.[01]\s+2\d\d\b/.test(header)) {
        throw Error('HTTPS CONNECT ditolak: ' + (header.match(/^HTTP\/1\.[01]\s+(\d{3})/)?.[1] || 'respons tidak valid'));
      }
    } else {
      throw Error('Protokol chain tidak diizinkan: ' + proxy.protocol);
    }

    return { socket, leftover: buffer };
  })();

  try {
    return await Promise.race([
      job,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Batas waktu negosiasi proxy habis')), timeoutMs);
        if (signal && typeof signal.addEventListener === 'function') {
          onAbort = () => reject(Error('Koneksi chain dibatalkan'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } catch (error) {
    finished = true;
    try { await socket?.close(); } catch {}
    throw error;
  } finally {
    finished = true;
    clearTimeout(timer);
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
    try { writer?.releaseLock(); } catch {}
    try { reader?.releaseLock(); } catch {}
  }
}
