/**
 * NIGHTLINES — Private DoH RFC 8484 Engine with DNSTT-Aware Passthrough & Canonical POST/GET Caching.
 *
 * Capabilities:
 *   1. Parses RFC 1035 DNS wire questions (QNAME, QTYPE, QCLASS) & answer TTLs with zero dependencies.
 *   2. Auto-detects DNSTT / DNS-tunnel queries (QTYPE=TXT/NULL or matching `dnsttDomain` suffix) and
 *      routes them with strict `no-store` passthrough + multi-resolver failover on HTTP 429/5xx.
 *   3. Caches normal POST & GET wire queries canonically by (upstream, qname, qtype, qclass) respecting
 *      upstream DNS TTL (clamped 30–300s) and rewriting the 2-byte Transaction ID on cache hit.
 */

export const DOH_MAX_QUERY_BYTES = 4096;
export const DOH_MIN_QUERY_BYTES = 12;
export const DOH_DEFAULT_DAILY_LIMIT = 2000;
export const DOH_BURST_PER_MIN = 120;
export const DOH_DNSTT_BURST_PER_MIN = 600;

const DOH_WIRE_CACHE = new Map();
const DOH_WIRE_MAX = 384;
const DOH_QUOTA_STATE = new Map();
const DOH_QUOTA_MAX = 256;
const DOH_FALLBACK_UPSTREAMS = Object.freeze([
  'https://1.1.1.1/dns-query',
  'https://dns.google/dns-query',
  'https://dns.quad9.net/dns-query',
]);

const dohStats = { hits: 0, misses: 0, dnsttPassthrough: 0 };
const dohQuotaStats = {
  allowed: 0,
  blockedDaily: 0,
  blockedBurst: 0,
  blockedOversize: 0,
};

function setBoundedMap(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function resetDoHQuotaStats() {
  DOH_QUOTA_STATE.clear();
  dohQuotaStats.allowed = 0;
  dohQuotaStats.blockedDaily = 0;
  dohQuotaStats.blockedBurst = 0;
  dohQuotaStats.blockedOversize = 0;
}

export function clearDoHCache() {
  DOH_WIRE_CACHE.clear();
  dohStats.hits = 0;
  dohStats.misses = 0;
  dohStats.dnsttPassthrough = 0;
}

export function checkAndRecordDoHQuota(
  tokenKey,
  { dailyLimit = DOH_DEFAULT_DAILY_LIMIT, burstPerMin = DOH_BURST_PER_MIN, now = Date.now() } = {}
) {
  const key = String(tokenKey || 'anon');
  const safeDaily = Math.max(50, Math.min(20000, Math.round(Number(dailyLimit) || DOH_DEFAULT_DAILY_LIMIT)));
  const safeBurst = Math.max(10, Math.min(1200, Math.round(Number(burstPerMin) || DOH_BURST_PER_MIN)));
  const day = new Date(now).toISOString().slice(0, 10);
  const minuteBucket = Math.floor(now / 60_000);

  const prev = DOH_QUOTA_STATE.get(key);
  const rec = prev && prev.day === day
    ? {
        day,
        dailyCount: prev.dailyCount,
        minuteBucket: prev.minuteBucket === minuteBucket ? minuteBucket : minuteBucket,
        minuteCount: prev.minuteBucket === minuteBucket ? prev.minuteCount : 0,
      }
    : { day, dailyCount: 0, minuteBucket, minuteCount: 0 };

  if (rec.dailyCount >= safeDaily) {
    dohQuotaStats.blockedDaily++;
    return {
      allowed: false,
      reason: 'daily_quota',
      used: rec.dailyCount,
      limit: safeDaily,
      remaining: 0,
      retrySec: Math.max(60, Math.ceil((Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)) + 1) - now) / 1000)),
    };
  }
  if (rec.minuteCount >= safeBurst) {
    dohQuotaStats.blockedBurst++;
    return {
      allowed: false,
      reason: 'burst_limit',
      used: rec.dailyCount,
      limit: safeDaily,
      remaining: Math.max(0, safeDaily - rec.dailyCount),
      retrySec: Math.max(1, 60 - Math.floor((now % 60_000) / 1000)),
    };
  }

  rec.dailyCount++;
  rec.minuteCount++;
  setBoundedMap(DOH_QUOTA_STATE, key, rec, DOH_QUOTA_MAX);
  dohQuotaStats.allowed++;
  return {
    allowed: true,
    reason: 'ok',
    used: rec.dailyCount,
    limit: safeDaily,
    remaining: Math.max(0, safeDaily - rec.dailyCount),
    retrySec: 0,
  };
}

