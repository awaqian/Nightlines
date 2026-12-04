/**
 * Client-facing Hybrid VPS node parser and exporter (VLESS + REALITY, Hysteria2, AnyTLS, ShadowTLS V3).
 *
 * Scope boundary:
 *   - Nodes parsed here are merged ONLY into client subscriptions (URI/Base64, Clash/Mihomo YAML, Sing-box JSON).
 *   - They are NEVER used for Worker outbound `chainProxy` (which remains strictly SOCKS4/SOCKS5/HTTPS fail-closed).
 */

export const MAX_EXTERNAL_VPS_NODES = 20;

const ALLOWED_SCHEMES = new Set(['vless:', 'hysteria2:', 'hy2:', 'anytls:', 'ss:']);
const ALLOWED_FPS = new Set(['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random', 'randomized']);

function hasControlChars(str) {
  return /[\r\n\0]/.test(str);
}

function cleanTag(raw, fallback) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(raw || '').replace(/^#/, ''));
  } catch {
    decoded = String(raw || '').replace(/^#/, '');
  }
  const cleaned = decoded.replace(/[\r\n\0]/g, ' ').trim().slice(0, 64);
  return cleaned || fallback;
}

function validHost(host) {
  if (!host || host.length > 253 || /[\s\r\n\0]/.test(host)) return false;
  const bare = host.replace(/^\[|\]$/g, '');
  if (!bare) return false;
  if (/^(localhost|127\.|0\.0\.0\.0|::1|169\.254\.)/i.test(bare)) return false;
  return /^[A-Za-z0-9.:_-]+$/.test(bare);
}

function validPort(portStr, fallback = 443) {
  const n = portStr === '' || portStr === undefined ? fallback : Number(portStr);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}

function normalizeFp(raw) {
  const fp = String(raw || 'chrome').trim().toLowerCase();
  return ALLOWED_FPS.has(fp) ? fp : 'chrome';
}

function decodeBase64UrlSafe(input) {
  const normalized = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return atob(padded);
}

function parseShadowTlsPlugin(pluginRaw) {
  if (!pluginRaw) return null;
  const parts = String(pluginRaw).split(';').map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts[0].toLowerCase() !== 'shadow-tls') return null;
  const opts = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq <= 0) continue;
    const k = parts[i].slice(0, eq).trim().toLowerCase();
    const v = parts[i].slice(eq + 1).trim();
    opts[k] = v;
  }
  const version = Number(opts.version || 3);
  if (version !== 3 || !opts.password || !opts.host) return null;
  return {
    version: 3,
    host: opts.host,
    password: opts.password,
  };
}

/**
 * Parses a single external VPS proxy URI into a normalized descriptor.
 * Returns `{ ok: true, node }` or `{ ok: false, error }`.
 */
