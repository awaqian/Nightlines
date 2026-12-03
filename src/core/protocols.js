import { connectChain, isStructuredChainConfig, parseChainProxy } from './chain.js';
import { getMemoizedVmessUserTable, parseVmessAeadHeader } from './vmess.js';
/**
 * NIGHTLINES — Hardened Multi-Protocol Relay Engine (VLESS + VMess AEAD + Trojan + DoH + ProxyIP/NAT64/Chain).
 *
 * Every socket (`opened`/`closed`), WebSocket (`send`/`close`), ReadableStream controller,
 * writer lock, timeout timer, and background promise is explicitly guarded against
 * unhandled rejections and race conditions.
 */

import {
  DEFAULT_NAT64_PREFIXES,
  DEFAULT_PROXY_IPS,
  GAMING_PROXY_IPS_SG_JP,
  PANEL_VERSION,
  evaluateUserStatus,
  recordTraffic,
} from './storage.js';
import { DEC, ENC, safeDecodeURIComponent, sha224Hex, utf8ToBase64 } from './crypto.js';

const WS_OPEN = 1;
const WS_CLOSING = 2;

const FALLBACK_HTTP_STATUSES = new Set([403, 429]);
const ROUTE_LOG_MAX = 30;
const routeTelemetry = {
  counts: { direct: 0, chain: 0, proxyip: 0, nat64: 0, none: 0 },
  recent: [],
};

export const OUTBOUND_HEALTH_TTL_SEC = 60;
export const HEDGED_DIAL_DELAY_MS = 350;
export const GAMING_HEDGED_DIAL_DELAY_MS = 220;
export const TCP_CONNECT_OPTIONS = Object.freeze({ allowHalfOpen: true });
const OUTBOUND_HEALTH_CACHE_ORIGIN = 'https://health.nightlines.internal';

// Bounded in-memory DoH cache (saves upstream subrequests & cuts DNS latency to <1ms)
const DOH_WIRE_CACHE = new Map();
const DOH_JSON_CACHE = new Map();
const DOH_WIRE_MAX = 512;
const DOH_JSON_MAX = 256;
const DOH_DEFAULT_TTL_MS = 120_000;
const dohStats = { hits: 0, misses: 0 };

export const DOH_MAX_QUERY_BYTES = 4096;
export const DOH_MIN_QUERY_BYTES = 12;
export const DOH_DEFAULT_DAILY_LIMIT = 2000;
export const DOH_BURST_PER_MIN = 120;
const DOH_TOKEN_QUOTA_MAX = 512;
const DOH_TOKEN_QUOTA = new Map();
const dohQuotaStats = { allowed: 0, blockedDaily: 0, blockedBurst: 0, blockedOversize: 0 };

export function resetDoHQuotaStats() {
  DOH_TOKEN_QUOTA.clear();
  dohQuotaStats.allowed = 0;
  dohQuotaStats.blockedDaily = 0;
  dohQuotaStats.blockedBurst = 0;
  dohQuotaStats.blockedOversize = 0;
}

export function checkAndRecordDoHQuota(
  tokenKey,
  { dailyLimit = DOH_DEFAULT_DAILY_LIMIT, burstPerMin = DOH_BURST_PER_MIN, now = Date.now() } = {}
) {
  const safeDaily = Math.max(50, Math.min(10000, Math.round(Number(dailyLimit) || DOH_DEFAULT_DAILY_LIMIT)));
  const safeBurst = Math.max(10, Math.min(600, Math.round(Number(burstPerMin) || DOH_BURST_PER_MIN)));
  const key = String(tokenKey || 'anon').slice(0, 64);
  const day = new Date(now).toISOString().slice(0, 10);
  const minWindow = Math.floor(now / 60_000);

  if (DOH_TOKEN_QUOTA.size >= DOH_TOKEN_QUOTA_MAX && !DOH_TOKEN_QUOTA.has(key)) {
    for (const [k, v] of DOH_TOKEN_QUOTA.entries()) {
      if (v.day !== day) DOH_TOKEN_QUOTA.delete(k);
      if (DOH_TOKEN_QUOTA.size < DOH_TOKEN_QUOTA_MAX / 2) break;
    }
    if (DOH_TOKEN_QUOTA.size >= DOH_TOKEN_QUOTA_MAX) {
      const oldest = DOH_TOKEN_QUOTA.keys().next().value;
      if (oldest !== undefined) DOH_TOKEN_QUOTA.delete(oldest);
    }
  }

  const prev = DOH_TOKEN_QUOTA.get(key);
  const rec = prev && prev.day === day
    ? { day, dailyCount: prev.dailyCount, minWindow: prev.minWindow, minCount: prev.minCount }
    : { day, dailyCount: 0, minWindow, minCount: 0 };
  if (rec.minWindow !== minWindow) {
    rec.minWindow = minWindow;
    rec.minCount = 0;
  }

  if (rec.dailyCount >= safeDaily) {
    dohQuotaStats.blockedDaily++;
    const nextMidnight = Date.UTC(
      Number(day.slice(0, 4)),
      Number(day.slice(5, 7)) - 1,
      Number(day.slice(8, 10)) + 1
    );
    const retrySec = Math.max(60, Math.ceil((nextMidnight - now) / 1000));
    DOH_TOKEN_QUOTA.set(key, rec);
    return { allowed: false, reason: 'daily_quota', used: rec.dailyCount, limit: safeDaily, remaining: 0, retrySec };
  }

  if (rec.minCount >= safeBurst) {
    dohQuotaStats.blockedBurst++;
    const retrySec = Math.max(1, Math.min(60, Math.ceil(((minWindow + 1) * 60_000 - now) / 1000)));
    DOH_TOKEN_QUOTA.set(key, rec);
    return { allowed: false, reason: 'burst_limit', used: rec.dailyCount, limit: safeDaily, remaining: Math.max(0, safeDaily - rec.dailyCount), retrySec };
  }

  rec.dailyCount += 1;
  rec.minCount += 1;
  dohQuotaStats.allowed++;
  DOH_TOKEN_QUOTA.set(key, rec);
  return {
    allowed: true,
    used: rec.dailyCount,
    limit: safeDaily,
    remaining: Math.max(0, safeDaily - rec.dailyCount),
  };
}

// Bounded ProxyIP RTT score cache so fastest healthy SG/SEA relay is dialed first
const PROXY_RTT_CACHE = new Map();
const PROXY_RTT_MAX = 64;
const PROXY_RTT_TTL_MS = 300_000;

export function getDoHCacheStats() {
  return {
    hits: dohStats.hits,
    misses: dohStats.misses,
    wireEntries: DOH_WIRE_CACHE.size,
    jsonEntries: DOH_JSON_CACHE.size,
    proxyRttEntries: PROXY_RTT_CACHE.size,
    quota: {
      ...dohQuotaStats,
      trackedTokens: DOH_TOKEN_QUOTA.size,
    },
  };
}

function recordProxyRtt(endpoint, rttMs) {
  const key = String(endpoint || '').trim().toLowerCase();
  if (!key || !Number.isFinite(rttMs) || rttMs <= 0) return;
  if (PROXY_RTT_CACHE.size >= PROXY_RTT_MAX && !PROXY_RTT_CACHE.has(key)) {
    const oldest = PROXY_RTT_CACHE.keys().next().value;
    if (oldest) PROXY_RTT_CACHE.delete(oldest);
  }
  const prev = PROXY_RTT_CACHE.get(key);
  const smoothed = prev ? Math.round(prev.ms * 0.6 + rttMs * 0.4) : Math.round(rttMs);
  PROXY_RTT_CACHE.set(key, { ms: smoothed, at: Date.now() });
}

function getCachedProxyRtt(endpoint) {
  const key = String(endpoint || '').trim().toLowerCase();
  const entry = PROXY_RTT_CACHE.get(key);
  if (!entry) return Infinity;
  if (Date.now() - entry.at > PROXY_RTT_TTL_MS) {
    PROXY_RTT_CACHE.delete(key);
    return Infinity;
  }
  return entry.ms;
}

function dnsWireCacheKey(endpoint, wireBytes) {
  if (!wireBytes || wireBytes.byteLength < 12) return '';
  const body = wireBytes.subarray(2);
  let bin = '';
  for (let i = 0; i < body.length; i++) bin += String.fromCharCode(body[i]);
  return `${endpoint}|${btoa(bin)}`;
}

function setBoundedMap(map, key, value, maxSize) {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
const OUTBOUND_HEALTH_L1_MAX = 64;
const outboundHealthL1 = new Map();

export const ADAPTIVE_STAGE_TIMEOUTS = Object.freeze({
  standard: Object.freeze({
    direct: Object.freeze({ connectMs: 1800, firstByteMs: 2200 }),
    chain: Object.freeze({ connectMs: 4500, firstByteMs: 5000, strictConnectMs: 5500 }),
    proxyip: Object.freeze({ connectMs: 1600, firstByteMs: 2000 }),
    nat64: Object.freeze({ connectMs: 2200, firstByteMs: 0 }),
  }),
  gaming: Object.freeze({
    direct: Object.freeze({ connectMs: 900, firstByteMs: 1200 }),
    chain: Object.freeze({ connectMs: 2500, firstByteMs: 3000, strictConnectMs: 3500 }),
    proxyip: Object.freeze({ connectMs: 950, firstByteMs: 1250 }),
    nat64: Object.freeze({ connectMs: 1400, firstByteMs: 0 }),
  }),
});

export function resolveStageTimeout(stepType, { settings = {}, mode = 'primary', deps = null } = {}) {
  const profile = settings.gamingPreset ? ADAPTIVE_STAGE_TIMEOUTS.gaming : ADAPTIVE_STAGE_TIMEOUTS.standard;
  const base = profile[stepType] || profile.direct;
  let connectMs = stepType === 'chain' && (mode === 'primary' || mode === 'strict') && base.strictConnectMs
    ? (settings.gamingPreset ? base.connectMs : base.strictConnectMs)
    : base.connectMs;
  let firstByteMs = base.firstByteMs || 0;

  const customStage = deps?.stageTimeouts?.[stepType];
  if (typeof customStage === 'number' && customStage > 0) {
    connectMs = customStage;
    firstByteMs = firstByteMs > 0 ? customStage : 0;
  } else if (customStage && typeof customStage === 'object') {
    if (Number(customStage.connectMs) > 0) connectMs = Number(customStage.connectMs);
    if (Number(customStage.firstByteMs) >= 0) firstByteMs = Number(customStage.firstByteMs);
  } else if (Number(deps?.dialTimeoutMs) > 0) {
    const cap = Number(deps.dialTimeoutMs);
    connectMs = Math.min(connectMs, cap);
    if (firstByteMs > 0) firstByteMs = Math.min(firstByteMs, cap);
  }
  return { connectMs, firstByteMs };
}

function outboundHealthKey(kind, rawId) {
  const clean = String(rawId || '').trim();
  if (!clean) return '';
  if (kind === 'chain') return `chain:${sha224Hex(clean).slice(0, 32)}`;
  return `${kind}:${clean.toLowerCase()}`;
}

function getHealthCacheHandle(deps) {
  if (deps && Object.prototype.hasOwnProperty.call(deps, 'healthCache')) {
    return deps.healthCache || null;
  }
  try {
    if (typeof caches !== 'undefined' && caches && caches.default) {
      return caches.default;
    }
  } catch {
    /* ignore restricted runtime globals */
  }
  return null;
}

function healthCacheRequest(key) {
  return new Request(`${OUTBOUND_HEALTH_CACHE_ORIGIN}/dead/${encodeURIComponent(key)}`, { method: 'GET' });
}

export async function isOutboundRouteDead(kind, rawId, { deps = null, now = Date.now(), ttlSec = OUTBOUND_HEALTH_TTL_SEC } = {}) {
  const key = outboundHealthKey(kind, rawId);
  if (!key) return { dead: false };
  const hasInjectedCache = Boolean(deps && Object.prototype.hasOwnProperty.call(deps, 'healthCache'));

  if (!hasInjectedCache) {
    const l1 = outboundHealthL1.get(key);
    if (l1) {
      if (l1.expiresAt > now) {
        return { dead: true, reason: l1.reason || 'cached dead', source: 'memory' };
      }
      outboundHealthL1.delete(key);
    }
  }

  const cache = getHealthCacheHandle(deps);
  if (cache && typeof cache.match === 'function') {
    try {
      const hit = await cache.match(healthCacheRequest(key));
      if (hit) {
        let data = null;
        try { data = await hit.json(); } catch {}
        const effectiveTtlMs = (Number(data?.ttlSec) || ttlSec) * 1000;
        const at = Number(data?.at) || 0;
        if (!at || now - at < effectiveTtlMs) {
          const reason = data?.reason || 'cached dead';
          if (!hasInjectedCache) {
            outboundHealthL1.set(key, { expiresAt: (at || now) + effectiveTtlMs, reason });
          }
          return { dead: true, reason, source: 'cache' };
        }
      }
    } catch {
      /* ignore Cache API read errors */
    }
  }
  return { dead: false };
}

export async function markOutboundRouteDead(kind, rawId, reason = '', { deps = null, ctx = null, ttlSec = OUTBOUND_HEALTH_TTL_SEC, now = Date.now() } = {}) {
  const key = outboundHealthKey(kind, rawId);
  if (!key) return;
  const safeReason = String(reason || 'unreachable').slice(0, 96);
  const hasInjectedCache = Boolean(deps && Object.prototype.hasOwnProperty.call(deps, 'healthCache'));

  if (!hasInjectedCache) {
    if (outboundHealthL1.size >= OUTBOUND_HEALTH_L1_MAX && !outboundHealthL1.has(key)) {
      const oldest = outboundHealthL1.keys().next().value;
      if (oldest !== undefined) outboundHealthL1.delete(oldest);
    }
    outboundHealthL1.set(key, { expiresAt: now + ttlSec * 1000, reason: safeReason });
  }

  const cache = getHealthCacheHandle(deps);
  if (cache && typeof cache.put === 'function') {
    try {
      const req = healthCacheRequest(key);
      const res = new Response(
        JSON.stringify({ dead: true, at: now, ttlSec, reason: safeReason }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': `public, max-age=${ttlSec}`,
          },
        }
      );
      const putPromise = Promise.resolve(cache.put(req, res)).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(putPromise);
      } else if (hasInjectedCache) {
        await putPromise;
      }
    } catch {
      /* ignore Cache API write errors */
    }
  }
}

async function clearOutboundRouteDead(kind, rawId, { deps = null, ctx = null } = {}) {
  const key = outboundHealthKey(kind, rawId);
  if (!key) return;
  const hasInjectedCache = Boolean(deps && Object.prototype.hasOwnProperty.call(deps, 'healthCache'));
  if (!hasInjectedCache) outboundHealthL1.delete(key);
  const cache = getHealthCacheHandle(deps);
  if (cache && typeof cache.delete === 'function') {
    try {
      const delPromise = Promise.resolve(cache.delete(healthCacheRequest(key))).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(delPromise);
      } else if (hasInjectedCache) {
        await delPromise;
      }
    } catch {
      /* ignore Cache API delete errors */
    }
  }
}

export function clearOutboundHealthCache() {
  outboundHealthL1.clear();
}

export function normalizeChainMode(settings = {}) {
  // Chain is ALWAYS Primary & Fail-Closed (Anti-Leak), never inside the fallback queue
  if (settings && String(settings.chainProxy || '').trim()) return 'primary';
  return 'primary';
}

export function detectFallbackHttpStatus(bytes) {
  if (!bytes || bytes.byteLength < 12) return 0;
  // Fast ASCII check for "HTTP/1."
  if (
    bytes[0] !== 0x48 || bytes[1] !== 0x54 || bytes[2] !== 0x54 ||
    bytes[3] !== 0x50 || bytes[4] !== 0x2f || bytes[5] !== 0x31 || bytes[6] !== 0x2e
  ) {
    return 0;
  }
  const head = DEC.decode(bytes.subarray(0, Math.min(bytes.byteLength, 32)));
  const m = head.match(/^HTTP\/1\.[01]\s+(\d{3})\b/);
  if (!m) return 0;
  const code = Number(m[1]);
  return FALLBACK_HTTP_STATUSES.has(code) ? code : 0;
}

function isPotentialHttpStatusPrefix(bytes) {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength >= 12) return false;
  const sig = 'HTTP/1.';
  const checkLen = Math.min(bytes.byteLength, sig.length);
  for (let i = 0; i < checkLen; i++) {
    if (bytes[i] !== sig.charCodeAt(i)) return false;
  }
  return true;
}