export function getDoHCacheStats(extra = {}) {
  return {
    hits: dohStats.hits,
    misses: dohStats.misses,
    dnsttPassthrough: dohStats.dnsttPassthrough,
    wireEntries: DOH_WIRE_CACHE.size,
    jsonEntries: 0,
    ...extra,
    quota: {
      ...dohQuotaStats,
      trackedTokens: DOH_QUOTA_STATE.size,
    },
  };
}

/**
 * Parses the first DNS Question from RFC 1035 wire bytes.
 * Returns `{ qname, qtype, qclass, txid }` or `null` if malformed.
 */
export function parseDnsQuestion(wire) {
  if (!wire || wire.byteLength < 12) return null;
  const txid = (wire[0] << 8) | wire[1];
  const qdCount = (wire[4] << 8) | wire[5];
  if (qdCount < 1) return null;

  const labels = [];
  let off = 12;
  let guard = 0;
  while (off < wire.byteLength && guard++ < 128) {
    const len = wire[off++];
    if (len === 0) break;
    if ((len & 0xc0) !== 0 || off + len > wire.byteLength) return null;
    let label = '';
    for (let i = 0; i < len; i++) label += String.fromCharCode(wire[off + i]);
    labels.push(label.toLowerCase());
    off += len;
  }
  if (off + 4 > wire.byteLength) return null;
  const qtype = (wire[off] << 8) | wire[off + 1];
  const qclass = (wire[off + 2] << 8) | wire[off + 3];
  return { txid, qname: labels.join('.'), qtype, qclass };
}

/**
 * Extracts minimum answer TTL from a DNS wire response (clamped 30–300s).
 */
export function extractMinDnsTtl(wire, minSec = 30, maxSec = 300) {
  if (!wire || wire.byteLength < 12) return 60;
  const qdCount = (wire[4] << 8) | wire[5];
  const anCount = (wire[6] << 8) | wire[7];
  if (anCount < 1) return minSec;

  let off = 12;
  const skipName = () => {
    let guard = 0;
    while (off < wire.byteLength && guard++ < 128) {
      const len = wire[off];
      if (len === 0) { off += 1; return true; }
      if ((len & 0xc0) === 0xc0) { off += 2; return off <= wire.byteLength; }
      off += 1 + len;
    }
    return false;
  };

  for (let i = 0; i < qdCount; i++) {
    if (!skipName() || off + 4 > wire.byteLength) return 60;
    off += 4;
  }

  let best = maxSec;
  let found = false;
  for (let i = 0; i < anCount; i++) {
    if (!skipName() || off + 10 > wire.byteLength) break;
    const ttl = ((wire[off + 4] << 24) | (wire[off + 5] << 16) | (wire[off + 6] << 8) | wire[off + 7]) >>> 0;
    const rdLen = (wire[off + 8] << 8) | wire[off + 9];
    off += 10 + rdLen;
    if (ttl < best) best = ttl;
    found = true;
  }
  if (!found) return 60;
  return Math.max(minSec, Math.min(maxSec, best));
}