export function parseExternalVpsUri(rawUri, index = 0) {
  const line = String(rawUri || '').trim();
  if (!line) return { ok: false, error: 'URI kosong.' };
  if (line.length > 2048 || hasControlChars(line)) {
    return { ok: false, error: 'URI terlalu panjang atau mengandung karakter kontrol.' };
  }

  let parsed;
  try {
    parsed = new URL(line);
  } catch {
    return { ok: false, error: 'Format URI tidak valid.' };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (!ALLOWED_SCHEMES.has(scheme)) {
    return {
      ok: false,
      error: `Skema "${scheme}" tidak didukung untuk node Hybrid VPS (gunakan vless:// REALITY, hysteria2://, anytls://, atau ss:// + shadow-tls v3).`,
    };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!validHost(host)) {
    return { ok: false, error: 'Host server VPS tidak valid atau merupakan alamat lokal.' };
  }
  const port = validPort(parsed.port, 443);
  if (!port) {
    return { ok: false, error: 'Port server VPS harus antara 1 dan 65535.' };
  }

  const q = parsed.searchParams;

  if (scheme === 'vless:') {
    const security = (q.get('security') || '').toLowerCase();
    const pbk = (q.get('pbk') || '').trim();
    if (security !== 'reality' || !pbk) {
      return { ok: false, error: 'Node VLESS eksternal wajib memakai security=reality dan parameter pbk.' };
    }
    const uuid = decodeURIComponent(parsed.username || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) {
      return { ok: false, error: 'UUID VLESS REALITY tidak valid.' };
    }
    const sni = (q.get('sni') || 'www.microsoft.com').trim();
    const sid = (q.get('sid') || '').trim();
    const flow = (q.get('flow') || 'xtls-rprx-vision').trim();
    const fp = normalizeFp(q.get('fp'));
    const tag = cleanTag(parsed.hash, `VPS-REALITY-${index + 1}`);
    return {
      ok: true,
      node: {
        kind: 'vless-reality',
        plane: 'tcp',
        tag,
        server: host,
        port,
        uuid,
        sni,
        pbk,
        sid,
        flow,
        fp,
        uri: line,
      },
    };
  }

  if (scheme === 'hysteria2:' || scheme === 'hy2:') {
    const password = decodeURIComponent(parsed.username || '').trim();
    if (!password) {
      return { ok: false, error: 'Password Hysteria2 wajib diisi.' };
    }
    const sni = (q.get('sni') || host).trim();
    const obfs = (q.get('obfs') || '').trim().toLowerCase();
    const obfsPassword = (q.get('obfs-password') || '').trim();
    const upMbps = Math.max(1, Math.min(10000, Number(q.get('upmbps') || q.get('up')) || 50));
    const downMbps = Math.max(1, Math.min(10000, Number(q.get('downmbps') || q.get('down')) || 200));
    const insecure = q.get('insecure') === '1' || q.get('insecure') === 'true';
    const tag = cleanTag(parsed.hash, `VPS-HY2-${index + 1}`);
    return {
      ok: true,
      node: {
        kind: 'hysteria2',
        plane: 'udp',
        tag,
        server: host,
        port,
        password,
        sni,
        obfs: obfs === 'salamander' ? 'salamander' : '',
        obfsPassword,
        upMbps,
        downMbps,
        insecure,
        uri: line,
      },
    };
  }

  if (scheme === 'anytls:') {
    const password = decodeURIComponent(parsed.username || '').trim();
    if (!password) {
      return { ok: false, error: 'Password AnyTLS wajib diisi.' };
    }
    const sni = (q.get('sni') || host).trim();
    const fp = normalizeFp(q.get('fp'));
    const insecure = q.get('insecure') === '1' || q.get('insecure') === 'true';
    const tag = cleanTag(parsed.hash, `VPS-AnyTLS-${index + 1}`);
    return {
      ok: true,
      node: {
        kind: 'anytls',
        plane: 'tcp',
        tag,
        server: host,
        port,
        password,
        sni,
        fp,
        insecure,
        uri: line,
      },
    };
  }

  if (scheme === 'ss:') {
    const pluginRaw = q.get('plugin') || '';
    const stls = parseShadowTlsPlugin(pluginRaw);
    if (!stls) {
      return { ok: false, error: 'Node ss:// eksternal wajib menyertakan plugin=shadow-tls;version=3;host=...;password=...' };
    }
    let method = '';
    let password = '';
    if (parsed.password) {
      method = decodeURIComponent(parsed.username || '').trim();
      password = decodeURIComponent(parsed.password || '').trim();
    } else if (parsed.username) {
      try {
        const decoded = decodeBase64UrlSafe(decodeURIComponent(parsed.username));
        const colon = decoded.indexOf(':');
        if (colon > 0) {
          method = decoded.slice(0, colon).trim();
          password = decoded.slice(colon + 1).trim();
        }
      } catch {
        return { ok: false, error: 'Kredensial Base64 Shadowsocks tidak valid.' };
      }
    }
    if (!method || !password) {
      return { ok: false, error: 'Method dan password Shadowsocks wajib diisi.' };
    }
    const tag = cleanTag(parsed.hash, `VPS-ShadowTLS-${index + 1}`);
    return {
      ok: true,
      node: {
        kind: 'shadowtls-v3',
        plane: 'tcp',
        tag,
        server: host,
        port,
        method,
        password,
        shadowtlsHost: stls.host,
        shadowtlsPassword: stls.password,
        uri: line,
      },
    };
  }

  return { ok: false, error: 'Protokol tidak dikenali.' };
}

/**
 * Validates and deduplicates an array or newline-delimited list of external VPS URIs.
 * Ensures unique tags so Clash/Mihomo and Sing-box configs never collide.
 */
export function parseExternalVpsNodes(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/\r?\n/)
      : [];

  const nodes = [];
  const errors = [];
  const seenUris = new Set();
  const seenTags = new Set();

  for (let i = 0; i < rawList.length; i++) {
    const line = String(rawList[i] || '').trim();
    if (!line || line.startsWith('#')) continue;
    if (seenUris.has(line)) continue;
    if (nodes.length >= MAX_EXTERNAL_VPS_NODES) {
      errors.push(`Maksimal ${MAX_EXTERNAL_VPS_NODES} node Hybrid VPS; baris ke-${i + 1} diabaikan.`);
      break;
    }
    const res = parseExternalVpsUri(line, nodes.length);
    if (!res.ok) {
      errors.push(`Baris ${i + 1}: ${res.error}`);
      continue;
    }
    let tag = res.node.tag;
    let suffix = 2;
    while (seenTags.has(tag)) {
      tag = `${res.node.tag.slice(0, 58)}-${suffix++}`;
    }
    seenTags.add(tag);
    seenUris.add(line);
    nodes.push({ ...res.node, tag });
  }

  return { nodes, errors };
}

/**
 * Emits Clash/Mihomo YAML lines for a single parsed external VPS node.
 */