function recordRouteTelemetry({ route, mode, target, ok, attempts, error = '' }) {
  const key = Object.prototype.hasOwnProperty.call(routeTelemetry.counts, route) ? route : 'none';
  routeTelemetry.counts[key] += 1;
  const compactAttempts = (Array.isArray(attempts) ? attempts : []).map((a) => ({
    route: a.route,
    ok: Boolean(a.ok),
    ...(a.skipped ? { skipped: true } : {}),
    ...(a.status ? { status: a.status } : {}),
    ...(a.reason ? { reason: String(a.reason).slice(0, 96) } : {}),
  }));
  const entry = {
    ts: Date.now(),
    'x-nightlines-route': key,
    route: key,
    mode: mode || 'direct',
    target: String(target || '').slice(0, 120),
    ok: Boolean(ok),
    fallbackUsed: compactAttempts.some((a) => !a.ok) && Boolean(ok),
    attempts: compactAttempts,
    ...(error ? { error: String(error).slice(0, 200) } : {}),
  };
  routeTelemetry.recent.unshift(entry);
  if (routeTelemetry.recent.length > ROUTE_LOG_MAX) {
    routeTelemetry.recent.length = ROUTE_LOG_MAX;
  }
  try {
    console.log(JSON.stringify({
      event: 'nightlines_route',
      'x-nightlines-route': key,
      mode: entry.mode,
      target: entry.target,
      ok: entry.ok,
      fallbackUsed: entry.fallbackUsed,
      tried: compactAttempts.map((a) => a.route),
    }));
  } catch {
    /* ignore console errors in restricted runtimes */
  }
  return entry;
}

export function getRecentRouteTelemetry() {
  return {
    counts: { ...routeTelemetry.counts },
    recent: routeTelemetry.recent.map((e) => ({ ...e, attempts: e.attempts.map((a) => ({ ...a })) })),
  };
}

export function resetRouteTelemetry() {
  routeTelemetry.counts = { direct: 0, chain: 0, proxyip: 0, nat64: 0, none: 0 };
  routeTelemetry.recent = [];
}

/**
 * Optional Workers Analytics Engine telemetry (`[[analytics_engine_datasets]]`).
 * Strict zero-cost no-op when binding (`env.NL_ANALYTICS` / `env.ANALYTICS`) is absent.
 */
export function emitRouteAnalytics(env, metric = {}) {
  try {
    const ae = env?.NL_ANALYTICS || env?.ANALYTICS;
    if (!ae || typeof ae.writeDataPoint !== 'function') return false;
    const route = String(metric.route || 'none').slice(0, 32);
    const mode = String(metric.mode || 'direct').slice(0, 24);
    const transport = String(metric.transport || 'ws').slice(0, 24);
    const ok = Boolean(metric.ok);
    const target = String(metric.target || '').slice(0, 96);
    const error = String(metric.error || '').slice(0, 128);
    const rttMs = Math.max(0, Number(metric.rttMs) || 0);
    const attempts = Math.max(0, Number(metric.attempts) || 0);
    const upBytes = Math.max(0, Number(metric.upBytes) || 0);
    const downBytes = Math.max(0, Number(metric.downBytes) || 0);
    ae.writeDataPoint({
      indexes: [route],
      blobs: [route, mode, transport, ok ? 'ok' : 'fail', target, error],
      doubles: [rttMs, ok ? 1 : 0, attempts, upBytes, downBytes],
    });
    return true;
  } catch {
    return false;
  }
}