export function isDnsttQuery(question, dnsttDomain = '') {
  if (!question) return false;
  // QTYPE 16 = TXT, QTYPE 10 = NULL (used by DNSTT / iodine / DNS tunnels)
  if (question.qtype === 16 || question.qtype === 10) return true;
  const zone = String(dnsttDomain || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (zone && (question.qname === zone || question.qname.endsWith(`.${zone}`))) return true;
  return false;
}

function patchDnsTxId(cachedBytes, reqTxId) {
  const copy = new Uint8Array(cachedBytes);
  copy[0] = (reqTxId >> 8) & 0xff;
  copy[1] = reqTxId & 0xff;
  return copy;
}

function decodeBase64UrlToBytes(b64u) {
  try {
    const norm = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = norm + '==='.slice((norm.length + 3) % 4);
    const bin = atob(pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(input, init = {}, timeoutMs = 8000, parentSignal = null) {
  const ctrl = new AbortController();
  let onAbort = null;
  if (parentSignal && typeof parentSignal.addEventListener === 'function') {
    if (parentSignal.aborted) ctrl.abort();
    else {
      onAbort = () => ctrl.abort();
      parentSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (onAbort && parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onAbort);
    }
  }
}

async function readBoundedBytes(request, maxBytes) {
  if (!request?.body) return { tooLarge: false, bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        return { tooLarge: true, bytes: null };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { tooLarge: false, bytes: out };
}

function buildDoHLimitedHeaders(extra = {}, quotaInfo = null) {
  const headers = {
    'x-nightlines-doh-scope': 'limited-client-only',
    ...extra,
  };
  if (quotaInfo && typeof quotaInfo.used === 'number' && typeof quotaInfo.limit === 'number') {
    headers['x-nightlines-doh-quota'] = `${quotaInfo.used}/${quotaInfo.limit}`;
  }
  return headers;
}

function escapeHtmlBasic(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderDoHGuideHtml({ dohUrl, upstream, ok, rttMs, sampleIp, dailyLimit = DOH_DEFAULT_DAILY_LIMIT, dnsttDomain = '' }) {
  const safeUrl = escapeHtmlBasic(dohUrl);
  const safeUp = escapeHtmlBasic(upstream);
  const statusBadge = ok
    ? `<span class="badge ok">Aktif · ${rttMs} ms</span>`
    : `<span class="badge warn">Upstream tidak merespons</span>`;
  const dnsttBlock = dnsttDomain
    ? `<div class="note"><strong>DNSTT Relay Aktif (${escapeHtmlBasic(dnsttDomain)}):</strong> query TXT/tunnel otomatis melewati cache dengan multi-resolver failover. Jalankan <code>dnstt-client -doh ${safeUrl} -pubkey &lt;PUBKEY&gt; ${escapeHtmlBasic(dnsttDomain)} 127.0.0.1:7000</code>.</div>`
    : `<div class="note"><strong>Siap DNSTT:</strong> endpoint ini otomatis melewatkan cache untuk query <code>TXT</code>/<code>NULL</code> sehingga dapat langsung dipakai sebagai <code>dnstt-client -doh ${safeUrl}</code>.</div>`;

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>NIGHTLINES — Private DoH &amp; DNSTT Relay</title>
<style>
:root{--bg:#f8f9fb;--card:#ffffff;--ink:#0f172a;--muted:#475569;--line:#e2e8f0;--accent:#2563eb;--ok:#15803d;--warn:#b45309;--code-bg:#f1f5f9}
[data-theme="dark"]{--bg:#0b1120;--card:#111827;--ink:#f1f5f9;--muted:#94a3b8;--line:#1e293b;--accent:#60a5fa;--ok:#4ade80;--warn:#fbbf24;--code-bg:#0f172a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 system-ui,-apple-system,sans-serif;padding:24px 16px}
.wrap{max-width:740px;margin:0 auto}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px}
.head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px}
h1{font-size:18px;margin:0;letter-spacing:.02em}.badge{font-size:12px;font-weight:600;padding:3px 9px;border-radius:99px;border:1px solid var(--line)}
.badge.ok{color:var(--ok)}.badge.warn{color:var(--warn)}
.url-row{display:flex;gap:8px;align-items:center;background:var(--code-bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:10px 0}
.url-row code{flex:1;overflow-x:auto;font-family:ui-monospace,monospace;font-size:12.5px;white-space:nowrap}
button{background:var(--accent);color:#fff;border:0;border-radius:7px;padding:7px 12px;font-size:12.5px;font-weight:600;cursor:pointer}
.note{font-size:12.5px;color:var(--muted);border-left:3px solid var(--accent);padding:6px 12px;background:var(--code-bg);border-radius:0 6px 6px 0;margin-top:10px}
code{font-family:ui-monospace,monospace;font-size:12px}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="head">
      <h1>NIGHTLINES Private DoH</h1>
      ${statusBadge}
    </div>
    <div class="url-row"><code id="u">${safeUrl}</code><button onclick="navigator.clipboard?.writeText(document.getElementById('u').textContent)">Salin</button></div>
    <div style="font-size:12.5px;color:var(--muted)">Upstream: <code>${safeUp}</code>${sampleIp ? ` · Probe: <code>${escapeHtmlBasic(sampleIp)}</code>` : ''} · Kuota: <strong>${dailyLimit.toLocaleString('id-ID')}/hari</strong> · <strong>NOT WHOLE-HOME DNS</strong> (personal client only)</div>
    ${dnsttBlock}
  </div>
</div>
</body>
</html>`;
}

async function forwardWireWithFailover(upstreams, method, bodyOrParam, timeoutMs, signal) {
  let lastRes = null;
  for (let i = 0; i < upstreams.length; i++) {
    const up = upstreams[i];
    try {
      let res;
      if (method === 'POST') {
        res = await fetchWithTimeout(
          up,
          {
            method: 'POST',
            headers: { 'content-type': 'application/dns-message', accept: 'application/dns-message' },
            body: bodyOrParam,
          },
          timeoutMs,
          signal
        );
      } else {
        const target = new URL(up);
        target.searchParams.set('dns', bodyOrParam);
        res = await fetchWithTimeout(
          target.toString(),
          { method: 'GET', headers: { accept: 'application/dns-message' } },
          timeoutMs,
          signal
        );
      }
      lastRes = res;
      if (res.ok || (res.status !== 429 && res.status < 500)) return res;
    } catch {
      /* try next fallback resolver */
    }
  }
  return lastRes;
}

export async function handlePrivateDoH(request, upstreamDoH = 'https://1.1.1.1/dns-query', options = {}) {
  try {
    const reqSignal = request?.signal || null;
    const url = new URL(request.url);
    const quotaInfo = options && typeof options === 'object' ? (options.quotaInfo || null) : null;
    const dailyLimit = Math.max(50, Math.min(20000, Math.round(Number(options?.dailyLimit) || DOH_DEFAULT_DAILY_LIMIT)));
    const dnsttDomain = String(options?.dnsttDomain || '').trim().toLowerCase();
    const safeUpstream = /^https:\/\//i.test(String(upstreamDoH || ''))
      ? upstreamDoH
      : 'https://1.1.1.1/dns-query';
    const upstreamList = [safeUpstream, ...DOH_FALLBACK_UPSTREAMS.filter((u) => u !== safeUpstream)];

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

      const q = parseDnsQuestion(body);
      const dnstt = isDnsttQuery(q, dnsttDomain);

      if (!dnstt && options?.cachePost === true && q && q.qname) {
        const canonKey = `wire|${safeUpstream}|${q.qname}|${q.qtype}|${q.qclass}`;
        const hit = DOH_WIRE_CACHE.get(canonKey);
        if (hit && Date.now() < hit.exp) {
          dohStats.hits++;
          return new Response(patchDnsTxId(hit.bytes, q.txid), {
            status: 200,
            headers: buildDoHLimitedHeaders({
              'content-type': 'application/dns-message',
              'cache-control': `private, max-age=${Math.max(1, Math.floor((hit.exp - Date.now()) / 1000))}`,
              'access-control-allow-origin': '*',
              'x-nightlines-doh-cache': 'HIT',
            }, quotaInfo),
          });
        }
        dohStats.misses++;
        const res = await forwardWireWithFailover(upstreamList, 'POST', body, 6000, reqSignal);
        if (!res) return new Response('DoH upstream error', { status: 502 });
        if (res.ok) {
          const buf = new Uint8Array(await res.arrayBuffer());
          const ttl = extractMinDnsTtl(buf, 30, 300);
          if (buf.byteLength >= 12 && buf.byteLength <= 4096) {
            setBoundedMap(DOH_WIRE_CACHE, canonKey, { bytes: buf, exp: Date.now() + ttl * 1000 }, DOH_WIRE_MAX);
          }
          return new Response(buf, {
            status: 200,
            headers: buildDoHLimitedHeaders({
              'content-type': res.headers.get('content-type') || 'application/dns-message',
              'cache-control': `private, max-age=${ttl}`,
              'access-control-allow-origin': '*',
              'x-nightlines-doh-cache': 'MISS',
            }, quotaInfo),
          });
        }
        return new Response(res.body, {
          status: res.status,
          headers: buildDoHLimitedHeaders({
            'content-type': res.headers.get('content-type') || 'application/dns-message',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          }, quotaInfo),
        });
      }

      if (dnstt) dohStats.dnsttPassthrough++;
      const res = await forwardWireWithFailover(upstreamList, 'POST', body, 6000, reqSignal);
      if (!res) return new Response('DoH upstream error', { status: 502 });
      return new Response(res.body, {
        status: res.status,
        headers: buildDoHLimitedHeaders({
          'content-type': res.headers.get('content-type') || 'application/dns-message',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          ...(dnstt ? { 'x-nightlines-doh-mode': 'dnstt-passthrough' } : {}),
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

        const wireBytes = decodeBase64UrlToBytes(dnsParam);
        const q = wireBytes ? parseDnsQuestion(wireBytes) : null;
        const dnstt = isDnsttQuery(q, dnsttDomain);

        if (!dnstt) {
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
          const res = await forwardWireWithFailover(upstreamList, 'GET', dnsParam, 6000, reqSignal);
          if (!res) return new Response('DoH upstream error', { status: 502 });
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

        dohStats.dnsttPassthrough++;
        const res = await forwardWireWithFailover(upstreamList, 'GET', dnsParam, 6000, reqSignal);
        if (!res) return new Response('DoH upstream error', { status: 502 });
        return new Response(request.method === 'HEAD' ? null : res.body, {
          status: res.status,
          headers: buildDoHLimitedHeaders({
            'content-type': res.headers.get('content-type') || 'application/dns-message',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
            'x-nightlines-doh-mode': 'dnstt-passthrough',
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

      // 3) Browser preview / health guide
      const dohUrl = `${url.origin}${url.pathname}`;
      let ok = false;
      let rttMs = 0;
      let sampleIp = '';
      if (request.method === 'GET') {
        const t0 = Date.now();
        try {
          const probeBase = safeUpstream.includes('1.1.1.1')
            ? 'https://cloudflare-dns.com/dns-query'
            : safeUpstream;
          const probe = await fetchWithTimeout(
            `${probeBase}?name=cloudflare.com&type=A`,
            { method: 'GET', headers: { accept: 'application/dns-json' } },
            3500,
            reqSignal
          );
          rttMs = Date.now() - t0;
          if (probe.ok) {
            const data = await probe.json().catch(() => null);
            const aRec = (data?.Answer || []).find((r) => r && r.type === 1);
            ok = Number(data?.Status) === 0;
            sampleIp = aRec?.data || '';
          }
        } catch {
          rttMs = Date.now() - t0;
          ok = false;
        }
      }
      const html = renderDoHGuideHtml({
        dohUrl,
        upstream: safeUpstream,
        ok,
        rttMs,
        sampleIp,
        dailyLimit,
        dnsttDomain,
      });
      return new Response(request.method === 'HEAD' ? null : html, {
        status: 200,
        headers: buildDoHLimitedHeaders({
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-robots-tag': 'noindex, nofollow, noarchive',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        }, quotaInfo),
      });
    }

    return new Response('Method Not Allowed', {
      status: 405,
      headers: buildDoHLimitedHeaders({ allow: 'OPTIONS, GET, HEAD, POST', 'cache-control': 'no-store' }, quotaInfo),
    });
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