export function toClashProxyLines(node, yamlStr) {
  const qName = yamlStr(node.tag);
  if (node.kind === 'vless-reality') {
    return [
      `  - name: ${qName}`,
      `    type: vless`,
      `    server: ${yamlStr(node.server)}`,
      `    port: ${node.port}`,
      `    uuid: ${yamlStr(node.uuid)}`,
      `    network: tcp`,
      `    tls: true`,
      `    udp: true`,
      ...(node.flow ? [`    flow: ${yamlStr(node.flow)}`] : []),
      `    servername: ${yamlStr(node.sni)}`,
      `    reality-opts:`,
      `      public-key: ${yamlStr(node.pbk)}`,
      ...(node.sid ? [`      short-id: ${yamlStr(node.sid)}`] : []),
      `    client-fingerprint: ${yamlStr(node.fp)}`,
    ];
  }

  if (node.kind === 'hysteria2') {
    return [
      `  - name: ${qName}`,
      `    type: hysteria2`,
      `    server: ${yamlStr(node.server)}`,
      `    port: ${node.port}`,
      `    password: ${yamlStr(node.password)}`,
      `    sni: ${yamlStr(node.sni)}`,
      `    up: ${yamlStr(`${node.upMbps} Mbps`)}`,
      `    down: ${yamlStr(`${node.downMbps} Mbps`)}`,
      ...(node.obfs ? [`    obfs: ${yamlStr(node.obfs)}`, `    obfs-password: ${yamlStr(node.obfsPassword)}`] : []),
      `    skip-cert-verify: ${node.insecure ? 'true' : 'false'}`,
    ];
  }

  if (node.kind === 'anytls') {
    return [
      `  - name: ${qName}`,
      `    type: anytls`,
      `    server: ${yamlStr(node.server)}`,
      `    port: ${node.port}`,
      `    password: ${yamlStr(node.password)}`,
      `    sni: ${yamlStr(node.sni)}`,
      `    client-fingerprint: ${yamlStr(node.fp)}`,
      `    udp: true`,
      `    idle-session-check-interval: 30`,
      `    idle-session-timeout: 30`,
      `    min-idle-session: 0`,
      `    skip-cert-verify: ${node.insecure ? 'true' : 'false'}`,
    ];
  }

  if (node.kind === 'shadowtls-v3') {
    return [
      `  - name: ${qName}`,
      `    type: ss`,
      `    server: ${yamlStr(node.server)}`,
      `    port: ${node.port}`,
      `    cipher: ${yamlStr(node.method)}`,
      `    password: ${yamlStr(node.password)}`,
      `    udp: true`,
      `    plugin: shadow-tls`,
      `    plugin-opts:`,
      `      host: ${yamlStr(node.shadowtlsHost)}`,
      `      password: ${yamlStr(node.shadowtlsPassword)}`,
      `      version: 3`,
    ];
  }

  return [];
}

/**
 * Emits Sing-box 1.12+ outbound objects for a single parsed external VPS node.
 * Note: ShadowTLS V3 returns two outbounds (transport wrapper + Shadowsocks detour).
 */
export function toSingboxOutbounds(node) {
  if (node.kind === 'vless-reality') {
    return [
      {
        type: 'vless',
        tag: node.tag,
        server: node.server,
        server_port: node.port,
        uuid: node.uuid,
        ...(node.flow ? { flow: node.flow } : {}),
        tls: {
          enabled: true,
          server_name: node.sni,
          utls: { enabled: true, fingerprint: node.fp },
          reality: {
            enabled: true,
            public_key: node.pbk,
            short_id: node.sid || '',
          },
        },
      },
    ];
  }

  if (node.kind === 'hysteria2') {
    const out = {
      type: 'hysteria2',
      tag: node.tag,
      server: node.server,
      server_port: node.port,
      up_mbps: node.upMbps,
      down_mbps: node.downMbps,
      password: node.password,
      tls: {
        enabled: true,
        server_name: node.sni,
        ...(node.insecure ? { insecure: true } : {}),
      },
    };
    if (node.obfs) {
      out.obfs = { type: node.obfs, password: node.obfsPassword };
    }
    return [out];
  }

  if (node.kind === 'anytls') {
    return [
      {
        type: 'anytls',
        tag: node.tag,
        server: node.server,
        server_port: node.port,
        password: node.password,
        idle_session_check_interval: '30s',
        idle_session_timeout: '30s',
        min_idle_session: 0,
        tls: {
          enabled: true,
          server_name: node.sni,
          ...(node.insecure ? { insecure: true } : {}),
          utls: { enabled: true, fingerprint: node.fp },
        },
      },
    ];
  }

  if (node.kind === 'shadowtls-v3') {
    const wrapperTag = `${node.tag}-stls`;
    return [
      {
        type: 'shadowtls',
        tag: wrapperTag,
        server: node.server,
        server_port: node.port,
        version: 3,
        password: node.shadowtlsPassword,
        tls: {
          enabled: true,
          server_name: node.shadowtlsHost,
          utls: { enabled: true, fingerprint: 'chrome' },
        },
      },
      {
        type: 'shadowsocks',
        tag: node.tag,
        method: node.method,
        password: node.password,
        detour: wrapperTag,
      },
    ];
  }

  return [];
}