async function awaitOpenedWithTimeout(sock, timeoutMs = 7000, signal = null) {
  if (!sock || !sock.opened) return;
  if (typeof sock.opened.catch === 'function') sock.opened.catch(() => {});
  if (signal?.aborted) throw new Error('Connect aborted');
  let tid = null;
  let onAbort = null;
  try {
    await Promise.race([
      sock.opened,
      new Promise((_, reject) => {
        tid = setTimeout(() => reject(new Error(`Connect timeout (${timeoutMs}ms)`)), timeoutMs);
        if (signal && typeof signal.addEventListener === 'function') {
          onAbort = () => reject(new Error('Connect aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (tid) clearTimeout(tid);
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

let cachedConnectFn = null;
async function getSocketConnect() {
  if (cachedConnectFn) return cachedConnectFn;
  try {
    const spec = ['cloudflare', 'sockets'].join(':');
    const mod = await import(spec);
    if (!mod || typeof mod.connect !== 'function') {
      throw new Error('socket connect unavailable');
    }
    cachedConnectFn = mod.connect;
    return cachedConnectFn;
  } catch (err) {
    throw new Error(
      `Modul jaringan tidak aktif (atur Compatibility Date di Settings ke 2024-09-23 atau lebih baru): ${err?.message || err}`
    );
  }
}

function isValidSocketHost(host) {
  if (!host || host.length > 255) return false;
  if(host.includes(':')&&!host.includes('['))return /^[0-9a-fA-F:.]+$/.test(host);
  if (host.startsWith('[') && host.endsWith(']')) {
    return /^\[[0-9a-fA-F:.]+\]$/.test(host);
  }
  return /^[a-zA-Z0-9._-]+$/.test(host);
}

/**
 * Safely open a Cloudflare TCP socket via lazy `cloudflare:sockets` import and
 * disarm asynchronous `.opened`/`.closed` unhandled promise rejections.
 */
async function safeConnect(hostname, port, options) {
  const cleanHost = String(hostname || '').trim().replace(/^\[|\]$/g,'');
  const cleanPort = Number(port);
  if (!isValidSocketHost(cleanHost) || !Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
    throw new Error(`Invalid target endpoint: ${cleanHost}:${port}`);
  }
  const connectFn = await getSocketConnect();
  const sockOpts = { allowHalfOpen: true, ...(options && typeof options === 'object' ? options : {}) };
  const sock = connectFn({ hostname: cleanHost, port: cleanPort }, sockOpts);
  if (sock && sock.opened && typeof sock.opened.catch === 'function') {
    sock.opened.catch(() => {});
  }
  if (sock && sock.closed && typeof sock.closed.catch === 'function') {
    sock.closed.catch(() => {});
  }
  return sock;
}

export function hasVpcBinding(env) {
  return Boolean(env && env.NL_VPC && typeof env.NL_VPC.connect === 'function');
}

export function isVpcChainEnabled(settings) {
  return Boolean(settings && settings.chainViaVpc === true);
}

export function parseVpcHostOverride(rawHost) {
  const raw = String(rawHost || '').trim();
  if (!raw) return null;
  const stripped = raw.replace(/^(?:socks4a?|socks5h?|socks|tcp|https?):\/\//i, '').replace(/\/.*$/, '').trim();
  if (!stripped || /[\r\n\0\s]/.test(stripped)) return null;
  let host = stripped;
  let port = null;
  if (stripped.startsWith('[')) {
    const m = stripped.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!m) return null;
    host = m[1];
    if (m[2] !== undefined) {
      port = Number(m[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
  } else {
    const colonCount = (stripped.match(/:/g) || []).length;
    if (colonCount === 1) {
      const idx = stripped.lastIndexOf(':');
      const portPart = stripped.slice(idx + 1);
      if (!/^\d+$/.test(portPart)) return null;
      port = Number(portPart);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      host = stripped.slice(0, idx);
    }
  }
  const cleanHost = host.trim().replace(/^\[|\]$/g, '');
  if (!isValidSocketHost(cleanHost)) return null;
  return { host: cleanHost, port };
}

/**
 * Return a `connect(host, port, opts)`-compatible dialer backed by a Workers VPC Networks binding (`env.NL_VPC`).
 * Plaintext TCP only; rejects missing binding or TLS (`secureTransport: 'on'`) fail-closed without public fallback.
 */
export function getVpcConnect(env, hostOverride = '') {
  if (!hasVpcBinding(env)) {
    throw new Error('Binding VPC NL_VPC tidak ditemukan — deploy Worker dengan binding [[vpc_networks]] binding = "NL_VPC".');
  }
  const rawOverride = String(hostOverride || '').trim();
  const override = rawOverride ? parseVpcHostOverride(rawOverride) : null;
  if (rawOverride && !override) {
    throw new Error('Host internal VPC tidak valid.');
  }
  const vpcBinding = env.NL_VPC;
  return async function vpcConnect(hostname, port, options) {
    if (options?.secureTransport === 'on') {
      throw new Error('Chain HTTPS (TLS) tidak didukung pada mode VPC — Workers VPC connect() hanya mendukung TCP plaintext (gunakan SOCKS4/SOCKS5).');
    }
    const targetHost = override?.host || hostname;
    const targetPort = override?.port || port;
    const cleanHost = String(targetHost || '').trim().replace(/^\[|\]$/g, '');
    const cleanPort = Number(targetPort);
    if (!isValidSocketHost(cleanHost) || !Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
      throw new Error(`Invalid VPC target endpoint: ${cleanHost}:${targetPort}`);
    }
    const address = cleanHost.includes(':') ? `[${cleanHost}]:${cleanPort}` : `${cleanHost}:${cleanPort}`;
    const sock = await vpcBinding.connect(address);
    if (sock && sock.opened && typeof sock.opened.catch === 'function') {
      sock.opened.catch(() => {});
    }
    if (sock && sock.closed && typeof sock.closed.catch === 'function') {
      sock.closed.catch(() => {});
    }
    return sock;
  };
}

async function dialChainRuntime(spec, targetHost, targetPort, timeoutMs, signal, { settings, env, deps, connectFn }) {
  if (isVpcChainEnabled(settings)) {
    const parsed = parseChainProxy(spec);
    if (parsed && parsed.protocol === 'https') {
      throw new Error('Chain HTTPS (https://) tidak didukung saat mode VPC aktif — Workers VPC connect() hanya mendukung TCP plaintext (gunakan SOCKS4/SOCKS5).');
    }
    const vpcDialFn = typeof deps?.vpcConnect === 'function'
      ? deps.vpcConnect
      : getVpcConnect(env, settings?.chainVpcHost || '');
    return connectChain(spec, targetHost, targetPort, vpcDialFn, timeoutMs, signal);
  }
  return connectChain(spec, targetHost, targetPort, connectFn, timeoutMs, signal);
}

function safeCloseSocket(sock) {
  if (!sock) return;
  try {
    const p = sock.close();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {});
    }
  } catch {
    /* ignore already-closed socket */
  }
}

function safeCloseWS(ws) {
  if (!ws) return;
  try {
    if (ws.readyState === WS_OPEN || ws.readyState === WS_CLOSING) {
      ws.close(1000, 'closed');
    }
  } catch {
    /* ignore */
  }
}

function safeSendWS(ws, payload) {
  if (!ws || ws.readyState !== WS_OPEN) return false;
  try {
    ws.send(payload);
    return true;
  } catch {
    safeCloseWS(ws);
    return false;
  }
}

async function safeWriteSocket(sock, bytes) {
  if (!sock || !sock.writable || !bytes || bytes.byteLength === 0) return;
  let writer = null;
  try {
    if (sock.opened) await sock.opened;
    writer = sock.writable.getWriter();
    if (writer.closed && typeof writer.closed.catch === 'function') writer.closed.catch(() => {});
    if (writer.ready && typeof writer.ready.catch === 'function') writer.ready.catch(() => {});
    await writer.write(bytes);
  } finally {
    if (writer) {
      try {
        writer.releaseLock();
      } catch {
        /* ignore */
      }
    }
  }
}

async function fetchWithTimeout(input, init = {}, timeoutMs = 8000, parentSignal = null) {
  const ctrl = new AbortController();
  const onParentAbort = () => {
    try { ctrl.abort(parentSignal.reason); } catch {}
  };
  if (parentSignal && typeof parentSignal.addEventListener === 'function') {
    if (parentSignal.aborted) {
      onParentAbort();
      throw new Error('Request aborted');
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const tid = setTimeout(() => {
    try { ctrl.abort(); } catch {}
  }, timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(tid);
    if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

export function parseEndpoint(raw, fallbackPort = 443) {
  const clean = String(raw || '').split('#')[0].trim();
  if (!clean) return null;

  const v6Match = clean.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6Match) {
    const p = v6Match[2] ? Number(v6Match[2]) : fallbackPort;
    if (!Number.isInteger(p) || p < 0 || p > 65535 || (p===0&&Boolean(v6Match[2]))) return null;
    const host = `[${v6Match[1]}]`;
    if (!isValidSocketHost(host)) return null;
    return {
      host,
      port: p,
      explicitPort: Boolean(v6Match[2]),
    };
  }

  const colonCount = (clean.match(/:/g) || []).length;
  if (colonCount > 1) {
    const host = `[${clean}]`;
    if (!isValidSocketHost(host)) return null;
    return { host, port: fallbackPort, explicitPort: false };
  }

  const idx = clean.lastIndexOf(':');
  if (idx > 0) {
    const portNum = Number(clean.slice(idx + 1));
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
    const host = clean.slice(0, idx);
    if (!isValidSocketHost(host)) return null;
    return { host, port: portNum, explicitPort: true };
  }

  if (!isValidSocketHost(clean)) return null;
  return { host: clean, port: fallbackPort, explicitPort: false };
}

function extractPathProxyOverride(url) {
  try {
    const qProxy = url.searchParams.get('proxyip');
    if (qProxy) return qProxy.trim();
    const m = url.pathname.match(/\/proxyip=([^/]+)/i);
    if (m) return safeDecodeURIComponent(m[1], '').trim();
  } catch {
    /* ignore malformed query/path */
  }
  return '';
}

export async function handleTunnelWS(request, env, ctx, runtime) {
  const settings = runtime?.settings || {};
  const users = Array.isArray(runtime?.users) ? runtime.users : [];

  if (settings.killSwitch) {
    return new Response('NIGHTLINES: Kill Switch active — tunnel paused.', { status: 503 });
  }

  const now = Date.now();
  const vlessMap = new Map();
  const trojanMap = new Map();
  const vmessActiveUsers = [];

  for (const u of users) {
    if (!u) continue;
    const st = evaluateUserStatus(u, now);
    if (!st.ok) continue;
    if (settings.enableVless && u.uuid) {
      vlessMap.set(String(u.uuid).toLowerCase(), u);
    }
    if (settings.enableVmess !== false && u.uuid) {
      vmessActiveUsers.push(u);
    }
    if (settings.enableTrojan && u.trojanHash) {
      trojanMap.set(String(u.trojanHash).toLowerCase(), u);
    }
  }
  let vmessUsers = null;
  const vmessConfigRev = runtime?.configRevision;

  let pathProxy = '';
  try {
    pathProxy = extractPathProxyOverride(new URL(request.url));
  } catch {
    pathProxy = '';
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const earlyDataHeader = request.headers.get('sec-websocket-protocol') || '';
  const readable = makeReadableWS(server, earlyDataHeader);

  const MAX_REPLAY_BYTES = 65536;
  const remote = {
    socket: null,
    activeSocket: null,
    confirmed: false,
    canFallback: true,
    dead: false,
    replayChunks: [],
    replayBytes: 0,
  };
  let headerProcessed = false;
  let pendingHeader = new Uint8Array(0);
  const headerDeadline=setTimeout(()=>{if(!headerProcessed){remote.dead=true;pendingHeader=new Uint8Array(0);safeCloseWS(server);}},10000);
  let udpWrite = null;
  let vmessCodec = null;
  let matchedUser = null;
  let upBytes = 0;
  let downBytes = 0;
  let accounted = false;

  const finalizeAccounting = () => {
    if (accounted || !matchedUser) return;
    accounted = true;
    recordTraffic(env, ctx, matchedUser, upBytes, downBytes);
  };

  readable
    .pipeTo(
      new WritableStream({
        async write(chunk) {
          let bytes = await toBytes(chunk);
          if (!bytes || bytes.byteLength === 0) {
            if (!headerProcessed) throw new Error('empty initial frame');
            return;
          }
          upBytes += bytes.byteLength;

          if (udpWrite) {
            if (vmessCodec) {
              bytes = await vmessCodec.decryptIn(bytes);
              if (!bytes || bytes.byteLength === 0) return;
            }
            await udpWrite(bytes);
            return;
          }

          if (headerProcessed) {
            if (remote.dead) {
              throw new Error('Outbound TCP socket unavailable');
            }
            if (vmessCodec) {
              bytes = await vmessCodec.decryptIn(bytes);
              if (!bytes || bytes.byteLength === 0) return;
            }
            if (!remote.confirmed) {
              if (remote.replayBytes + bytes.byteLength <= MAX_REPLAY_BYTES) {
                remote.replayChunks.push(bytes.slice());
                remote.replayBytes += bytes.byteLength;
              } else {
                remote.confirmed = true;
                remote.replayChunks.length = 0;
                remote.replayBytes = 0;
              }
            }
            if (!remote.activeSocket) {
              // Currently dialing or switching to ProxyIP/NAT64 fallback; buffered in replayChunks
              return;
            }
            try {
              await safeWriteSocket(remote.activeSocket, bytes);
            } catch (writeErr) {
              if (remote.confirmed || !remote.canFallback) {
                throw writeErr;
              }
            }
            return;
          }

          if(pendingHeader.length){const joined=new Uint8Array(pendingHeader.length+bytes.length);joined.set(pendingHeader);joined.set(bytes,pendingHeader.length);bytes=joined;}
          let parsed = parseTunnelHeader(bytes, vlessMap, trojanMap);
          if (parsed.hasError && vmessActiveUsers.length > 0 && bytes.byteLength >= 42) {
            if (vmessUsers === null) {
              vmessUsers = await getMemoizedVmessUserTable(vmessActiveUsers, vmessConfigRev);
            }
            if (vmessUsers.length > 0) {
              const vmessParsed = await parseVmessAeadHeader(bytes, vmessUsers);
              if (!vmessParsed.hasError || vmessParsed.message === 'truncated vmess header') {
                parsed = vmessParsed;
              }
            }
          }
          if (parsed.hasError) {
            if(bytes.length<2048&&(parsed.message==='frame too short'||parsed.message.startsWith('truncated ')||
              (parsed.message==='invalid vless user'&&bytes.length<64&&bytes.every((b,i)=>i>=56||((b>=48&&b<=57)||(b>=65&&b<=70)||(b>=97&&b<=102)))))){
              pendingHeader=bytes.slice();return;
            }
            throw new Error(parsed.message);
          }
          clearTimeout(headerDeadline);pendingHeader=new Uint8Array(0);headerProcessed=true;

          matchedUser = parsed.user;
          vmessCodec = parsed.vmessCodec || null;
          const {
            protocol,
            addressRemote,
            portRemote,
            rawClientData,
            responseHeader,
            isUDP,
          } = parsed;

          if (isUDP) {
            if ((protocol === 'vless' || protocol === 'vmess') && portRemote !== 53) {
              throw new Error('Relay UDP di Workers hanya mendukung DNS (port 53)');
            }
            const dnsHandler = createDnsRelay(
              server,
              responseHeader,
              protocol,
              settings.upstreamDoH,
              (n) => { downBytes += n; },
              vmessCodec
            );
            udpWrite = dnsHandler.write;
            if (rawClientData && rawClientData.byteLength > 0) {
              await udpWrite(rawClientData);
            }
            return;
          }

          if (rawClientData && rawClientData.byteLength > 0) {
            remote.replayChunks.push(rawClientData.slice());
            remote.replayBytes += rawClientData.byteLength;
          }

          startTcpSession({
            remote,
            addressRemote,
            portRemote,
            ws: server,
            responseHeader,
            settings,
            pathProxy,
            vmessCodec,
            env,
            ctx,
            transport: 'ws',
            onDownBytes: (n) => { downBytes += n; },
            onClose: finalizeAccounting,
            onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
            deps: runtime?.deps || null,
          }).catch(() => {
            remote.dead = true;
            remote.activeSocket = null;
            finalizeAccounting();
            safeCloseSocket(remote.socket);
            safeCloseWS(server);
          });
        },
        close() {
          clearTimeout(headerDeadline);
          remote.dead = true;
          remote.activeSocket = null;
          finalizeAccounting();
          safeCloseSocket(remote.socket);
        },
        abort() {
          clearTimeout(headerDeadline);
          remote.dead = true;
          remote.activeSocket = null;
          finalizeAccounting();
          safeCloseSocket(remote.socket);
        },
      })
    )
    .catch(() => {
      clearTimeout(headerDeadline);
      remote.dead = true;
      remote.activeSocket = null;
      finalizeAccounting();
      safeCloseSocket(remote.socket);
      safeCloseWS(server);
    });

  const chainModeHeader = settings.chainProxy ? normalizeChainMode(settings) : 'off';
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { 'x-nightlines-chain-mode': chainModeHeader },
  });
}

/* ----------------------------------------------------- protocol auto-parse */

export function parseTunnelHeader(bytes, vlessMap, trojanMap) {
  try {
    if (!bytes || bytes.byteLength < 24) {
      return { hasError: true, message: 'frame too short' };
    }

    // 1) Trojan: [56 hex chars][0x0d 0x0a][CMD][ATYP][DST.ADDR][DST.PORT][0x0d 0x0a][PAYLOAD]
    if (bytes.byteLength >= 64 && bytes[56] === 0x0d && bytes[57] === 0x0a) {
      let isHex = true;
      for (let i = 0; i < 56; i++) {
        const c = bytes[i];
        if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46))) {
          isHex = false;
          break;
        }
      }
      if (isHex) {
        const hashHex = DEC.decode(bytes.subarray(0, 56)).toLowerCase();
        const user = trojanMap.get(hashHex);
        if (!user) return { hasError: true, message: 'invalid trojan user' };

        const cmd = bytes[58];
        if (cmd !== 1 && cmd !== 3) {
          return { hasError: true, message: 'unsupported trojan command' };
        }
        const isUDP = cmd === 3;
        const atyp = bytes[59];
        let addrIdx = 60;
        let addrLen = 0;
        let addressRemote = '';

        if (atyp === 1) {
          addrLen = 4;
          if (bytes.byteLength < addrIdx + addrLen + 4) return { hasError: true, message: 'truncated trojan ipv4' };
          addressRemote = `${bytes[addrIdx]}.${bytes[addrIdx + 1]}.${bytes[addrIdx + 2]}.${bytes[addrIdx + 3]}`;
        } else if (atyp === 3) {
          if (bytes.byteLength < addrIdx + 1) return { hasError: true, message: 'truncated trojan domain len' };
          addrLen = bytes[addrIdx];
          addrIdx += 1;
          if (bytes.byteLength < addrIdx + addrLen + 4) return { hasError: true, message: 'truncated trojan domain' };
          addressRemote = DEC.decode(bytes.subarray(addrIdx, addrIdx + addrLen));
        } else if (atyp === 4) {
          addrLen = 16;
          if (bytes.byteLength < addrIdx + addrLen + 4) return { hasError: true, message: 'truncated trojan ipv6' };
          addressRemote = `[${formatIPv6(bytes.subarray(addrIdx, addrIdx + 16))}]`;
        } else {
          return { hasError: true, message: 'invalid trojan atyp' };
        }

        const portIdx = addrIdx + addrLen;
        const portRemote = (bytes[portIdx] << 8) | bytes[portIdx + 1];
        if (portRemote < 1 || portRemote > 65535) {
          return { hasError: true, message: 'invalid trojan port' };
        }
        if (bytes[portIdx + 2] !== 0x0d || bytes[portIdx + 3] !== 0x0a) {
          return { hasError: true, message: 'missing trojan crlf' };
        }

        return {
          hasError: false,
          protocol: 'trojan',
          user,
          addressRemote,
          portRemote,
          rawClientData: bytes.subarray(portIdx + 4),
          responseHeader: null,
          isUDP,
        };
      }
    }

    // 2) VLESS: [ver(1)][uuid(16)][optLen(1)][cmd(1)][port(2)][atyp(1)][addr...][payload]
    const version = bytes[0];
    const uuid = stringifyUUID(bytes.subarray(1, 17));
    const user = vlessMap.get(uuid);
    if (!user) {
      return { hasError: true, message: 'invalid vless user' };
    }

    const optLength = bytes[17];
    const cmdIdx = 18 + optLength;
    // Note: in VLESS v0, byte 17 is optLength, followed by [optBytes (optLength)][cmd(1)][port(2)][atyp(1)]!
    if (bytes.byteLength < cmdIdx + 4) {
      return { hasError: true, message: 'truncated vless header' };
    }
    const command = bytes[cmdIdx];
    if (command !== 1 && command !== 2) {
      return { hasError: true, message: 'unsupported vless command' };
    }
    const isUDP = command === 2;

    const portIndex = cmdIdx + 1;
    const portRemote = (bytes[portIndex] << 8) | bytes[portIndex + 1];
    if (portRemote < 1 || portRemote > 65535) {
      return { hasError: true, message: 'invalid vless port' };
    }

    const addressIndex = portIndex + 2;
    const addressType = bytes[addressIndex];
    let addressValueIndex = addressIndex + 1;
    let addressLength = 0;
    let addressRemote = '';

    if (addressType === 1) {
      addressLength = 4;
      if (bytes.byteLength < addressValueIndex + 4) return { hasError: true, message: 'truncated ipv4' };
      addressRemote = `${bytes[addressValueIndex]}.${bytes[addressValueIndex + 1]}.${bytes[addressValueIndex + 2]}.${bytes[addressValueIndex + 3]}`;
    } else if (addressType === 2) {
      if (bytes.byteLength < addressValueIndex + 1) return { hasError: true, message: 'truncated domain len' };
      addressLength = bytes[addressValueIndex];
      addressValueIndex += 1;
      if (bytes.byteLength < addressValueIndex + addressLength) return { hasError: true, message: 'truncated domain' };
      addressRemote = DEC.decode(bytes.subarray(addressValueIndex, addressValueIndex + addressLength));
    } else if (addressType === 3) {
      addressLength = 16;
      if (bytes.byteLength < addressValueIndex + 16) return { hasError: true, message: 'truncated ipv6' };
      addressRemote = `[${formatIPv6(bytes.subarray(addressValueIndex, addressValueIndex + 16))}]`;
    } else {
      return { hasError: true, message: 'unsupported vless address type' };
    }

    if (!addressRemote) {
      return { hasError: true, message: 'empty target address' };
    }

    return {
      hasError: false,
      protocol: 'vless',
      user,
      addressRemote,
      portRemote,
      rawClientData: bytes.subarray(addressValueIndex + addressLength),
      responseHeader: new Uint8Array([version, 0]),
      isUDP,
    };
  } catch (err) {
    return { hasError: true, message: err && err.message ? err.message : 'header parse failed' };
  }
}

function formatIPv6(slice16) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(((slice16[i] << 8) | slice16[i + 1]).toString(16));
  }
  return groups.join(':');
}

function stringifyUUID(bytes) {
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function concatChunksSlice(chunks, startIdx) {
  let total = 0;
  for (let i = startIdx; i < chunks.length; i++) {
    total += chunks[i].byteLength;
  }
  if (total === 0) return new Uint8Array(0);
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = startIdx; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

/* ---------------------------------------------------- outbound TCP dialing */

export function buildOutboundRoutePlan({ settings = {}, pathProxy = '', defaultProxyIPs = DEFAULT_PROXY_IPS } = {}) {
  const hasChain = Boolean(String(settings.chainProxy || '').trim());
  const mode = hasChain ? 'primary' : 'direct';

  // Primary Chain (Fail-Closed Anti-Leak): Chain is ALWAYS the sole primary route when configured.
  // Zero direct, ProxyIP, or NAT64 fallback attempts so client/Worker egress never leaks.
  if (hasChain) {
    return {
      hasChain: true,
      mode: 'primary',
      chainPrimary: true,
      antiLeak: true,
      steps: [{ type: 'chain' }],
    };
  }

  // Build deduplicated ProxyIP relay queue: path override -> gaming SG/JP priority -> admin ProxyIPs -> built-in verified relays
  const gamingRelays = settings.gamingPreset
    ? (settings.gamingRegion === 'sg'
        ? [GAMING_PROXY_IPS_SG_JP[0], GAMING_PROXY_IPS_SG_JP[1]]
        : settings.gamingRegion === 'jp'
          ? [GAMING_PROXY_IPS_SG_JP[1], GAMING_PROXY_IPS_SG_JP[0]]
          : GAMING_PROXY_IPS_SG_JP)
    : [];
  const baseDefaults = Array.isArray(defaultProxyIPs) ? defaultProxyIPs : DEFAULT_PROXY_IPS;
  const rawRelays = pathProxy
    ? [pathProxy, ...gamingRelays, ...(Array.isArray(settings.proxyIPs) ? settings.proxyIPs : []), ...baseDefaults]
    : [...gamingRelays, ...(Array.isArray(settings.proxyIPs) ? settings.proxyIPs : []), ...baseDefaults];
  const dedupedRelays = [];
  const seenRelays = new Set();
  for (const r of rawRelays) {
    const key = String(r || '').trim();
    if (!key || seenRelays.has(key.toLowerCase())) continue;
    seenRelays.add(key.toLowerCase());
    dedupedRelays.push(key);
  }

  let orderedRelays;
  if (settings.gamingPreset && dedupedRelays.length > 1) {
    const compareRtt = (a, b) => {
      const ra = getCachedProxyRtt(a);
      const rb = getCachedProxyRtt(b);
      if (ra === rb) return 0;
      return ra - rb;
    };
    orderedRelays = pathProxy
      ? [dedupedRelays[0], ...dedupedRelays.slice(1).sort(compareRtt)].slice(0, 3)
      : [...dedupedRelays].sort(compareRtt).slice(0, 3);
  } else {
    orderedRelays = dedupedRelays.slice(0, 3);
  }

  // Non-chain outbound order: (1) direct -> (2) ProxyIP -> (3) NAT64
  const steps = [{ type: 'direct' }];
  for (const pick of orderedRelays) {
    steps.push({ type: 'proxyip', endpoint: pick });
  }
  if (settings.enableNAT64 !== false) {
    steps.push({ type: 'nat64' });
  }

  return { hasChain, mode, steps };
}

async function dialDirectChainHedged({
  connectFn,
  chainDialFn,
  addressRemote,
  portRemote,
  chainSpec,
  directTimeoutMs,
  chainTimeoutMs,
  hedgeDelayMs,
}) {
  return new Promise((resolve) => {
    let settled = false;
    let hedgeTimer = null;
    let chainStarted = false;
    let directDone = false;
    let chainDone = false;
    let directErrReason = '';
    let chainErrReason = '';
    let directSocket = null;
    let chainSocket = null;

    const directCtrl = new AbortController();
    const chainCtrl = new AbortController();

    const clearHedgeTimer = () => {
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = null;
      }
    };

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearHedgeTimer();
      resolve(outcome);
    };

    const startChain = () => {
      if (settled || chainStarted) return;
      chainStarted = true;
      (async () => {
        let localSock = null;
        try {
          const chained = await chainDialFn(chainSpec, addressRemote, portRemote, chainTimeoutMs, chainCtrl.signal);
          localSock = chained?.socket || null;
          chainSocket = localSock;
          if (!localSock) throw new Error('Chain outbound returned no socket');
          if (settled) {
            safeCloseSocket(localSock);
            return;
          }
          await awaitOpenedWithTimeout(localSock, chainTimeoutMs, chainCtrl.signal);
          if (settled) {
            safeCloseSocket(localSock);
            return;
          }
          directCtrl.abort();
          safeCloseSocket(directSocket);
          finish({
            winner: 'chain',
            socket: localSock,
            initialPreRead: chained?.leftover || null,
            directFailed: directDone,
            directReason: directDone ? directErrReason : `hedged race lost to chain (${hedgeDelayMs}ms)`,
            chainStarted: true,
            chainFailed: false,
            chainReason: '',
          });
        } catch (err) {
          chainDone = true;
          safeCloseSocket(localSock || chainSocket);
          chainSocket = null;
          chainErrReason = err && err.message ? String(err.message) : String(err);
          if (!settled && directDone) {
            finish({
              winner: null,
              socket: null,
              initialPreRead: null,
              directFailed: true,
              directReason: directErrReason,
              chainStarted: true,
              chainFailed: true,
              chainReason: chainErrReason,
            });
          }
        }
      })();
    };

    (async () => {
      let localSock = null;
      try {
        localSock = await connectFn(addressRemote, portRemote, { allowHalfOpen: true });
        directSocket = localSock;
        if (settled) {
          safeCloseSocket(localSock);
          return;
        }
        await awaitOpenedWithTimeout(localSock, directTimeoutMs, directCtrl.signal);
        if (settled) {
          safeCloseSocket(localSock);
          return;
        }
        clearHedgeTimer();
        if (chainStarted) {
          chainCtrl.abort();
          safeCloseSocket(chainSocket);
        }
        finish({
          winner: 'direct',
          socket: localSock,
          initialPreRead: null,
          directFailed: false,
          directReason: '',
          chainStarted,
          chainFailed: chainDone,
          chainReason: chainErrReason,
        });
      } catch (err) {
        directDone = true;
        safeCloseSocket(localSock || directSocket);
        directSocket = null;
        directErrReason = err && err.message ? String(err.message) : String(err);
        if (settled) return;
        clearHedgeTimer();
        if (!chainStarted) {
          finish({
            winner: null,
            socket: null,
            initialPreRead: null,
            directFailed: true,
            directReason: directErrReason,
            chainStarted: false,
            chainFailed: false,
            chainReason: '',
          });
          return;
        }
        if (chainDone) {
          finish({
            winner: null,
            socket: null,
            initialPreRead: null,
            directFailed: true,
            directReason: directErrReason,
            chainStarted: true,
            chainFailed: true,
            chainReason: chainErrReason,
          });
        }
      }
    })();

    hedgeTimer = setTimeout(startChain, hedgeDelayMs);
  });
}

export async function startTcpSession({
  remote,
  addressRemote,
  portRemote,
  ws,
  responseHeader,
  settings = {},
  pathProxy = '',
  vmessCodec = null,
  env = null,
  ctx = null,
  transport = 'ws',
  onDownBytes = () => {},
  onClose = () => {},
  onRoute = null,
  deps = null,
}) {
  const sessionStartMs = Date.now();
  const connectFn = deps?.connect || safeConnect;
  const chainDialFn = deps?.connectChain || ((spec, host, port, timeoutMs, signal) => dialChainRuntime(spec, host, port, timeoutMs, signal, { settings, env, deps, connectFn }));
  const nat64ResolveFn = deps?.resolveNat64 || resolveNat64Target;
  const defaultProxyIPs = deps && Array.isArray(deps.defaultProxyIPs) ? deps.defaultProxyIPs : DEFAULT_PROXY_IPS;
  const nowFn = typeof deps?.now === 'function' ? deps.now : Date.now;
  const healthTtlSec = Number(deps?.healthTtlSec) > 0 ? Number(deps.healthTtlSec) : OUTBOUND_HEALTH_TTL_SEC;
  const defaultHedgeMs = settings?.gamingPreset ? GAMING_HEDGED_DIAL_DELAY_MS : HEDGED_DIAL_DELAY_MS;
  const hedgeDelayMs = Number(deps?.hedgedDialDelayMs) > 0 ? Number(deps.hedgedDialDelayMs) : defaultHedgeMs;

  const plan = buildOutboundRoutePlan({ settings, pathProxy, defaultProxyIPs });
  const { mode, steps } = plan;
  const targetLabel = `${addressRemote}:${portRemote}`;
  const attempts = [];
  let hedgedChainFailed = false;
  let hedgedChainFailReason = '';

  const sessionAbortCtrl = new AbortController();
  const isTransientChainError = (err) => {
    const msg = String(err && err.message ? err.message : err).toLowerCase();
    if (!msg) return true;
    if (msg.includes('ditolak') || msg.includes('tidak didukung') || msg.includes('tidak diizinkan') ||
        msg.includes('tidak valid') || msg.includes('dibatalkan') || msg.includes('kosong') ||
        msg.includes('ipv6 literal') || msg.includes('binding vpc') || msg.includes('nl_vpc') ||
        msg.includes('tidak ditemukan') || msg.includes('plaintext')) {
      return false;
    }
    return true;
  };
  const sleepAbortable = (ms, sig) => new Promise((resolve) => {
    if (sig?.aborted || ms <= 0) return resolve();
    let tid = null;
    const onAb = () => { if (tid) clearTimeout(tid); resolve(); };
    sig?.addEventListener('abort', onAb, { once: true });
    tid = setTimeout(() => {
      sig?.removeEventListener('abort', onAb);
      resolve();
    }, ms);
  });

  const terminateSession = () => {
    try { sessionAbortCtrl.abort(); } catch {}
    remote.dead = true;
    remote.canFallback = false;
    remote.activeSocket = null;
    remote.replayChunks.length = 0;
    remote.replayBytes = 0;
    onClose();
    safeCloseWS(ws);
  };

  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    if (remote.dead || ws.readyState !== WS_OPEN) {
      terminateSession();
      return { ok: false, aborted: true, route: 'none', 'x-nightlines-route': 'none', mode, attempts };
    }

    let step = steps[stepIdx];
    let allowRetry = stepIdx + 1 < steps.length;
    let stepTimeout = resolveStageTimeout(step.type, { settings, mode, deps });
    let cacheableId =
      mode !== 'primary' && mode !== 'strict' && step.type === 'chain'
        ? String(settings.chainProxy || '').trim()
        : mode !== 'primary' && mode !== 'strict' && step.type === 'proxyip'
          ? String(step.endpoint || '').trim()
          : '';

    if (step.type === 'chain' && hedgedChainFailed) {
      attempts.push({
        route: 'chain',
        ok: false,
        reason: hedgedChainFailReason || 'hedged chain failed',
      });
      continue;
    }

    if (cacheableId) {
      const cached = await isOutboundRouteDead(step.type, cacheableId, {
        deps,
        now: nowFn(),
        ttlSec: healthTtlSec,
      });
      if (cached.dead) {
        attempts.push({
          route: step.type,
          ok: false,
          skipped: true,
          reason: `skipped dead ${step.type} (${cached.reason})`,
        });
        continue;
      }
    }

    remote.activeSocket = null;
    remote.canFallback = allowRetry;

    let socket = null;
    let initialPreRead = null;
    const stepDialStartMs = Date.now();

    // Happy-Eyeballs staggered race: in fallback mode, if direct has not opened within hedgeDelayMs (350ms),
    // dial chain in parallel and close the losing socket as soon as one path connects.
    const canHedgeDirectChain =
      mode === 'fallback' &&
      stepIdx === 0 &&
      step.type === 'direct' &&
      steps[1]?.type === 'chain' &&
      hedgeDelayMs > 0 &&
      hedgeDelayMs < stepTimeout.connectMs;

    let usedHedgedDial = false;
    if (canHedgeDirectChain) {
      const chainCacheId = String(settings.chainProxy || '').trim();
      const chainCached = chainCacheId
        ? await isOutboundRouteDead('chain', chainCacheId, { deps, now: nowFn(), ttlSec: healthTtlSec })
        : { dead: false };
      if (!chainCached.dead) {
        usedHedgedDial = true;
        const chainTimeout = resolveStageTimeout('chain', { settings, mode, deps });
        const race = await dialDirectChainHedged({
          connectFn,
          chainDialFn,
          addressRemote,
          portRemote,
          chainSpec: settings.chainProxy,
          directTimeoutMs: stepTimeout.connectMs,
          chainTimeoutMs: chainTimeout.connectMs,
          hedgeDelayMs,
        });

        if (race.winner === 'chain') {
          attempts.push({
            route: 'direct',
            ok: false,
            reason: race.directReason || `hedged race lost to chain (${hedgeDelayMs}ms)`,
          });
          stepIdx = 1;
          step = steps[1];
          allowRetry = stepIdx + 1 < steps.length;
          stepTimeout = chainTimeout;
          cacheableId = chainCacheId;
          remote.canFallback = allowRetry;
          socket = race.socket;
          initialPreRead = race.initialPreRead;
        } else if (race.winner === 'direct') {
          socket = race.socket;
          if (race.chainFailed) {
            hedgedChainFailed = true;
            hedgedChainFailReason = race.chainReason || 'hedged chain failed';
            if (chainCacheId) {
              await markOutboundRouteDead('chain', chainCacheId, hedgedChainFailReason, {
                deps,
                ctx,
                ttlSec: healthTtlSec,
                now: nowFn(),
              });
            }
          }
        } else {
          attempts.push({
            route: 'direct',
            ok: false,
            reason: race.directReason || 'direct connect failed',
          });
          if (race.chainStarted && race.chainFailed) {
            const cReason = race.chainReason || 'chain connect failed';
            if (chainCacheId) {
              await markOutboundRouteDead('chain', chainCacheId, cReason, {
                deps,
                ctx,
                ttlSec: healthTtlSec,
                now: nowFn(),
              });
            }
            attempts.push({
              route: 'chain',
              ok: false,
              reason: cReason,
            });
            stepIdx = 1;
          }
          continue;
        }

        if (remote.dead || ws.readyState !== WS_OPEN) {
          safeCloseSocket(socket);
          terminateSession();
          return { ok: false, aborted: true, route: 'none', 'x-nightlines-route': 'none', mode, attempts };
        }
      }
    }

    try {
      if (!usedHedgedDial) {
        if (step.type === 'direct') {
          socket = await connectFn(addressRemote, portRemote, { allowHalfOpen: true });
        } else if (step.type === 'chain') {
          // Primary Chain dial with 1x fast transient retry (strictly on the same Chain — zero direct leak)
          const maxChainTries = mode === 'primary' ? 2 : 1;
          let lastChainErr = null;
          for (let attempt = 0; attempt < maxChainTries; attempt++) {
            if (remote.dead || ws.readyState !== WS_OPEN || sessionAbortCtrl.signal.aborted) {
              throw new Error('Koneksi chain dibatalkan');
            }
            try {
              const chained = await chainDialFn(
                settings.chainProxy,
                addressRemote,
                portRemote,
                stepTimeout.connectMs,
                sessionAbortCtrl.signal
              );
              socket = chained?.socket || null;
              initialPreRead = chained?.leftover || null;
              if (!socket) throw new Error('Chain outbound returned no socket');
              lastChainErr = null;
              break;
            } catch (err) {
              lastChainErr = err;
              safeCloseSocket(socket);
              socket = null;
              initialPreRead = null;
              if (attempt + 1 < maxChainTries && isTransientChainError(err) && !remote.dead && ws.readyState === WS_OPEN) {
                const backoffMs = settings.gamingPreset ? 100 : 180;
                await sleepAbortable(backoffMs, sessionAbortCtrl.signal);
                continue;
              }
              throw err;
            }
          }
          if (lastChainErr) throw lastChainErr;
        } else if (step.type === 'proxyip') {
          const ep = parseEndpoint(step.endpoint, portRemote);
          if (!ep) {
            attempts.push({ route: 'proxyip', ok: false, reason: `invalid proxyip: ${step.endpoint}` });
            continue;
          }
          socket = await connectFn(ep.host, ep.explicitPort ? ep.port : portRemote, { allowHalfOpen: true });
        } else if (step.type === 'nat64') {
          const prefixes =
            Array.isArray(settings.nat64Prefixes) && settings.nat64Prefixes.length > 0
              ? settings.nat64Prefixes
              : DEFAULT_NAT64_PREFIXES;
          const natHost = await nat64ResolveFn(addressRemote, prefixes, settings.upstreamDoH, stepTimeout.connectMs);
          if (!natHost) {
            attempts.push({ route: 'nat64', ok: false, reason: 'NAT64 resolution failed' });
            continue;
          }
          socket = await connectFn(natHost, portRemote, { allowHalfOpen: true });
        }

        const dialT0 = Date.now();
        await awaitOpenedWithTimeout(socket, stepTimeout.connectMs);
        if (step.type === 'proxyip' && step.endpoint) {
          recordProxyRtt(step.endpoint, Math.max(1, Date.now() - dialT0));
        }
      }
      remote.socket = socket;

      let syncedIdx = 0;
      while (syncedIdx < remote.replayChunks.length) {
        const batch = concatChunksSlice(remote.replayChunks, syncedIdx);
        syncedIdx = remote.replayChunks.length;
        if (batch.byteLength > 0) {
          await safeWriteSocket(socket, batch);
        }
      }
      remote.activeSocket = socket;
    } catch (dialErr) {
      remote.activeSocket = null;
      safeCloseSocket(socket);
      remote.socket = null;
      const reason = dialErr && dialErr.message ? String(dialErr.message) : String(dialErr);
      if (cacheableId) {
        await markOutboundRouteDead(step.type, cacheableId, reason, {
          deps,
          ctx,
          ttlSec: healthTtlSec,
          now: nowFn(),
        });
      }
      attempts.push({
        route: step.type,
        ok: false,
        reason,
      });
      continue;
    }

    let confirmedRec = null;
    const pipeResult = await pipeRemoteToWS({
      remote,
      remoteSocket: socket,
      ws,
      responseHeader,
      initialPreRead,
      vmessCodec,
      onDownBytes,
      allowFallbackStatus: allowRetry,
      firstByteTimeoutMs: allowRetry && remote.replayChunks.length > 0 ? stepTimeout.firstByteMs : 0,
      onConfirmed: () => {
        if (cacheableId) {
          clearOutboundRouteDead(step.type, cacheableId, { deps, ctx }).catch(() => {});
        }
        attempts.push({ route: step.type, ok: true });
        remote.route = step.type;
        remote.attempts = attempts;
        confirmedRec = recordRouteTelemetry({
          route: step.type,
          mode,
          target: targetLabel,
          ok: true,
          attempts,
        });
        emitRouteAnalytics(env, {
          route: step.type,
          mode,
          transport,
          target: targetLabel,
          ok: true,
          rttMs: Math.max(1, Date.now() - stepDialStartMs),
          attempts: attempts.length,
        });
        if (onRoute) onRoute(confirmedRec);
      },
    });

    remote.activeSocket = null;
    remote.socket = null;

    if (pipeResult.confirmed) {
      terminateSession();
      return {
        ok: true,
        route: step.type,
        'x-nightlines-route': step.type,
        mode,
        attempts,
        telemetry: confirmedRec,
      };
    }

    const pipeReason = pipeResult.reason || 'closed before first valid response';
    if (cacheableId && !pipeResult.status) {
      await markOutboundRouteDead(step.type, cacheableId, pipeReason, {
        deps,
        ctx,
        ttlSec: healthTtlSec,
        now: nowFn(),
      });
    }
    attempts.push({
      route: step.type,
      ok: false,
      ...(pipeResult.status ? { status: pipeResult.status } : {}),
      reason: pipeReason,
    });
  }

  if (remote.dead || ws.readyState !== WS_OPEN) {
    terminateSession();
    return { ok: false, aborted: true, route: 'none', 'x-nightlines-route': 'none', mode, attempts };
  }

  const triedUnique = [...new Set(attempts.map((a) => a.route))];
  const detailSummary = attempts.map((a) => `${a.route}(${a.reason || 'failed'})`).join('; ');
  const errMsg =
    mode === 'primary' || mode === 'strict'
      ? `Outbound chain utama gagal (anti-bocor / fail-closed, tanpa fallback direct) untuk ${targetLabel} [tried: ${triedUnique.join(' -> ') || 'chain'}]: ${detailSummary}`
      : `Semua jalur outbound gagal untuk ${targetLabel} [mode=${mode}; tried: ${triedUnique.join(' -> ')}]: ${detailSummary}`;

  remote.route = 'none';
  remote.attempts = attempts;
  remote.lastError = errMsg;
  const failRec = recordRouteTelemetry({
    route: 'none',
    mode,
    target: targetLabel,
    ok: false,
    attempts,
    error: errMsg,
  });
  emitRouteAnalytics(env, {
    route: 'none',
    mode,
    transport,
    target: targetLabel,
    ok: false,
    rttMs: Math.max(1, Date.now() - sessionStartMs),
    attempts: attempts.length,
    error: errMsg,
  });
  if (onRoute) onRoute(failRec);
  terminateSession();

  const allFailedErr = new Error(errMsg);
  allFailedErr.code = 'ALL_ROUTES_FAILED';
  allFailedErr.route = 'none';
  allFailedErr.mode = mode;
  allFailedErr.attempts = attempts;
  throw allFailedErr;
}

async function readWithOptionalTimeout(reader, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return reader.read();
  let tid = null;
  let timedOut = false;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, rej) => {
        tid = setTimeout(() => {
          timedOut = true;
          rej(new Error(`First-byte timeout (${timeoutMs}ms)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (tid) clearTimeout(tid);
    if (timedOut) {
      try {
        const p = reader.cancel();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
    }
  }
}

async function pipeRemoteToWS({
  remote,
  remoteSocket,
  ws,
  responseHeader,
  initialPreRead,
  vmessCodec = null,
  onDownBytes = () => {},
  allowFallbackStatus = false,
  firstByteTimeoutMs = 0,
  onConfirmed = null,
}) {
  let header = responseHeader;
  let received = false;
  let peekBuf = null;
  let fallbackInfo = null;
  let readErrReason = '';

  const emitChunk = async (chunkBytes) => {
    if (!chunkBytes || chunkBytes.byteLength === 0) return true;
    if (!received) {
      received = true;
      if (remote) {
        remote.confirmed = true;
        remote.canFallback = false;
        remote.replayChunks.length = 0;
        remote.replayBytes = 0;
      }
      if (onConfirmed) onConfirmed();
    }
    onDownBytes(chunkBytes.byteLength);
    const outPayload = vmessCodec ? await vmessCodec.encryptOut(chunkBytes) : chunkBytes;
    if (header) {
      const merged = new Uint8Array(header.byteLength + outPayload.byteLength);
      merged.set(header, 0);
      merged.set(outPayload, header.byteLength);
      header = null;
      return safeSendWS(ws, merged);
    }
    return safeSendWS(ws, outPayload);
  };

  const handleIncoming = async (chunkBytes) => {
    if (!chunkBytes || chunkBytes.byteLength === 0) return 'continue';
    if (!received && allowFallbackStatus) {
      let combined = chunkBytes;
      if (peekBuf && peekBuf.byteLength > 0) {
        combined = new Uint8Array(peekBuf.byteLength + chunkBytes.byteLength);
        combined.set(peekBuf, 0);
        combined.set(chunkBytes, peekBuf.byteLength);
      }
      if (combined.byteLength < 12 && isPotentialHttpStatusPrefix(combined)) {
        peekBuf = combined;
        return 'continue';
      }
      peekBuf = null;
      const blockedStatus = detectFallbackHttpStatus(combined);
      if (blockedStatus) {
        fallbackInfo = { status: blockedStatus, reason: `HTTP ${blockedStatus} from target` };
        return 'fallback';
      }
      return (await emitChunk(combined)) ? 'continue' : 'stop';
    }
    return (await emitChunk(chunkBytes)) ? 'continue' : 'stop';
  };

  let reader = null;
  try {
    if (initialPreRead && initialPreRead.byteLength > 0) {
      const st = await handleIncoming(initialPreRead);
      if (st === 'fallback' || st === 'stop') {
        return {
          confirmed: received,
          ...(fallbackInfo || {}),
        };
      }
    }

    reader = remoteSocket.readable.getReader();
    if (reader.closed && typeof reader.closed.catch === 'function') {
      reader.closed.catch(() => {});
    }
    while (true) {
      const { value, done } = await readWithOptionalTimeout(
        reader,
        !received && firstByteTimeoutMs > 0 ? firstByteTimeoutMs : 0
      );
      if (done) break;
      const bytes = await toBytes(value);
      const st = await handleIncoming(bytes);
      if (st === 'fallback' || st === 'stop') break;
    }

    if (!received && !fallbackInfo && peekBuf && peekBuf.byteLength > 0) {
      const blockedStatus = allowFallbackStatus ? detectFallbackHttpStatus(peekBuf) : 0;
      if (blockedStatus) {
        fallbackInfo = { status: blockedStatus, reason: `HTTP ${blockedStatus} from target` };
      } else {
        await emitChunk(peekBuf);
      }
      peekBuf = null;
    }
  } catch (err) {
    readErrReason = err && err.message ? String(err.message) : 'remote read error';
  } finally {
    if (reader) {
      try {
        const cp = reader.cancel();
        if (cp && typeof cp.catch === 'function') await cp.catch(() => {});
      } catch {}
      try { reader.releaseLock(); } catch {}
    }
    safeCloseSocket(remoteSocket);
  }

  if (received) {
    return { confirmed: true };
  }
  if (fallbackInfo) {
    return { confirmed: false, status: fallbackInfo.status, reason: fallbackInfo.reason };
  }
  return { confirmed: false, reason: readErrReason || 'empty EOF before response' };
}

/* -------------------------------------------------- NAT64 & Chain Outbound */

export function ipv4ToNat64(ipv4, prefix = '2602:fc59:b0:64::') {
  const parts = String(ipv4 || '').trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  const hi = ((parts[0] << 8) | parts[1]).toString(16).padStart(4, '0');
  const lo = ((parts[2] << 8) | parts[3]).toString(16).padStart(4, '0');
  let cleanPrefix = String(prefix || '2602:fc59:b0:64::').trim().replace(/^\[|\]$/g, '');
  if (!cleanPrefix.endsWith(':')) cleanPrefix += ':';
  return `[${cleanPrefix}${hi}:${lo}]`;
}

async function resolveNat64Target(address, prefixes, upstreamDoH, timeoutMs = 2000) {
  try {
    const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
      return ipv4ToNat64(address, prefix);
    }
    if (!address || address.startsWith('[')) return null;

    const baseJsonDoh =
      !upstreamDoH || String(upstreamDoH).includes('1.1.1.1')
        ? 'https://cloudflare-dns.com/dns-query'
        : upstreamDoH;
    const cacheKey = `${baseJsonDoh}|A|${String(address).toLowerCase()}`;
    const cached = DOH_JSON_CACHE.get(cacheKey);
    if (cached && Date.now() < cached.exp) {
      dohStats.hits++;
      return cached.ip ? ipv4ToNat64(cached.ip, prefix) : null;
    }
    dohStats.misses++;
    const dohUrl = new URL(baseJsonDoh);
    dohUrl.searchParams.set('name', address);
    dohUrl.searchParams.set('type', 'A');
    const res = await fetchWithTimeout(
      dohUrl.toString(),
      { headers: { accept: 'application/dns-json' } },
      Math.min(2500, Math.max(800, Number(timeoutMs) || 2000))
    );
    if (!res.ok) return null;
    const data = await res.json();
    const aRec = (data?.Answer || []).find((r) => r && r.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(r.data));
    const ttlMs = Math.max(60_000, Math.min(300_000, (Number(aRec?.TTL) || 120) * 1000));
    setBoundedMap(DOH_JSON_CACHE, cacheKey, { ip: aRec ? aRec.data : null, exp: Date.now() + ttlMs }, DOH_JSON_MAX);
    return aRec ? ipv4ToNat64(aRec.data, prefix) : null;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------- UDP DNS over DoH */

function createDnsRelay(ws, responseHeader, protocol, upstreamDoH, onDownBytes, vmessCodec = null) {
  let sentHeader = false;
  const dohEndpoint = upstreamDoH || 'https://1.1.1.1/dns-query';

  const resolveQuery = async (dnsWireBytes, trojanPrefix = null) => {
    try {
      if (!dnsWireBytes || dnsWireBytes.byteLength === 0) return;
      const cacheKey = dnsWireCacheKey(dohEndpoint, dnsWireBytes);
      let answer = null;
      if (cacheKey) {
        const hit = DOH_WIRE_CACHE.get(cacheKey);
        if (hit && Date.now() < hit.exp && hit.bytes.byteLength >= 2) {
          dohStats.hits++;
          answer = new Uint8Array(hit.bytes);
          answer[0] = dnsWireBytes[0];
          answer[1] = dnsWireBytes[1];
        }
      }
      if (!answer) {
        dohStats.misses++;
        const res = await fetchWithTimeout(
          dohEndpoint,
          {
            method: 'POST',
            headers: { 'content-type': 'application/dns-message' },
            body: dnsWireBytes,
          },
          5000
        );
        if (!res.ok) return;
        answer = new Uint8Array(await res.arrayBuffer());
        if (cacheKey && answer.byteLength >= 12) {
          setBoundedMap(DOH_WIRE_CACHE, cacheKey, { bytes: new Uint8Array(answer), exp: Date.now() + DOH_DEFAULT_TTL_MS }, DOH_WIRE_MAX);
        }
      }
      if (ws.readyState !== WS_OPEN || answer.byteLength === 0) return;

      if (protocol === 'trojan' && trojanPrefix) {
        const frame = new Uint8Array(trojanPrefix.byteLength + 4 + answer.byteLength);
        frame.set(trojanPrefix, 0);
        frame[trojanPrefix.byteLength] = (answer.byteLength >> 8) & 0xff;
        frame[trojanPrefix.byteLength + 1] = answer.byteLength & 0xff;
        frame[trojanPrefix.byteLength + 2] = 0x0d;
        frame[trojanPrefix.byteLength + 3] = 0x0a;
        frame.set(answer, trojanPrefix.byteLength + 4);
        if (safeSendWS(ws, frame)) onDownBytes(frame.byteLength);
      } else if (protocol === 'vmess' && vmessCodec) {
        const encAnswer = await vmessCodec.encryptOut(answer);
        if (!sentHeader && responseHeader) {
          sentHeader = true;
          const merged = new Uint8Array(responseHeader.byteLength + encAnswer.byteLength);
          merged.set(responseHeader, 0);
          merged.set(encAnswer, responseHeader.byteLength);
          if (safeSendWS(ws, merged)) onDownBytes(merged.byteLength);
        } else if (safeSendWS(ws, encAnswer)) {
          onDownBytes(encAnswer.byteLength);
        }
      } else {
        const frame = new Uint8Array(2 + answer.byteLength);
        frame[0] = (answer.byteLength >> 8) & 0xff;
        frame[1] = answer.byteLength & 0xff;
        frame.set(answer, 2);
        if (!sentHeader && responseHeader) {
          sentHeader = true;
          const merged = new Uint8Array(responseHeader.byteLength + frame.byteLength);
          merged.set(responseHeader, 0);
          merged.set(frame, responseHeader.byteLength);
          if (safeSendWS(ws, merged)) onDownBytes(merged.byteLength);
        } else if (safeSendWS(ws, frame)) {
          onDownBytes(frame.byteLength);
        }
      }
    } catch {
      /* ignore failed DoH query */
    }
  };

  const write = async (bytes) => {
    try {
      if (!bytes || bytes.byteLength < 2) {
        safeCloseWS(ws);
        return;
      }
      if (protocol === 'vmess') {
        resolveQuery(bytes, null).catch(() => {});
        return;
      }
      if (protocol === 'trojan') {
        let offset = 0;
        let parsedAny = false;
        while (offset + 8 <= bytes.byteLength) {
          const atyp = bytes[offset];
          let addrEnd = offset + 1;
          if (atyp === 1) addrEnd += 4;
          else if (atyp === 3) {
            if (offset + 2 > bytes.byteLength) break;
            addrEnd += 1 + bytes[offset + 1];
          } else if (atyp === 4) addrEnd += 16;
          else break;
          const prefixEnd = addrEnd + 2;
          if (prefixEnd + 4 > bytes.byteLength) break;
          const len = (bytes[prefixEnd] << 8) | bytes[prefixEnd + 1];
          const payloadStart = prefixEnd + 4;
          if (payloadStart + len > bytes.byteLength) break;
          const prefix = bytes.subarray(offset, prefixEnd);
          const query = bytes.subarray(payloadStart, payloadStart + len);
          offset = payloadStart + len;
          parsedAny = true;
          resolveQuery(query, prefix).catch(() => {});
        }
        if (!parsedAny) safeCloseWS(ws);
        return;
      }

      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let parsedAny = false;
      for (let i = 0; i + 2 <= bytes.byteLength; ) {
        const len = view.getUint16(i, false);
        if (len === 0 || i + 2 + len > bytes.byteLength) break;
        const query = bytes.subarray(i + 2, i + 2 + len);
        i += 2 + len;
        parsedAny = true;
        resolveQuery(query, null).catch(() => {});
      }
      if (!parsedAny) safeCloseWS(ws);
    } catch {
      safeCloseWS(ws);
    }
  };

  return { write };
}

/* --------------------------------------------------- Private DoH HTTP route */

function escapeHtmlBasic(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function renderDoHGuideHtml({ dohUrl, upstream, ok, rttMs, sampleIp, dailyLimit = DOH_DEFAULT_DAILY_LIMIT }) {
  const safeUrl = escapeHtmlBasic(dohUrl);
  const safeUp = escapeHtmlBasic(upstream);
  const safeIp = escapeHtmlBasic(sampleIp || '—');
  const safeLimit = Math.max(50, Math.min(10000, Math.round(Number(dailyLimit) || DOH_DEFAULT_DAILY_LIMIT)));
  return `<!DOCTYPE html>
<html lang="id" dir="ltr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex,nofollow" />
<title>NIGHTLINES — Private DoH Resolver</title>
<style>
  :root{--bg:#f4efe4;--paper:#fbf8f1;--ink:#111111;--muted:#52504b;--line:#111111;--ok:#14532d;--ok-bg:#dcfce7;--bad:#7f1d1d;--bad-bg:#fee2e2;}
  [data-theme="dark"]{--bg:#0c0c0d;--paper:#151517;--ink:#f1ece1;--muted:#a39e93;--line:#e5dfd2;--ok:#86efac;--ok-bg:#14301f;--bad:#fca5a5;--bad-bg:#3b1616;}
  *{box-sizing:border-box;margin:0;padding:0;}
  body{background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.7;padding:24px 14px;}
  .sheet{max-width:760px;margin:0 auto;background:var(--paper);border:2px solid var(--line);box-shadow:6px 6px 0 var(--line);padding:24px;}
  .top{display:flex;justify-content:space-between;align-items:center;gap:10px;border-bottom:3px double var(--line);padding-bottom:12px;margin-bottom:16px;flex-wrap:wrap;}
  .brand{font-family:Georgia,serif;font-weight:900;font-size:1.5rem;letter-spacing:.08em;}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1.5px solid var(--line);font-weight:700;font-size:.82rem;background:${ok ? 'var(--ok-bg)' : 'var(--bad-bg)'};color:${ok ? 'var(--ok)' : 'var(--bad)'};}
  .url-box{direction:ltr;text-align:left;font-family:ui-monospace,Consolas,monospace;font-size:.86rem;background:var(--bg);border:1.5px solid var(--line);padding:12px;word-break:break-all;margin:12px 0;}
  .btns{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:18px;}
  button,a.btn{cursor:pointer;background:var(--ink);color:var(--paper);border:1.5px solid var(--line);padding:8px 14px;font-weight:700;font-size:.85rem;text-decoration:none;display:inline-flex;align-items:center;gap:6px;--sh-d:3px;box-shadow:var(--sh-d) var(--sh-d) 0 0 var(--line);transform:translate3d(0,0,0);transition:transform .16s cubic-bezier(.22,1,.36,1),box-shadow .16s cubic-bezier(.22,1,.36,1);}
  button:hover,a.btn:hover{transform:translate3d(-1px,-1px,0);box-shadow:calc(var(--sh-d) + 1px) calc(var(--sh-d) + 1px) 0 0 var(--line);}
  button:active,a.btn:active{transform:translate3d(var(--sh-d),var(--sh-d),0);box-shadow:0 0 0 0 var(--line);transition-duration:.06s;}
  button.sec,a.btn.sec{background:var(--paper);color:var(--ink);}
  .ic{width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:0 0 auto;}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:14px 0 18px;}
  .kv{border:1px solid var(--line);padding:10px;background:var(--bg);}
  .kv small{display:block;color:var(--muted);font-size:.75rem;}
  .kv b{font-family:ui-monospace,Consolas,monospace;font-size:.92rem;direction:ltr;display:inline-block;}
  h2{font-size:1rem;border-bottom:1px solid var(--line);padding-bottom:5px;margin:16px 0 10px;}
  ul{padding-left:20px;font-size:.9rem;}
  li{margin-bottom:7px;}
  code{font-family:ui-monospace,Consolas,monospace;background:var(--bg);padding:1px 5px;border:1px solid var(--line);direction:ltr;display:inline-block;font-size:.82rem;}
  .foot{margin-top:20px;padding-top:10px;border-top:1px solid var(--line);font-size:.78rem;color:var(--muted);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;}
</style>
</head>
<body>
  <div class="sheet">
    <div class="top">
      <div>
        <div class="brand">NIGHTLINES · PRIVATE DoH</div>
        <div style="font-size:.82rem;color:var(--muted)">Server DNS-over-HTTPS Pribadi (Anti-Sensor &amp; Anti-DNS Poisoning) · V${PANEL_VERSION}</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        <span class="badge">${ok ? `<svg class="ic" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg> Aktif &amp; Siap (${rttMs}ms)` : `<svg class="ic" viewBox="0 0 24 24"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg> Galat Koneksi Upstream`}</span>
        <button class="sec" type="button" id="th-btn" title="Ubah tema"><svg class="ic" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg></button>
      </div>
    </div>

    <p style="font-size:.92rem;">Alamat ini adalah <b>server standar RFC 8484 DNS-over-HTTPS</b>. Membukanya langsung di browser akan menampilkan halaman panduan ini; untuk menggunakannya, tempel alamat di bawah pada pengaturan <b>Secure DNS</b> di browser atau klien Anda:</p>

    <div class="url-box" id="doh-url">${safeUrl}</div>
    <div class="btns">
      <button type="button" id="copy-btn"><svg class="ic" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="1"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg><span id="copy-lbl">Salin Alamat DoH Pribadi</span></button>
      <a class="btn sec" href="${safeUrl}?name=example.com&type=A" target="_blank" rel="noopener noreferrer"><span>Uji Langsung JSON DNS (example.com)</span><svg class="ic" viewBox="0 0 24 24"><path d="M7 17L17 7M7 7h10v10"/></svg></a>
    </div>

    <div class="grid">
      <div class="kv"><small>Protokol Didukung</small><b>RFC 8484 (POST / ?dns=) + JSON</b></div>
      <div class="kv"><small>Server Upstream</small><b>${safeUp}</b></div>
      <div class="kv"><small>Uji Resolusi Langsung</small><b>${safeIp} (${rttMs}ms)</b></div>
      <div class="kv"><small>Batas Pemakaian Token</small><b>${safeLimit}/hari · ${DOH_BURST_PER_MIN}/mnt · Max 4 KiB</b></div>
    </div>

    <div style="border:1.5px solid var(--line);background:var(--bad-bg);color:var(--ink);padding:12px;margin:12px 0;font-size:.86rem;">
      <b>PERINGATAN PEMAKAIAN TERBATAS (NOT WHOLE-HOME DNS):</b> Endpoint Private DoH ini <b>BUKAN</b> untuk DNS seluruh rumah/router/LAN. Gunakan hanya pada 1–2 perangkat atau pengaturan <i>Remote DNS</i> klien proxy agar kuota Cloudflare Workers Free Plan (100.000 request/hari) tidak habis oleh trafik DNS jaringan rumah. Untuk DNS seluruh rumah, gunakan AdGuardHome, Pi-hole, atau resolver lokal di VPS/router Anda.
    </div>

    <h2>Cara Pengaturan di Browser &amp; Klien</h2>
    <ul>
      <li><b>Chrome / Brave / Edge (Windows, Mac, Android):</b> Buka <code>Settings → Privacy and security → Security → Use secure DNS</code>, pilih <code>With Custom</code>, lalu tempel tautan di atas.</li>
      <li><b>Firefox:</b> Buka <code>Settings → Privacy &amp; Security → DNS over HTTPS → Max Protection</code>, pilih <code>Custom</code>, lalu masukkan tautan di atas.</li>
      <li><b>v2rayNG / MahsaNG / Hiddify / Streisand:</b> Pada pengaturan <code>Remote DNS</code> atau <code>DoH</code> klien, masukkan tautan lengkap <code>https://...</code> ini (sudah disuntikkan otomatis pada langganan NIGHTLINES).</li>
      <li><b>Catatan Penting Android:</b> Menu <i>Private DNS</i> di pengaturan sistem Android hanya menerima protokol <code>DoT (port 853 tanpa https://)</code>; untuk Android, masukkan tautan di atas ke dalam <b>Chrome / Firefox</b> atau aplikasi <b>Intra / RethinkDNS</b>.</li>
    </ul>

    <div class="foot">
      <span style="display:inline-flex;align-items:center;gap:6px"><svg class="ic" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg> Layanan 100% Gratis &amp; Sumber Terbuka — Tidak Untuk Dijual (100% Free &amp; Not For Sale)</span>
      <span dir="ltr">NIGHTLINES V${PANEL_VERSION}</span>
    </div>
  </div>
  <script>
    (function(){
      var root=document.documentElement;
      function lsGet(k){try{return localStorage.getItem(k);}catch(e){return null;}}
      function lsSet(k,v){try{localStorage.setItem(k,v);}catch(e){}}
      if(lsGet('nl_theme')==='dark')root.setAttribute('data-theme','dark');
      document.getElementById('th-btn').onclick=function(){
        var next=root.getAttribute('data-theme')==='dark'?'light':'dark';
        root.setAttribute('data-theme',next);
        lsSet('nl_theme',next);
      };
      document.getElementById('copy-btn').onclick=function(){
        var lbl=document.getElementById('copy-lbl');
        var val=document.getElementById('doh-url').textContent||'';
        var done=function(){lbl.textContent='Tersalin';setTimeout(function(){lbl.textContent='Salin Alamat DoH Pribadi';},1800);};
        try{
          if(navigator.clipboard&&navigator.clipboard.writeText){
            navigator.clipboard.writeText(val).then(done).catch(function(){
              var ta=document.createElement('textarea');ta.value=val;ta.style.position='fixed';ta.style.opacity='0';
              document.body.appendChild(ta);ta.select();try{document.execCommand('copy');}catch(e){}
              document.body.removeChild(ta);done();
            });
            return;
          }
        }catch(e){}
        var ta=document.createElement('textarea');ta.value=val;ta.style.position='fixed';ta.style.opacity='0';
        document.body.appendChild(ta);ta.select();try{document.execCommand('copy');}catch(e){}
        document.body.removeChild(ta);done();
      };
    })();
  </script>
</body>
</html>`;
}

function buildDoHLimitedHeaders(extra = {}, quotaInfo = null) {
  const headers = {
    ...extra,
    'x-nightlines-doh-scope': 'limited-client-only',
  };
  if (quotaInfo && typeof quotaInfo.used === 'number' && typeof quotaInfo.limit === 'number') {
    headers['x-nightlines-doh-quota'] = `${quotaInfo.used}/${quotaInfo.limit}`;
  }
  return headers;
}

async function readBoundedBytes(request, maxBytes) {
  if (!request?.body) {
    const ab = await request.arrayBuffer();
    if (ab.byteLength > maxBytes) return { tooLarge: true, bytes: null };
    return { tooLarge: false, bytes: new Uint8Array(ab) };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          return { tooLarge: true, bytes: null };
        }
        chunks.push(value);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { tooLarge: false, bytes: out };
}

export async function handlePrivateDoH(request, upstreamDoH = 'https://1.1.1.1/dns-query', options = {}) {
  try {
    const reqSignal = request?.signal || null;
    const url = new URL(request.url);
    const quotaInfo = options && typeof options === 'object' ? (options.quotaInfo || null) : null;
    const dailyLimit = Math.max(50, Math.min(10000, Math.round(Number(options?.dailyLimit) || DOH_DEFAULT_DAILY_LIMIT)));
    const safeUpstream = /^https:\/\//i.test(String(upstreamDoH || ''))
      ? upstreamDoH
      : 'https://1.1.1.1/dns-query';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildDoHLimitedHeaders({
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type, accept',
        }, quotaInfo),
      });
    }

    if (request.method === 'POST') {
      const declaredLen = Number(request.headers.get('content-length') || 0);
      if (declaredLen > DOH_MAX_QUERY_BYTES) {
        dohQuotaStats.blockedOversize++;
        return new Response('DNS message too large (max 4096 bytes)', {
          status: 413,
          headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
        });
      }
      const { tooLarge, bytes: body } = await readBoundedBytes(request, DOH_MAX_QUERY_BYTES);
      if (tooLarge) {
        dohQuotaStats.blockedOversize++;
        return new Response('DNS message too large (max 4096 bytes)', {
          status: 413,
          headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
        });
      }
      if (!body || body.byteLength < DOH_MIN_QUERY_BYTES) {
        return new Response('Invalid DNS message size', {
          status: 400,
          headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
        });
      }
      const res = await fetchWithTimeout(
        safeUpstream,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/dns-message',
            accept: 'application/dns-message',
          },
          body,
        },
        8000,
        reqSignal
      );
      return new Response(res.body, {
        status: res.status,
        headers: buildDoHLimitedHeaders({
          'content-type': res.headers.get('content-type') || 'application/dns-message',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        }, quotaInfo),
      });
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      // 1) RFC 8484 Wireformat DoH: GET /dns-query/<token>?dns=<base64url>
      if (url.searchParams.has('dns')) {
        const dnsParam = url.searchParams.get('dns') || '';
        if (dnsParam.length > 5464) {
          dohQuotaStats.blockedOversize++;
          return new Response('DNS query too large (max 4096 bytes)', {
            status: 413,
            headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
          });
        }
        if (!dnsParam || dnsParam.length < 16 || !/^[A-Za-z0-9_-]+={0,2}$/.test(dnsParam)) {
          return new Response('Invalid dns parameter', {
            status: 400,
            headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
          });
        }
        const cacheKey = `get|${safeUpstream}|${dnsParam}`;
        const hit = DOH_WIRE_CACHE.get(cacheKey);
        if (hit && Date.now() < hit.exp) {
          dohStats.hits++;
          return new Response(request.method === 'HEAD' ? null : hit.bytes, {
            status: 200,
            headers: buildDoHLimitedHeaders({
              'content-type': 'application/dns-message',
              'cache-control': 'private, max-age=60',
              'access-control-allow-origin': '*',
              'x-nightlines-doh-cache': 'HIT',
            }, quotaInfo),
          });
        }
        dohStats.misses++;
        const target = new URL(safeUpstream);
        target.searchParams.set('dns', dnsParam);
        const res = await fetchWithTimeout(
          target.toString(),
          { method: 'GET', headers: { accept: 'application/dns-message' } },
          6000,
          reqSignal
        );
        if (res.ok) {
          const buf = new Uint8Array(await res.arrayBuffer());
          if (buf.byteLength >= 12 && buf.byteLength <= 4096) {
            setBoundedMap(DOH_WIRE_CACHE, cacheKey, { bytes: buf, exp: Date.now() + 60_000 }, DOH_WIRE_MAX);
          }
          return new Response(request.method === 'HEAD' ? null : buf, {
            status: 200,
            headers: buildDoHLimitedHeaders({
              'content-type': res.headers.get('content-type') || 'application/dns-message',
              'cache-control': 'private, max-age=60',
              'access-control-allow-origin': '*',
              'x-nightlines-doh-cache': 'MISS',
            }, quotaInfo),
          });
        }
        return new Response(request.method === 'HEAD' ? null : res.body, {
          status: res.status,
          headers: buildDoHLimitedHeaders({
            'content-type': res.headers.get('content-type') || 'application/dns-message',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          }, quotaInfo),
        });
      }

      // 2) JSON DoH API: GET /dns-query/<token>?name=example.com&type=A
      if (url.searchParams.has('name')) {
        const qName = String(url.searchParams.get('name') || '').trim();
        if (!qName || qName.length > 253 || /[\s/\\<>]/.test(qName)) {
          return new Response('Invalid DNS name', {
            status: 400,
            headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
          });
        }
        if (url.searchParams.has('type')) {
          const qType = String(url.searchParams.get('type') || '').trim();
          const isNumericType = /^[0-9]{1,5}$/.test(qType);
          if (!/^([A-Z]{1,10}|[0-9]{1,5})$/i.test(qType) || (isNumericType && Number(qType) > 65535)) {
            return new Response('Invalid DNS type', {
              status: 400,
              headers: buildDoHLimitedHeaders({ 'cache-control': 'no-store' }, quotaInfo),
            });
          }
        }
        const jsonBase = safeUpstream.includes('1.1.1.1')
          ? 'https://cloudflare-dns.com/dns-query'
          : safeUpstream;
        const target = new URL(jsonBase);
        for (const k of ['name', 'type', 'do', 'cd', 'ct']) {
          if (url.searchParams.has(k)) target.searchParams.set(k, url.searchParams.get(k) || '');
        }
        const res = await fetchWithTimeout(
          target.toString(),
          { method: 'GET', headers: { accept: 'application/dns-json' } },
          8000,
          reqSignal
        );
        return new Response(request.method === 'HEAD' ? null : res.body, {
          status: res.status,
          headers: buildDoHLimitedHeaders({
            'content-type': 'application/dns-json; charset=utf-8',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          }, quotaInfo),
        });
      }

      // 3) Direct browser visit (`GET /dns-query/<token>` with no query params):
      //    Run a quick live upstream health check and render the interactive setup guide!
      const t0 = Date.now();
      let ok = false;
      let sampleIp = '';
      if (request.method === 'GET') {
        try {
          const probeBase = safeUpstream.includes('1.1.1.1')
            ? 'https://cloudflare-dns.com/dns-query'
            : safeUpstream;
          const probeUrl = new URL(probeBase);
          probeUrl.searchParams.set('name', 'example.com');
          probeUrl.searchParams.set('type', 'A');
          const probeRes = await fetchWithTimeout(
            probeUrl.toString(),
            { method: 'GET', headers: { accept: 'application/dns-json' } },
            3500,
            reqSignal
          );
          if (probeRes.ok) {
            const data = await probeRes.json();
            const aRec = (data?.Answer || []).find((r) => r && r.type === 1);
            ok = Number(data?.Status) === 0;
            sampleIp = aRec ? String(aRec.data) : 'OK';
          }
        } catch {
          ok = false;
        }
      }
      const rttMs = Date.now() - t0;
      const cleanSelfUrl = `${url.origin}${url.pathname}`;
      const html = renderDoHGuideHtml({
        dohUrl: cleanSelfUrl,
        upstream: safeUpstream,
        ok,
        rttMs,
        sampleIp,
        dailyLimit,
      });
      return new Response(request.method === 'HEAD' ? null : html, {
        status: 200,
        headers: buildDoHLimitedHeaders({
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store, private',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'x-robots-tag': 'noindex, nofollow, noarchive',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        }, quotaInfo),
      });
    }

    return new Response('Method Not Allowed', { status: 405 });
  } catch {
    return new Response(
      JSON.stringify({ ok: false, error: 'Upstream DoH unreachable' }),
      {
        status: 502,
        headers: buildDoHLimitedHeaders({
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        }, options?.quotaInfo || null),
      }
    );
  }
}

/* ------------------------------------------- Server-side ProxyIP / Chain probe */

export async function probeOutboundEndpoint(spec, parentSignal = null, options = null) {
  const t0 = Date.now();
  let tid = null;
  let openedSock = null;
  let onAbort = null;

  try {
    if (parentSignal?.aborted) return { ok: false, error: 'Permintaan dibatalkan', latencyMs: 0 };
    const raw = String(spec || '').trim();
    if (!raw) return { ok: false, error: 'Alamat kosong' };

    const timeoutPromise = new Promise((_, rej) => {
      tid = setTimeout(() => rej(new Error('Timeout (5s)')), 5000);
      if (parentSignal && typeof parentSignal.addEventListener === 'function') {
        onAbort = () => rej(new Error('Permintaan dibatalkan'));
        parentSignal.addEventListener('abort', onAbort, { once: true });
      }
    });

    if (/^(socks4a?|socks5?h?|https?|vless|vmess|trojan|ss):\/\//i.test(raw) || isStructuredChainConfig(raw)) {
      clearTimeout(tid);tid=null;
      const useVpc = isVpcChainEnabled(options?.settings);
      const parsedChain = parseChainProxy(raw);
      if (useVpc && parsedChain?.protocol === 'https') {
        throw new Error('Chain HTTPS (https://) tidak didukung saat mode VPC aktif — Workers VPC connect() hanya mendukung TCP plaintext (gunakan SOCKS4/SOCKS5).');
      }
      const dialFn = useVpc
        ? (typeof options?.deps?.vpcConnect === 'function'
            ? options.deps.vpcConnect
            : getVpcConnect(options?.env, options?.settings?.chainVpcHost || ''))
        : (options?.deps?.connect || safeConnect);
      const chained = await connectChain(raw, 'www.gstatic.com', 443, dialFn, 4800, parentSignal);
      openedSock=chained.socket;safeCloseSocket(openedSock);
      const vpcOverride = useVpc ? parseVpcHostOverride(options?.settings?.chainVpcHost || '') : null;
      const effHost = vpcOverride?.host || parsedChain.host;
      const effPort = vpcOverride?.port || parsedChain.port;
      const masked = `${parsedChain.protocol}://${effHost}:${effPort}` +
        (parsedChain.net ? ` (${parsedChain.net}${parsedChain.tls ? '+tls' : ''})` : '') +
        (useVpc ? ' (vpc)' : '');
      return {
        ok: true,
        route: 'chain',
        'x-nightlines-route': 'chain',
        stage: `${parsedChain.protocol}-${parsedChain.net || 'tcp'}-connected`,
        protocol: parsedChain.protocol,
        transport: parsedChain.net || 'tcp',
        target: masked,
        viaVpc: useVpc,
        latencyMs: Date.now() - t0,
      };
    }

    const ep = parseEndpoint(raw, 443);
    if (!ep) return { ok: false, route: 'none', 'x-nightlines-route': 'none', error: 'Format alamat tidak valid' };

    openedSock = await safeConnect(ep.host, ep.port, { allowHalfOpen: true });
    await Promise.race([openedSock.opened, timeoutPromise]);
    const latencyMs = Date.now() - t0;
    safeCloseSocket(openedSock);
    return { ok: true, route: 'proxyip', 'x-nightlines-route': 'proxyip', target: `${ep.host}:${ep.port}`, latencyMs };
  } catch (err) {
    safeCloseSocket(openedSock);
    return {
      ok: false,
      route: 'none',
      'x-nightlines-route': 'none',
      error: err && err.message ? err.message : String(err),
      latencyMs: Date.now() - t0,
    };
  } finally {
    if (tid) clearTimeout(tid);
    if (onAbort && parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onAbort);
    }
  }
}

/* ------------------------------------------------------- WebSocket helpers */

function makeReadableWS(ws, earlyDataHeader) {
  let streamDone = false;

  const safeEnqueue = (controller, data) => {
    if (streamDone || data == null) return;
    try {
      controller.enqueue(data);
    } catch {
      streamDone = true;
    }
  };

  const safeFinish = (controller) => {
    if (streamDone) return;
    streamDone = true;
    try {
      controller.close();
    } catch {
      /* ignore if already closed/errored */
    }
  };

  const safeFail = (controller, err) => {
    if (streamDone) return;
    streamDone = true;
    try {
      controller.error(err);
    } catch {
      /* ignore if already closed/errored */
    }
  };

  return new ReadableStream({
    start(controller) {
      ws.addEventListener('message', (event) => {
        safeEnqueue(controller, event.data);
      });
      ws.addEventListener('close', () => {
        safeCloseWS(ws);
        safeFinish(controller);
      });
      ws.addEventListener('error', (ev) => {
        try { if (ev && typeof ev.preventDefault === 'function') ev.preventDefault(); } catch {}
        safeCloseWS(ws);
        safeFinish(controller);
      });

      const { earlyData, error } = base64ToArrayBuffer(earlyDataHeader);
      if (error) {
        setTimeout(() => {
          safeCloseWS(ws);
          safeFinish(controller);
        }, 0);
      } else if (earlyData) {
        setTimeout(() => safeEnqueue(controller, earlyData), 0);
      }
    },
    cancel() {
      streamDone = true;
      safeCloseWS(ws);
    },
  });
}

async function toBytes(chunk) {
  try {
    if (!chunk) return new Uint8Array(0);
    if (chunk instanceof Uint8Array) return chunk;
    if (chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer());
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (typeof chunk === 'string') return ENC.encode(chunk);
    return new Uint8Array(chunk);
  } catch {
    return new Uint8Array(0);
  }
}

function base64ToArrayBuffer(base64Str) {
  if (!base64Str || typeof base64Str !== 'string') return { earlyData: null, error: null };
  try {
    const trimmed = base64Str.split(',')[0].trim();
    if (!trimmed || /[^A-Za-z0-9+/_=-]/.test(trimmed)) {
      return { earlyData: null, error: null };
    }
    const norm = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const pad = norm + '==='.slice((norm.length + 3) % 4);
    const decoded = atob(pad);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    if (bytes.byteLength < 24) {
      return { earlyData: null, error: null };
    }
    return { earlyData: bytes, error: null };
  } catch {
    return { earlyData: null, error: null };
  }
}

/* ------------------------------------------- VLESS XHTTP (SplitHTTP) Inbound */

const XHTTP_SESSIONS = new Map();
const XHTTP_MAX_SESSIONS = 64;
const XHTTP_MAX_PREAUTH_SESSIONS = 16;
const XHTTP_MAX_REORDER = 32;
const XHTTP_MAX_PACKET_BYTES = 2 * 1024 * 1024;
const XHTTP_PREAUTH_PACKET_BYTES = 64 * 1024;
const XHTTP_MAX_PENDING_BYTES_PER_SESSION = 4 * 1024 * 1024;
const XHTTP_MAX_PENDING_BYTES_TOTAL = 32 * 1024 * 1024;
const XHTTP_PREAUTH_IDLE_TTL_MS = 10_000;
const XHTTP_AUTH_IDLE_TTL_MS = 300_000;
let XHTTP_PENDING_BYTES_TOTAL = 0;
const EMPTY_TROJAN_MAP = new Map();

function oldestXhttpSession(predicate = () => true) {
  let oldest = null;
  for (const sess of XHTTP_SESSIONS.values()) {
    if (!predicate(sess)) continue;
    if (!oldest || sess.lastActivity < oldest.lastActivity) oldest = sess;
  }
  return oldest;
}

function releasePendingPacket(session, seq) {
  const pkt = session.pendingPackets.get(seq);
  if (!pkt) return null;
  session.pendingPackets.delete(seq);
  const bytes = pkt.byteLength || 0;
  session.pendingBytes = Math.max(0, session.pendingBytes - bytes);
  XHTTP_PENDING_BYTES_TOTAL = Math.max(0, XHTTP_PENDING_BYTES_TOTAL - bytes);
  return pkt;
}

function releaseSessionPendingBytes(session) {
  if (!session.pendingBytes) {
    session.pendingPackets.clear();
    return;
  }
  XHTTP_PENDING_BYTES_TOTAL = Math.max(0, XHTTP_PENDING_BYTES_TOTAL - session.pendingBytes);
  session.pendingBytes = 0;
  session.pendingPackets.clear();
}

function countPreauthXhttpSessions() {
  let count = 0;
  for (const sess of XHTTP_SESSIONS.values()) {
    if (sess.user === null && !sess.closed) count++;
  }
  return count;
}

export function clearXhttpSessions() {
  for (const [, sess] of XHTTP_SESSIONS) {
    try { sess.close(); } catch {}
  }
  XHTTP_SESSIONS.clear();
  XHTTP_PENDING_BYTES_TOTAL = 0;
}

function pruneIdleXhttpSessions(now = Date.now()) {
  for (const [, sess] of XHTTP_SESSIONS) {
    const idleTtl = sess.user === null ? XHTTP_PREAUTH_IDLE_TTL_MS : XHTTP_AUTH_IDLE_TTL_MS;
    if (sess.closed || now - sess.lastActivity > idleTtl) {
      try { sess.close(); } catch {}
    }
  }
  while (XHTTP_SESSIONS.size >= XHTTP_MAX_SESSIONS) {
    const oldestPreauth = oldestXhttpSession((sess) => sess.user === null);
    if (!oldestPreauth) break;
    try { oldestPreauth.close(); } catch { break; }
  }
}

export function parseXhttpRoute(pathname, configuredPath = '/xhttp') {
  const raw = String(pathname || '');
  let base = String(configuredPath || '/xhttp').trim().split('?')[0].replace(/\/+$/, '');
  if (!base || base === '/' || !base.startsWith('/')) base = '/xhttp';
  if (raw === base || raw === base + '/') {
    return { matched: true, mode: 'stream-one', sessionId: '', seq: -1 };
  }
  if (!raw.startsWith(base + '/')) {
    return { matched: false, mode: '', sessionId: '', seq: -1 };
  }
  const rest = raw.slice(base.length + 1).split('/').filter(Boolean);
  if (rest.length === 1 && /^[A-Za-z0-9_-]{16,64}$/.test(rest[0])) {
    return { matched: true, mode: 'packet-up', sessionId: rest[0], seq: -1 };
  }
  if (rest.length === 2 && /^[A-Za-z0-9_-]{16,64}$/.test(rest[0]) && /^\d{1,9}$/.test(rest[1])) {
    return { matched: true, mode: 'packet-up', sessionId: rest[0], seq: Number(rest[1]) };
  }
  return { matched: false, mode: '', sessionId: '', seq: -1 };
}

async function dialXhttpOutbound({
  addressRemote,
  portRemote,
  settings = {},
  pathProxy = '',
  env = null,
  ctx = null,
  transport = 'xhttp-stream-one',
  onRoute = null,
  deps = null,
  signal = null,
}) {
  const connectFn = deps?.connect || safeConnect;
  const chainDialFn = deps?.connectChain || ((spec, host, port, timeoutMs, sig) => dialChainRuntime(spec, host, port, timeoutMs, sig, { settings, env, deps, connectFn }));
  const nat64ResolveFn = deps?.resolveNat64 || resolveNat64Target;
  const defaultProxyIPs = deps && Array.isArray(deps.defaultProxyIPs) ? deps.defaultProxyIPs : DEFAULT_PROXY_IPS;
  const nowFn = typeof deps?.now === 'function' ? deps.now : Date.now;
  const healthTtlSec = Number(deps?.healthTtlSec) > 0 ? Number(deps.healthTtlSec) : OUTBOUND_HEALTH_TTL_SEC;

  const plan = buildOutboundRoutePlan({ settings, pathProxy, defaultProxyIPs });
  const { mode, steps } = plan;
  const targetLabel = `${addressRemote}:${portRemote}`;
  const attempts = [];
  const startMs = Date.now();

  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    if (signal?.aborted) throw new Error('XHTTP dial aborted');
    const step = steps[stepIdx];
    const stepTimeout = resolveStageTimeout(step.type, { settings, mode, deps });
    const cacheableId =
      mode !== 'primary' && mode !== 'strict' && step.type === 'proxyip'
        ? String(step.endpoint || '').trim()
        : '';

    if (cacheableId) {
      const cached = await isOutboundRouteDead(step.type, cacheableId, {
        deps,
        now: nowFn(),
        ttlSec: healthTtlSec,
      });
      if (cached.dead) {
        attempts.push({ route: step.type, ok: false, skipped: true, reason: `skipped dead ${step.type}` });
        continue;
      }
    }

    let socket = null;
    let initialPreRead = null;
    const stepT0 = Date.now();
    try {
      if (step.type === 'direct') {
        socket = await connectFn(addressRemote, portRemote, TCP_CONNECT_OPTIONS);
      } else if (step.type === 'chain') {
        const maxChainTries = mode === 'primary' ? 2 : 1;
        let lastErr = null;
        for (let t = 0; t < maxChainTries; t++) {
          try {
            const chained = await chainDialFn(settings.chainProxy, addressRemote, portRemote, stepTimeout.connectMs, signal);
            socket = chained?.socket || null;
            initialPreRead = chained?.leftover || null;
            if (!socket) throw new Error('Chain outbound returned no socket');
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            safeCloseSocket(socket);
            socket = null;
            initialPreRead = null;
            const msg = String(err?.message || err).toLowerCase();
            const nonTransient = msg.includes('ditolak') || msg.includes('tidak didukung') || msg.includes('tidak diizinkan') || msg.includes('tidak valid') || msg.includes('dibatalkan') || msg.includes('binding vpc') || msg.includes('nl_vpc') || msg.includes('tidak ditemukan') || msg.includes('plaintext');
            if (t + 1 < maxChainTries && !nonTransient && !signal?.aborted) {
              await new Promise((r) => setTimeout(r, settings.gamingPreset ? 100 : 180));
              continue;
            }
            throw err;
          }
        }
        if (lastErr) throw lastErr;
      } else if (step.type === 'proxyip') {
        const ep = parseEndpoint(step.endpoint, portRemote);
        if (!ep) {
          attempts.push({ route: 'proxyip', ok: false, reason: `invalid proxyip: ${step.endpoint}` });
          continue;
        }
        socket = await connectFn(ep.host, ep.explicitPort ? ep.port : portRemote, TCP_CONNECT_OPTIONS);
      } else if (step.type === 'nat64') {
        const prefixes = Array.isArray(settings.nat64Prefixes) && settings.nat64Prefixes.length > 0
          ? settings.nat64Prefixes
          : DEFAULT_NAT64_PREFIXES;
        const natHost = await nat64ResolveFn(addressRemote, prefixes, settings.upstreamDoH, stepTimeout.connectMs);
        if (!natHost) {
          attempts.push({ route: 'nat64', ok: false, reason: 'NAT64 resolution failed' });
          continue;
        }
        socket = await connectFn(natHost, portRemote, TCP_CONNECT_OPTIONS);
      }

      await awaitOpenedWithTimeout(socket, stepTimeout.connectMs, signal);
      const rttMs = Math.max(1, Date.now() - stepT0);
      if (step.type === 'proxyip' && step.endpoint) {
        recordProxyRtt(step.endpoint, rttMs);
      }
      if (cacheableId) {
        clearOutboundRouteDead(step.type, cacheableId, { deps, ctx }).catch(() => {});
      }
      attempts.push({ route: step.type, ok: true });
      const rec = recordRouteTelemetry({ route: step.type, mode, target: targetLabel, ok: true, attempts });
      emitRouteAnalytics(env, {
        route: step.type,
        mode,
        transport,
        target: targetLabel,
        ok: true,
        rttMs,
        attempts: attempts.length,
      });
      if (onRoute) onRoute(rec);
      return { socket, initialPreRead, route: step.type, mode, attempts };
    } catch (err) {
      safeCloseSocket(socket);
      const reason = String(err?.message || err);
      if (cacheableId) {
        await markOutboundRouteDead(step.type, cacheableId, reason, { deps, ctx, ttlSec: healthTtlSec, now: nowFn() });
      }
      attempts.push({ route: step.type, ok: false, reason });
    }
  }

  const detail = attempts.map((a) => `${a.route}(${a.reason || 'failed'})`).join('; ');
  const errMsg = mode === 'primary' || mode === 'strict'
    ? `XHTTP primary chain failed (fail-closed) for ${targetLabel}: ${detail}`
    : `XHTTP outbound failed for ${targetLabel}: ${detail}`;
  const failRec = recordRouteTelemetry({ route: 'none', mode, target: targetLabel, ok: false, attempts, error: errMsg });
  emitRouteAnalytics(env, {
    route: 'none',
    mode,
    transport,
    target: targetLabel,
    ok: false,
    rttMs: Math.max(1, Date.now() - startMs),
    attempts: attempts.length,
    error: errMsg,
  });
  if (onRoute) onRoute(failRec);
  const e = new Error(errMsg);
  e.code = 'ALL_ROUTES_FAILED';
  throw e;
}

function makeByteCountingTransform(onBytes) {
  return new TransformStream({
    transform(chunk, controller) {
      if (chunk) {
        const len = chunk.byteLength ?? chunk.length ?? 0;
        if (len > 0) onBytes(len);
        controller.enqueue(chunk);
      }
    },
  });
}

function makePrefixTransform(prefixChunks, onBytes) {
  let sentPrefix = false;
  return new TransformStream({
    start(controller) {
      if (!sentPrefix) {
        sentPrefix = true;
        for (const p of prefixChunks) {
          if (p && p.byteLength > 0) {
            onBytes(p.byteLength);
            controller.enqueue(p);
          }
        }
      }
    },
    transform(chunk, controller) {
      if (chunk) {
        const len = chunk.byteLength ?? chunk.length ?? 0;
        if (len > 0) onBytes(len);
        controller.enqueue(chunk);
      }
    },
  });
}

async function resolveXhttpDnsQuery(dnsWireBytes, upstreamDoH = 'https://1.1.1.1/dns-query') {
  const dohEndpoint = upstreamDoH || 'https://1.1.1.1/dns-query';
  const cacheKey = dnsWireCacheKey(dohEndpoint, dnsWireBytes);
  if (cacheKey) {
    const hit = DOH_WIRE_CACHE.get(cacheKey);
    if (hit && Date.now() < hit.exp && hit.bytes.byteLength >= 2) {
      dohStats.hits++;
      const out = new Uint8Array(hit.bytes);
      out[0] = dnsWireBytes[0];
      out[1] = dnsWireBytes[1];
      return out;
    }
  }
  dohStats.misses++;
  const res = await fetchWithTimeout(
    dohEndpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/dns-message' },
      body: dnsWireBytes,
    },
    5000
  );
  if (!res.ok) return new Uint8Array(0);
  const answer = new Uint8Array(await res.arrayBuffer());
  if (cacheKey && answer.byteLength >= 12) {
    setBoundedMap(DOH_WIRE_CACHE, cacheKey, { bytes: new Uint8Array(answer), exp: Date.now() + DOH_DEFAULT_TTL_MS }, DOH_WIRE_MAX);
  }
  return answer;
}

function buildActiveVlessMap(runtime) {
  const settings = runtime?.settings || {};
  const users = Array.isArray(runtime?.users) ? runtime.users : [];
  const now = Date.now();
  const vlessMap = new Map();
  if (settings.enableVless === false) return vlessMap;
  for (const u of users) {
    if (!u || !u.uuid) continue;
    const st = evaluateUserStatus(u, now);
    if (!st.ok) continue;
    vlessMap.set(String(u.uuid).toLowerCase(), u);
  }
  return vlessMap;
}

async function readXhttpPacketBody(request, maxBytes) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || 0);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function createPacketUpSession(sessionId, ctx, env, clientIp = 'unknown') {
  pruneIdleXhttpSessions();
  while (countPreauthXhttpSessions() >= XHTTP_MAX_PREAUTH_SESSIONS) {
    const oldestPreauth = oldestXhttpSession((sess) => sess.user === null);
    if (!oldestPreauth) break;
    oldestPreauth.close();
  }
  if (XHTTP_SESSIONS.size >= XHTTP_MAX_SESSIONS) return null;
  const downTransform = new TransformStream();
  const uplinkTransform = new TransformStream();
  const session = {
    id: sessionId,
    env,
    clientIp,
    downTransform,
    uplinkTransform,
    uplinkWriter: uplinkTransform.writable.getWriter(),
    downAttached: false,
    headerDone: false,
    headerBuf: new Uint8Array(0),
    nextSeq: 0,
    pendingPackets: new Map(),
    pendingBytes: 0,
    remoteSocket: null,
    user: null,
    route: 'none',
    upBytes: 0,
    downBytes: 0,
    accounted: false,
    closed: false,
    lastActivity: Date.now(),
    pipePromise: null,
    finalize(env) {
      if (this.accounted || !this.user) return;
      this.accounted = true;
      recordTraffic(env, ctx, this.user, this.upBytes, this.downBytes);
    },
    close(env = this.env) {
      if (this.closed) return;
      this.closed = true;
      releaseSessionPendingBytes(this);
      XHTTP_SESSIONS.delete(this.id);
      if (env) this.finalize(env);
      try { this.uplinkWriter.close().catch(() => {}); } catch {}
      safeCloseSocket(this.remoteSocket);
      try { this.downTransform.writable.close().catch(() => {}); } catch {}
    },
    abort(reason, env = this.env) {
      if (this.closed) return;
      this.closed = true;
      releaseSessionPendingBytes(this);
      XHTTP_SESSIONS.delete(this.id);
      if (env) this.finalize(env);
      try { this.uplinkWriter.abort(reason).catch(() => {}); } catch {}
      safeCloseSocket(this.remoteSocket);
      try { this.downTransform.writable.abort(reason).catch(() => {}); } catch {}
    },
  };
  session.uplinkWriter.closed?.catch(() => {});
  XHTTP_SESSIONS.set(sessionId, session);
  return session;
}

export async function handleTunnelXhttp(request, env, ctx, runtime) {
  const settings = runtime?.settings || {};
  if (settings.killSwitch) {
    return new Response('NIGHTLINES: Kill Switch active — tunnel paused.', { status: 503 });
  }
  if (settings.enableVless === false) {
    return new Response('VLESS disabled', { status: 403 });
  }

  const url = new URL(request.url);
  const routeMatch = parseXhttpRoute(url.pathname, settings.xhttpPath || '/xhttp');
  if (!routeMatch.matched) {
    return new Response('Not Found', { status: 404 });
  }

  const method = String(request.method || 'GET').toUpperCase();
  const vlessMap = buildActiveVlessMap(runtime);
  let pathProxy = '';
  try {
    pathProxy = extractPathProxyOverride(url);
  } catch {
    pathProxy = '';
  }

  // ---- Mode 1: stream-one (POST <xhttpPath> with zero-copy pipeTo streaming) ----
  if (routeMatch.mode === 'stream-one') {
    if (method !== 'POST' || !request.body) {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
    }

    const reader = request.body.getReader();
    let headerBuf = new Uint8Array(0);
    let parsed = null;
    let bodyDone = false;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          bodyDone = true;
          break;
        }
        const chunk = await toBytes(value);
        if (chunk.byteLength === 0) continue;
        const joined = new Uint8Array(headerBuf.byteLength + chunk.byteLength);
        joined.set(headerBuf, 0);
        joined.set(chunk, headerBuf.byteLength);
        headerBuf = joined;

        const attempt = parseTunnelHeader(headerBuf, vlessMap, EMPTY_TROJAN_MAP);
        if (!attempt.hasError) {
          parsed = attempt;
          break;
        }
        if (attempt.message === 'invalid vless user') {
          try { await reader.cancel(); } catch {}
          return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        if (headerBuf.byteLength > 2048 || (attempt.message !== 'frame too short' && !attempt.message.startsWith('truncated '))) {
          try { await reader.cancel(); } catch {}
          return new Response('Bad VLESS XHTTP Header', { status: 400, headers: { 'cache-control': 'no-store' } });
        }
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    if (!parsed || parsed.hasError || parsed.protocol !== 'vless') {
      return new Response('Invalid VLESS XHTTP Header', { status: 400, headers: { 'cache-control': 'no-store' } });
    }

    const { user, addressRemote, portRemote, rawClientData, responseHeader, isUDP } = parsed;
    let upBytes = headerBuf.byteLength;
    let downBytes = 0;
    let accounted = false;
    const finalize = () => {
      if (accounted || !user) return;
      accounted = true;
      recordTraffic(env, ctx, user, upBytes, downBytes);
    };

    if (isUDP) {
      if (portRemote !== 53) {
        return new Response('XHTTP UDP only supports DNS port 53', { status: 400 });
      }
      const queryBuf = rawClientData && rawClientData.byteLength >= 2 ? rawClientData : new Uint8Array(0);
      const dnsLen = queryBuf.byteLength >= 2 ? (queryBuf[0] << 8) | queryBuf[1] : 0;
      const dnsWire = dnsLen > 0 && queryBuf.byteLength >= 2 + dnsLen ? queryBuf.subarray(2, 2 + dnsLen) : new Uint8Array(0);
      const answer = dnsWire.byteLength > 0 ? await resolveXhttpDnsQuery(dnsWire, settings.upstreamDoH) : new Uint8Array(0);
      const out = new Uint8Array((responseHeader?.byteLength || 0) + (answer.byteLength > 0 ? 2 + answer.byteLength : 0));
      let off = 0;
      if (responseHeader) {
        out.set(responseHeader, off);
        off += responseHeader.byteLength;
      }
      if (answer.byteLength > 0) {
        out[off++] = (answer.byteLength >> 8) & 0xff;
        out[off++] = answer.byteLength & 0xff;
        out.set(answer, off);
      }
      downBytes += out.byteLength;
      finalize();
      return new Response(out, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'x-nightlines-transport': 'xhttp-stream-one',
        },
      });
    }

    let dial;
    try {
      dial = await dialXhttpOutbound({
        addressRemote,
        portRemote,
        settings,
        pathProxy,
        env,
        ctx,
        transport: 'xhttp-stream-one',
        onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
        deps: runtime?.deps || null,
        signal: request.signal || null,
      });
    } catch {
      finalize();
      return new Response('Bad Gateway', { status: 502, headers: { 'cache-control': 'no-store' } });
    }

    const remoteSocket = dial.socket;
    const prefixChunks = [];
    if (responseHeader && responseHeader.byteLength > 0) prefixChunks.push(responseHeader);
    if (dial.initialPreRead && dial.initialPreRead.byteLength > 0) prefixChunks.push(dial.initialPreRead);

    // Zero-copy uplink via pipeTo(): prefix initial rawClientData, then pipe remaining request.body
    const upPipe = (async () => {
      try {
        if (rawClientData && rawClientData.byteLength > 0) {
          await safeWriteSocket(remoteSocket, rawClientData);
        }
        if (!bodyDone && request.body) {
          const upCounter = makeByteCountingTransform((n) => { upBytes += n; });
          await request.body.pipeThrough(upCounter).pipeTo(remoteSocket.writable);
        } else if (remoteSocket.writable && typeof remoteSocket.writable.close === 'function') {
          try { await remoteSocket.writable.close(); } catch {}
        }
      } catch {
        safeCloseSocket(remoteSocket);
      }
    })();

    // Zero-copy downlink via pipeTo(): prefix VLESS responseHeader + initialPreRead, then stream remoteSocket.readable
    const downTransform = makePrefixTransform(prefixChunks, (n) => { downBytes += n; });
    const downPipe = remoteSocket.readable
      .pipeTo(downTransform.writable)
      .catch(() => {
        try { downTransform.writable.abort().catch(() => {}); } catch {}
      })
      .finally(() => {
        finalize();
        safeCloseSocket(remoteSocket);
      });

    const lifetime = Promise.allSettled([upPipe, downPipe]).then(() => finalize());
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(lifetime);
    }

    return new Response(downTransform.readable, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        'x-nightlines-transport': 'xhttp-stream-one',
        'x-nightlines-route': dial.route,
      },
    });
  }

  // ---- Mode 2: packet-up (GET <xhttpPath>/<sessionId> + POST <xhttpPath>/<sessionId>/<seq>) ----
  const { sessionId, seq } = routeMatch;
  const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
  const existingSession = XHTTP_SESSIONS.get(sessionId);
  if (
    (method === 'GET' || method === 'POST' || method === 'DELETE') &&
    existingSession && existingSession.clientIp !== 'unknown' && clientIp !== 'unknown' &&
    existingSession.clientIp !== clientIp
  ) {
    return new Response('Not Found', { status: 404 });
  }

  if (method === 'GET' && seq === -1) {
    let session = existingSession;
    if (!session) session = createPacketUpSession(sessionId, ctx, env, clientIp);
    if (!session) {
      return new Response('XHTTP session capacity exhausted', { status: 503 });
    }
    if (session.downAttached) {
      return new Response('Session downlink already attached', { status: 409 });
    }
    session.downAttached = true;
    session.lastActivity = Date.now();
    return new Response(session.downTransform.readable, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        'x-nightlines-transport': 'xhttp-packet-up',
      },
    });
  }

  if (method === 'DELETE' && seq === -1) {
    if (existingSession) existingSession.close(env);
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }

  if (method === 'POST' && seq >= 0) {
    const declaredLengthHeader = request.headers.get('content-length');
    const declaredLength = declaredLengthHeader === null ? NaN : Number(declaredLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > XHTTP_MAX_PACKET_BYTES) {
      return new Response('Packet too large', { status: 413 });
    }

    let session = existingSession;
    let created = false;
    if (!session) {
      if (seq > 2) {
        return new Response('Sequence window exceeded', { status: 429 });
      }
      session = createPacketUpSession(sessionId, ctx, env, clientIp);
      if (!session) {
        return new Response('XHTTP session capacity exhausted', { status: 503 });
      }
      created = true;
    }
    if (session.closed) {
      return new Response('Session closed', { status: 410 });
    }
    if (seq < session.nextSeq || session.pendingPackets.has(seq)) {
      return new Response('Duplicate sequence', { status: 409 });
    }
    const maxWindow = session.headerDone ? XHTTP_MAX_REORDER : 2;
    if (seq > session.nextSeq + maxWindow) {
      return new Response('Sequence window exceeded', { status: 429 });
    }

    const maxPacketBytes = session.headerDone ? XHTTP_MAX_PACKET_BYTES : XHTTP_PREAUTH_PACKET_BYTES;
    if (Number.isFinite(declaredLength) && declaredLength > maxPacketBytes) {
      if (created) session.close(env);
      return new Response('Packet too large', { status: 413 });
    }
    const rawBuf = await readXhttpPacketBody(request, maxPacketBytes);
    if (rawBuf === null) {
      if (created) session.close(env);
      return new Response('Packet too large', { status: 413 });
    }
    // Body reads yield: teardown, replacement, or another POST may have won.
    if (session.closed || XHTTP_SESSIONS.get(sessionId) !== session) {
      return new Response('Session closed', { status: 410 });
    }
    if (seq < session.nextSeq || session.pendingPackets.has(seq)) {
      return new Response('Duplicate sequence', { status: 409 });
    }
    if (seq !== session.nextSeq && (
      session.pendingBytes + rawBuf.byteLength > XHTTP_MAX_PENDING_BYTES_PER_SESSION ||
      XHTTP_PENDING_BYTES_TOTAL + rawBuf.byteLength > XHTTP_MAX_PENDING_BYTES_TOTAL
    )) {
      return new Response('XHTTP pending buffer full', { status: 429 });
    }
    session.lastActivity = Date.now();
    session.pendingPackets.set(seq, rawBuf);
    session.pendingBytes += rawBuf.byteLength;
    XHTTP_PENDING_BYTES_TOTAL += rawBuf.byteLength;

    // Drain all contiguous packets starting at session.nextSeq in strict order
    while (session.pendingPackets.has(session.nextSeq) && !session.closed) {
      const pkt = releasePendingPacket(session, session.nextSeq);
      session.nextSeq += 1;

      if (pkt.byteLength === 0 && session.headerDone) {
        // Explicit zero-byte FIN packet closes uplink half-open
        try { await session.uplinkWriter.close(); } catch {}
        continue;
      }
      session.upBytes += pkt.byteLength;

      if (!session.headerDone) {
        const joined = new Uint8Array(session.headerBuf.byteLength + pkt.byteLength);
        joined.set(session.headerBuf, 0);
        joined.set(pkt, session.headerBuf.byteLength);
        session.headerBuf = joined;

        const parsed = parseTunnelHeader(session.headerBuf, vlessMap, EMPTY_TROJAN_MAP);
        if (parsed.hasError) {
          if (parsed.message === 'invalid vless user') {
            session.abort(new Error('Forbidden'), env);
            return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
          }
          if (session.headerBuf.byteLength > 2048 || (parsed.message !== 'frame too short' && !parsed.message.startsWith('truncated '))) {
            session.abort(new Error('Bad VLESS header'), env);
            return new Response('Bad VLESS XHTTP Header', { status: 400, headers: { 'cache-control': 'no-store' } });
          }
          continue;
        }

        session.headerDone = true;
        session.headerBuf = new Uint8Array(0);
        session.user = parsed.user;

        if (parsed.isUDP) {
          if (parsed.portRemote !== 53) {
            session.abort(new Error('Unsupported UDP port'), env);
            return new Response('XHTTP UDP only supports DNS port 53', { status: 400 });
          }
          const q = parsed.rawClientData || new Uint8Array(0);
          const dnsLen = q.byteLength >= 2 ? (q[0] << 8) | q[1] : 0;
          const dnsWire = dnsLen > 0 && q.byteLength >= 2 + dnsLen ? q.subarray(2, 2 + dnsLen) : new Uint8Array(0);
          const answer = dnsWire.byteLength > 0 ? await resolveXhttpDnsQuery(dnsWire, settings.upstreamDoH) : new Uint8Array(0);
          const downWriter = session.downTransform.writable.getWriter();
          try {
            if (parsed.responseHeader) {
              await downWriter.write(parsed.responseHeader);
              session.downBytes += parsed.responseHeader.byteLength;
            }
            if (answer.byteLength > 0) {
              const framed = new Uint8Array(2 + answer.byteLength);
              framed[0] = (answer.byteLength >> 8) & 0xff;
              framed[1] = answer.byteLength & 0xff;
              framed.set(answer, 2);
              await downWriter.write(framed);
              session.downBytes += framed.byteLength;
            }
            await downWriter.close();
          } finally {
            try { downWriter.releaseLock(); } catch {}
          }
          session.close(env);
          continue;
        }

        let dial;
        try {
          dial = await dialXhttpOutbound({
            addressRemote: parsed.addressRemote,
            portRemote: parsed.portRemote,
            settings,
            pathProxy,
            env,
            ctx,
            transport: 'xhttp-packet-up',
            onRoute: typeof runtime?.onRoute === 'function' ? runtime.onRoute : null,
            deps: runtime?.deps || null,
            signal: request.signal || null,
          });
        } catch {
          session.abort(new Error('Bad Gateway'), env);
          return new Response('Bad Gateway', { status: 502, headers: { 'cache-control': 'no-store' } });
        }

        session.remoteSocket = dial.socket;
        session.route = dial.route;

        // Zero-copy uplink & downlink via pipeTo()
        const upPipe = session.uplinkTransform.readable
          .pipeTo(dial.socket.writable)
          .catch(() => { safeCloseSocket(dial.socket); });

        const prefixChunks = [];
        if (parsed.responseHeader && parsed.responseHeader.byteLength > 0) prefixChunks.push(parsed.responseHeader);
        if (dial.initialPreRead && dial.initialPreRead.byteLength > 0) prefixChunks.push(dial.initialPreRead);
        const downPrefix = makePrefixTransform(prefixChunks, (n) => {
          session.downBytes += n;
          session.lastActivity = Date.now();
        });
        const downPipe = dial.socket.readable
          .pipeThrough(downPrefix)
          .pipeTo(session.downTransform.writable)
          .catch(() => {
            try { session.downTransform.writable.abort().catch(() => {}); } catch {}
          })
          .finally(() => {
            session.close(env);
          });

        session.pipePromise = Promise.allSettled([upPipe, downPipe]).then(() => session.finalize(env));
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(session.pipePromise);
        }

        if (parsed.rawClientData && parsed.rawClientData.byteLength > 0) {
          await session.uplinkWriter.write(parsed.rawClientData);
        }
      } else if (pkt.byteLength > 0) {
        await session.uplinkWriter.write(pkt);
      }
    }

    return new Response(null, {
      status: 200,
      headers: {
        'cache-control': 'no-store',
        'x-nightlines-transport': 'xhttp-packet-up',
        ...(session.route && session.route !== 'none' ? { 'x-nightlines-route': session.route } : {}),
      },
    });
  }

  return new Response('Method Not Allowed', { status: 405 });
}
