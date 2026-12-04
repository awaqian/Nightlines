/**
 * NIGHTLINES v1.4.0 — Cloudflare Worker & Pages Entrypoint (Free-Tier 10ms CPU optimized).
 */

export { NightlinesCoordinator } from './coordinator.js';

import { assertChainRuntimeSupported, isSocksChainProxy, parseChainProxy } from './chain.js';
import { parseExternalVpsNodes } from './hybrid-nodes.js';
import { generateAmneziaWgProfile } from './amneziawg.js';
import { getQuotaGuardSnapshot, runScheduledMaintenance } from './quota-guard.js';
import { INSTALLED_CHANGES } from './changes.js';
import { hasCoordinator, centralLogin } from './coordinator.js';
import {
  hashPassword,
  isValidUUID,
  PBKDF2_DEFAULT_ITER,
  randomPassword,
  randomStrongToken,
  randomUUID,
  safeDecodeURIComponent,
  safeJsonParse,
  sha256Hex,
  signSession,
  timingSafeEqualStr,
  verifyPassword,
  verifySession,
} from './crypto.js';
import { serveNetworkLab } from '../generated/network-lab.js';
import { servePublicAsset, PANEL_ETAG } from '../generated/public-assets.js';
import { getInlineAssets, getPanelHtml } from '../generated/ui.js';
import { lookupCountries, refreshCountryLabels } from './geo.js';
import { makeResetBackup, resetWithReceipt } from './maintenance.js';
import {
  checkAndRecordDoHQuota,
  DOH_DEFAULT_DAILY_LIMIT,
  emitRouteAnalytics,
  getDoHCacheStats,
  getRecentRouteTelemetry,
  handlePrivateDoH,
  handleTunnelWS,
  handleTunnelXhttp,
  handleTunnelShadowsocks,
  handleRawWsTunnel,
  handleSocks5OverWS,
  handleTunnelGrpc,
  parseShadowsocksRoute,
  parseWstRoute,
  parseSocksWsRoute,
  parseGrpcRoute,
  DOH_DNSTT_BURST_PER_MIN,
  hasVpcBinding,
  normalizeChainMode,
  parseVpcHostOverride,
  parseXhttpRoute,
  probeOutboundEndpoint,
} from './protocols.js';
import {
  appendLog,
  checkLoginRateLimit,
  checkNativeLoginRateLimit,
  checkNativeRateLimit,
  clearLoginFailures,
  enrichUserView,
  findKV,
  GITHUB_REPO,
  GITHUB_REPO_URL,
  hasAnalyticsEngine,
  hasRateLimiter,
  initializePanelState,
  loadRuntimeState,
  normalizeUser,
  normalizeXhttpPath,
  PANEL_BRAND,
  PANEL_VERSION,
  recordLoginFailure,
  sanitizeSettings,
  saveRuntimeState,
  storageDiagnostics,
  validateAdminPath,
} from './storage.js';
import {
  buildClashYaml,
  buildNodeDescriptors,
  buildSingboxConfig,
  buildSubscriptionLinks,
  buildSubscriptionTitle,
  buildXrayConfigs,
  computeQuickUserNodeMeta,
  renderDecoyGazette,
  serveSubscription,
} from './sub.js';
import { privateSubscriptionResponse } from './subscription-cache.js';
import {
  buildTgProxyLinks,
  generateTgSecret,
  handleTgSessionApi,
  handleTgWebSocket,
  maybeHandleTgBridgePage,
} from './tgproxy.js';
import {
  downloadCurrentBundle,
  fetchUpdateText,
  readLastGood,
  repository,
  resolveReleasePublicKey,
  saveLastGood,
  verifyUpdate,
} from './update-guard.js';
import { registerWarp } from './warp-registration.js';

const warpRegistrationLimits = new Map();

const SESSION_COOKIE = 'nl_sess';
const SESSION_TTL_MS = 7 * 86_400_000;
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const CF_IP_RANGES_URL = 'https://api.cloudflare.com/client/v4/ips';
let cfIpRangesCache = null;
const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#141311"/><rect x="4" y="4" width="56" height="56" fill="none" stroke="#f2ede3" stroke-width="2"/><text x="32" y="45" text-anchor="middle" font-family="monospace" font-weight="700" font-size="36" fill="#f2ede3">N</text></svg>';

function extractColo(request) {
  const direct = request.cf && request.cf.colo ? String(request.cf.colo).trim() : '';
  if (direct && direct.toUpperCase() !== 'EDGE') return direct.toUpperCase();
  const ray = request.headers.get('cf-ray') || '';
  const dash = ray.lastIndexOf('-');
  if (dash > 0 && ray.length - dash <= 5) {
    const code = ray.slice(dash + 1).trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(code)) return code;
  }
  return 'CF-GLOBAL';
}

const ISP_FRIENDLY_MAP = [
  [/mobile communication company of iran|mci\b|hamrah/i, 'MCI (Hamrah-e Aval)', 'MCI (Hamrah-e Aval)'],
  [/irancell|mtn irancell/i, 'MTN Irancell', 'MTN Irancell'],
  [/iran telecommunication|tci\b|mokhaberat/i, 'TCI (Mokhaberat)', 'TCI (Mokhaberat)'],
  [/rightel|tamin telecom/i, 'Rightel', 'Rightel'],
  [/aria shatel|shatel/i, 'Shatel', 'Shatel'],
  [/asiatech/i, 'Asiatech', 'Asiatech'],
  [/mobinnet/i, 'Mobinnet', 'Mobinnet'],
  [/hiweb|danehe|pars ertebat|novin net/i, 'HiWEB', 'HiWEB'],
  [/pars online|parsonline/i, 'ParsOnline', 'ParsOnline'],
  [/zitel/i, 'Zitel', 'Zitel'],
  [/pishgaman/i, 'Pishgaman', 'Pishgaman'],
  [/afranet/i, 'Afranet', 'Afranet'],
  [/respina/i, 'Respina', 'Respina'],
  [/fanava/i, 'Fanava', 'Fanava'],
  [/aptel|samantel|lotustel/i, 'Operator Seluler Virtual (MVNO)', 'Iran MVNO'],
  [/telkom|indihome|telkomsel/i, 'Telkom / Telkomsel', 'Telkom / Telkomsel'],
  [/indosat|ooredoo|tri indonesia|hutchison/i, 'Indosat Ooredoo Hutchison', 'Indosat Ooredoo Hutchison'],
  [/xl axiata/i, 'XL Axiata', 'XL Axiata'],
  [/biznet/i, 'Biznet', 'Biznet'],
  [/myrepublic/i, 'MyRepublic', 'MyRepublic'],
  [/first media|link net/i, 'First Media / LinkNet', 'First Media / LinkNet'],
];

function classifyIsp(rawOrg = '', asn = '') {
  const org = String(rawOrg || '').trim();
  for (const [rx, fa, en] of ISP_FRIENDLY_MAP) {
    if (rx.test(org)) return { fa, en, isIranIsp: /mci|irancell|tci|rightel|shatel|asiatech|mobinnet|hiweb|parsonline|zitel|pishgaman|afranet|respina|fanava|mvno/i.test(en) };
  }
  if (org) {
    return { fa: org, en: org, isIranIsp: false };
  }
  if (asn) {
    return { fa: `AS${asn}`, en: `AS${asn}`, isIranIsp: false };
  }
  return { fa: 'Jaringan Lokal / Langsung', en: 'Local / Direct Network', isIranIsp: false };
}

const COUNTRY_MAP = {
  ID: ['Indonesia', 'Indonesia'],
  IR: ['Iran', 'Iran'],
  NL: ['Belanda', 'Netherlands'],
  DE: ['Jerman', 'Germany'],
  US: ['Amerika Serikat', 'United States'],
  GB: ['Inggris Raya', 'United Kingdom'],
  FR: ['Prancis', 'France'],
  TR: ['Turki', 'Turkey'],
  AE: ['Uni Emirat Arab', 'UAE'],
  FI: ['Finlandia', 'Finland'],
  SE: ['Swedia', 'Sweden'],
  CA: ['Kanada', 'Canada'],
  SG: ['Singapura', 'Singapore'],
  JP: ['Jepang', 'Japan'],
  KR: ['Korea Selatan', 'South Korea'],
  HK: ['Hong Kong', 'Hong Kong'],
  RU: ['Rusia', 'Russia'],
  CN: ['Tiongkok', 'China'],
};

function extractClientInfo(request, url) {
  const cf = request.cf || {};
  const rawIp =
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-real-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    '127.0.0.1';
  const hdrCountry = String(request.headers.get('cf-ipcountry') || '').trim().toUpperCase();
  const isLoopback = rawIp === '127.0.0.1' || rawIp === '::1';
  const country = hdrCountry || (isLoopback ? 'XX' : String(cf.country || 'XX').trim().toUpperCase());
  const cNames = COUNTRY_MAP[country] || [country === 'XX' ? 'Lokal' : country, country === 'XX' ? 'Local' : country];
  const city = isLoopback && !hdrCountry ? '' : String(cf.city || '').trim();
  const region = isLoopback && !hdrCountry ? '' : String(cf.region || '').trim();
  const asnNum = isLoopback && !hdrCountry ? 0 : (Number(cf.asn) || 0);
  const asOrg = isLoopback && !hdrCountry ? '' : String(cf.asOrganization || '').trim();
  const isp = classifyIsp(asOrg, asnNum ? String(asnNum) : '');
  return {
    host: url.host,
    origin: url.origin,
    colo: extractColo(request),
    clientIp: rawIp,
    country,
    countryNameFa: cNames[0],
    countryNameEn: cNames[1],
    city,
    region,
    asn: asnNum,
    ispRaw: asOrg,
    asOrganization: asOrg,
    ispFa: isp.fa,
    ispEn: isp.en,
    isIranIsp: isp.isIranIsp || country === 'IR',
    httpProtocol: cf.httpProtocol || 'HTTP/2',
    tlsVersion: cf.tlsVersion || 'TLSv1.3',
  };
}

let speedBuf64K = null;
function getSpeedBuffer(byteLen) {
  if (!speedBuf64K) {
    speedBuf64K = new Uint8Array(65536);
    crypto.getRandomValues(speedBuf64K);
  }
  const clamped = Math.max(1024, Math.min(262144, Number(byteLen) || 32768));
  if (clamped <= 65536) return speedBuf64K.subarray(0, clamped);
  const out = new Uint8Array(clamped);
  for (let off = 0; off < clamped; off += 65536) {
    const slice = speedBuf64K.subarray(0, Math.min(65536, clamped - off));
    out.set(slice, off);
  }
  return out;
}

function handleDiagnosticWebSocket(request, url) {
  if (request.headers.get('origin') !== url.origin) return new Response('Origin denied', { status: 403 });
  const pair = new WebSocketPair();
  const client = pair[0], server = pair[1];
  server.accept();
  let count = 0;
  const timer = setTimeout(() => { try { server.close(1000, 'Test complete'); } catch {} }, 20000);
  server.addEventListener('message', event => {
    if (++count > 12 || typeof event.data !== 'string' || event.data.length > 256) { server.close(1008, 'Limit'); return; }
    try {
      const data = JSON.parse(event.data);
      if (data.type !== 'nl-ping' || !/^[a-zA-Z0-9-]{1,80}$/.test(data.id || '')) { server.close(1008, 'Invalid test'); return; }
      server.send(JSON.stringify({ type: 'nl-pong', id: data.id }));
    } catch { server.close(1008, 'Invalid test'); }
  });
  server.addEventListener('close', () => { clearTimeout(timer); try { server.close(1000, 'Test complete'); } catch {} });
  server.addEventListener('error', () => { clearTimeout(timer); try { server.close(1011, 'Test error'); } catch {} });
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request, env = {}, ctx = {}) {
    try {
      const url = new URL(request.url);
      const rawPath = url.pathname || '/';
      const upgradeHeader = (request.headers.get('upgrade') || '').toLowerCase();

      // 0) Fast zero-KV immutable assets & favicon
      if (rawPath.startsWith('/assets/')) return servePublicAsset(request, url);
      if (upgradeHeader !== 'websocket' && rawPath === '/favicon.ico') {
        return new Response(FAVICON_SVG, {
          status: 200,
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'public, max-age=86400',
          },
        });
      }

      const runtime = await loadRuntimeState(env, hasCoordinator(env) || rawPath === '/sub' || rawPath.startsWith('/sub/'));

      const adminPathCheck = validateAdminPath(
        runtime.settings?.adminPath || '/panel',
        runtime.settings?.wsPath || '/',
        runtime.settings?.xhttpPath || '/xhttp'
      );
      const configuredAdminPath = adminPathCheck.ok ? adminPathCheck.path : '/panel';
      const hasSecretAdminPath = configuredAdminPath !== '/panel';
      const isExactAdminPath = rawPath === configuredAdminPath || rawPath === `${configuredAdminPath}/`;
      const isNestedAdminPath = rawPath.startsWith(`${configuredAdminPath}/`) && !isExactAdminPath;
      const viaAdminPath = isExactAdminPath || isNestedAdminPath;
      const path = isNestedAdminPath ? rawPath.slice(configuredAdminPath.length) : rawPath;
      const stealthActive = Boolean(runtime.initialized && runtime.settings?.stealthMode);

      let authedCache = null;
      const checkAdminAuthed = () => {
        if (authedCache === null) authedCache = isAuthenticated(request, runtime);
        return authedCache;
      };
      const hasStealthAccess = async () => !stealthActive || (hasSecretAdminPath && viaAdminPath) || (await checkAdminAuthed());

      // 1) WebSocket Upgrade: Official Telegram Web Proxy (`/api/v1/ws`) OR VLESS/VMess/Trojan Tunnel
      if (upgradeHeader === 'websocket') {
        if (path === '/api/network/ws') {
          if (!(await hasStealthAccess())) return await serveDecoyOrFallback(request, runtime);
          return handleDiagnosticWebSocket(request, url);
        }
        const wsProto = request.headers.get('sec-websocket-protocol') || '';
        if (rawPath === '/api/v1/ws' && wsProto.includes('tproxy-lane-v1.')) {
          return await handleTgWebSocket(request, url, runtime.settings);
        }
        if (runtime.settings?.enableShadowsocks && parseShadowsocksRoute(rawPath, runtime.settings?.ssPath || '/ss').matched) {
          return await handleTunnelShadowsocks(request, env, ctx, runtime);
        }
        if (runtime.settings?.enableWstunnel && parseWstRoute(rawPath, runtime.settings?.wstPath || '/wst').matched) {
          return await handleRawWsTunnel(request, env, ctx, runtime);
        }
        if (runtime.settings?.enableWstunnel && parseSocksWsRoute(rawPath, runtime.settings?.socksWsPath || '/socks-ws').matched) {
          return await handleSocks5OverWS(request, env, ctx, runtime);
        }
        return await handleTunnelWS(request, env, ctx, runtime);
      }

      // 1a) VLESS XHTTP (SplitHTTP) inbound: stream-one (POST <xhttpPath>) & packet-up (GET/POST/DELETE <xhttpPath>/<session>[/<seq>])
      const xhttpMatch = parseXhttpRoute(rawPath, runtime.settings?.xhttpPath || '/xhttp');
      if (
        xhttpMatch.matched &&
        ((xhttpMatch.mode === 'stream-one' && request.method.toUpperCase() === 'POST') ||
          (xhttpMatch.mode === 'packet-up' && ['GET', 'POST', 'DELETE'].includes(request.method.toUpperCase())))
      ) {
        return await handleTunnelXhttp(request, env, ctx, runtime);
      }

      // 1a-2) HTTP/2 gRPC inbound (VLESS / Trojan over application/grpc)
      if (
        runtime.settings?.enableGrpc &&
        request.method.toUpperCase() === 'POST' &&
        (request.headers.get('content-type') || '').toLowerCase().startsWith('application/grpc') &&
        parseGrpcRoute(rawPath, runtime.settings?.grpcServiceName || 'NightlinesTun')
      ) {
        return await handleTunnelGrpc(request, env, ctx, runtime);
      }

      // 1b) Official Telegram Web Proxy HTTP Bridge & Session Lease endpoints
      if (rawPath === '/api/v1/session') {
        if (stealthActive && runtime.settings.enableTgProxy === false) {
          return await serveDecoyOrFallback(request, runtime);
        }
        return await handleTgSessionApi(request, runtime.settings);
      }
      if (rawPath === '/' && url.search.startsWith('?bridge=')) {
        if (stealthActive && runtime.settings.enableTgProxy === false) {
          return await serveDecoyOrFallback(request, runtime);
        }
        const tgBridge = await maybeHandleTgBridgePage(request, url, runtime.settings);
        if (tgBridge) return tgBridge;
      }

      // 1c) Panel shell (default `/panel` or custom `adminPath`) & Network Lab
      if (isExactAdminPath || rawPath === '/panel' || rawPath === '/panel/') {
        if (!isExactAdminPath && runtime.initialized && hasSecretAdminPath && !(await checkAdminAuthed())) {
          return await serveDecoyOrFallback(request, runtime);
        }
        if (!(await hasStealthAccess())) return await serveDecoyOrFallback(request, runtime);
        return await servePanelShell(request, env);
      }
      if (path === '/tools/network-lab') {
        if (!(await hasStealthAccess())) return await serveDecoyOrFallback(request, runtime);
        return serveNetworkLab(request, url);
      }

      // 2) Health probe (`/health` & `/api/ping`)
      if (path === '/api/ping' || path === '/health' || path === '/api/health') {
        if (!(await hasStealthAccess())) return await serveDecoyOrFallback(request, runtime);
        return json(
          {
            ok: true,
            version: PANEL_VERSION,
            protocols: ['vless', 'vmess', 'trojan', 'xhttp', 'shadowsocks-ws', 'wst', 'socks5-ws', 'grpc', 'doh-dnstt'],
          dohCache: getDoHCacheStats(),
            kvBound: runtime.kvBound,
            kvName: runtime.kvName || 'MEMORY',
            memoryFallback: Boolean(runtime.memoryFallback),
            rateLimiterBound: hasRateLimiter(env),
            analyticsBound: hasAnalyticsEngine(env),
            initialized: runtime.initialized,
            ts: Date.now(),
            colo: extractColo(request),
            country: request.cf?.country || '',
          },
          200,
          { 'access-control-allow-origin': '*' }
        );
      }

      // 3) Admin Panel REST API
      if (path.startsWith('/api/')) {
        if (!(await hasStealthAccess())) return await serveDecoyOrFallback(request, runtime);
        const apiUrl = isNestedAdminPath ? new URL(path + url.search, url.origin) : url;
        return await handleApi(request, apiUrl, env, runtime);
      }

      // 4) Private DoH endpoint: /dns-query/:subToken (limited personal/client usage only)
      if (rawPath.startsWith('/dns-query/')) {
        const method = request.method.toUpperCase();
        if (!['OPTIONS', 'GET', 'HEAD', 'POST'].includes(method)) {
          return new Response('Method Not Allowed', {
            status: 405,
            headers: { allow: 'OPTIONS, GET, HEAD, POST', 'cache-control': 'no-store' },
          });
        }
        const token = safeDecodeURIComponent(rawPath.slice('/dns-query/'.length).split('/')[0], '').trim();
        const matched = findActiveDoHTokenUser(runtime, token);
        if (!matched) {
          const dohLimit = await checkNativeRateLimit(env, 'doh-miss', extractClientInfo(request, url).clientIp, 60);
          if (!dohLimit.allowed) {
            emitRouteAnalytics(env, {
              route: 'ratelimit',
              mode: dohLimit.source || 'rate_limiter',
              transport: 'doh',
              target: '/dns-query',
              ok: false,
              error: 'doh_rate_limited',
            });
            return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': String(dohLimit.retrySec) } });
          }
          if (stealthActive) return await serveDecoyOrFallback(request, runtime);
          return new Response('Forbidden DoH token', { status: 403 });
        }
        const dailyLimit = Number(runtime.settings?.dohDailyLimitPerToken) || DOH_DEFAULT_DAILY_LIMIT;
        if (method === 'OPTIONS') {
          return await handlePrivateDoH(request, runtime.settings.upstreamDoH, { dailyLimit });
        }
        const dnsttDomain = runtime.settings?.dnsttDomain || '';
        const burstPerMin = dnsttDomain ? DOH_DNSTT_BURST_PER_MIN : undefined;
        const quota = checkAndRecordDoHQuota(sha256Hex(matched.subToken).slice(0, 24), { dailyLimit, burstPerMin });
        if (!quota.allowed) {
          emitRouteAnalytics(env, {
            route: 'ratelimit',
            mode: quota.reason || 'daily_quota',
            transport: 'doh',
            target: '/dns-query',
            ok: false,
            error: `doh_${quota.reason || 'daily_quota'}`,
          });
          return new Response(
            'Private DoH usage limit reached. This endpoint is for limited personal/client usage only (not whole-home/router DNS).',
            {
              status: 429,
              headers: {
                'retry-after': String(quota.retrySec || 60),
                'cache-control': 'no-store',
                'x-nightlines-doh-scope': 'limited-client-only',
                'x-nightlines-doh-quota': `${quota.used}/${quota.limit}`,
                'x-nightlines-doh-limit-reason': String(quota.reason || 'daily_quota'),
              },
            }
          );
        }
        return await handlePrivateDoH(request, runtime.settings.upstreamDoH, {
          quotaInfo: quota,
          dailyLimit,
          dnsttDomain,
        });
      }

      // 4b) Hardened one-time / expiring Press Pass endpoint: /sub/pass/:token
      if (rawPath.startsWith('/sub/pass/')) {
        if (request.method.toUpperCase() !== 'GET') {
          return new Response('Method Not Allowed', {
            status: 405,
            headers: { allow: 'GET', 'cache-control': 'no-store' },
          });
        }
        const passToken = safeDecodeURIComponent(rawPath.slice('/sub/pass/'.length).split('/')[0], '').trim();
        const now = Date.now();
        let matchedIdx = -1;
        if (passToken.length >= 24 && /^[A-Za-z0-9_-]+$/.test(passToken) && Array.isArray(runtime.users)) {
          const passHash = sha256Hex(passToken);
          matchedIdx = runtime.users.findIndex(
            (u) =>
              u &&
              !u.revoked &&
              u.pressPass &&
              typeof u.pressPass.hash === 'string' &&
              timingSafeEqualStr(u.pressPass.hash, passHash)
          );
        }
        const matched = matchedIdx >= 0 ? runtime.users[matchedIdx] : null;
        const pp = matched?.pressPass || null;
        const passValid = Boolean(
          matched &&
          enrichUserView(matched, now).status === 'active' &&
          pp &&
          pp.expiresAt > now &&
          (pp.uses || 0) < (pp.maxUses || 1)
        );
        if (!passValid) {
          const passLimit = await checkNativeRateLimit(env, 'pass-miss', extractClientInfo(request, url).clientIp, 60);
          if (!passLimit.allowed) {
            emitRouteAnalytics(env, {
              route: 'ratelimit',
              mode: passLimit.source || 'rate_limiter',
              transport: 'http',
              target: '/sub/pass',
              ok: false,
              error: 'pass_rate_limited',
            });
            return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': String(passLimit.retrySec) } });
          }
          if (stealthActive) return await serveDecoyOrFallback(request, runtime);
          return json(
            { ok: false, error: 'Tautan Press Pass tidak valid, kedaluwarsa, atau sudah digunakan.' },
            404,
            {
              'cache-control': 'no-store, private',
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
              'x-robots-tag': 'noindex, nofollow, noarchive',
            }
          );
        }

        const nextUses = (pp.uses || 0) + 1;
        const maxUses = Math.max(1, Math.min(5, Number(pp.maxUses) || 1));
        const remainingUses = Math.max(0, maxUses - nextUses);
        const expiresAt = pp.expiresAt;
        const nextUsers = [...runtime.users];
        nextUsers[matchedIdx] = {
          ...matched,
          pressPass: { ...pp, uses: nextUses, useNonce: randomStrongToken(12) },
        };
        runtime.users = nextUsers;
        if (runtime.kvBound) {
          try {
            await saveRuntimeState(env, runtime);
          } catch (saveErr) {
            if (saveErr?.status === 409) {
              if (stealthActive) return await serveDecoyOrFallback(request, runtime);
              return json(
                { ok: false, error: 'Tautan Press Pass tidak valid, kedaluwarsa, atau sudah digunakan.' },
                404,
                {
                  'cache-control': 'no-store, private',
                  'x-content-type-options': 'nosniff',
                  'referrer-policy': 'no-referrer',
                  'x-robots-tag': 'noindex, nofollow, noarchive',
                }
              );
            }
            throw saveErr;
          }
        }
        const matchedView = enrichUserView(matched, now);
        const labeledSettings = await refreshCountryLabels(runtime.settings, fetch, {
          hosts: buildNodeDescriptors(matchedView, runtime.settings, url.host).map((n) => n.address),
        });
        const htmlUrl = new URL(request.url);
        htmlUrl.searchParams.set('format', 'html');
        const htmlReq = new Request(htmlUrl.toString(), { method: 'GET', headers: request.headers });
        return await serveSubscription(htmlReq, matched, labeledSettings, await getInlineAssets(), {
          pressPassMode: true,
          pressPassMeta: { expiresAt, remainingUses, maxUses },
        });
      }

      // 5) Subscription endpoints: /sub/:token  OR /sub?uuid=...
      if (rawPath === '/sub' || rawPath.startsWith('/sub/')) {
        const rawTok = rawPath.startsWith('/sub/')
          ? rawPath.slice('/sub/'.length).split('/')[0]
          : (url.searchParams.get('token') || url.searchParams.get('uuid') || '');
        const token = safeDecodeURIComponent(rawTok, '').trim();
        const matched = findSubscriptionUser(runtime, token);
        if (!matched) {
          const subLimit = await checkNativeRateLimit(env, 'sub-miss', extractClientInfo(request, url).clientIp, 60);
          if (!subLimit.allowed) {
            emitRouteAnalytics(env, {
              route: 'ratelimit',
              mode: subLimit.source || 'rate_limiter',
              transport: 'http',
              target: '/sub',
              ok: false,
              error: 'sub_rate_limited',
            });
            return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': String(subLimit.retrySec) } });
          }
          if (stealthActive) return await serveDecoyOrFallback(request, runtime);
          return json(
            { ok: false, error: 'Tautan langganan tidak valid atau telah kedaluwarsa.' },
            404,
            {
              'cache-control': 'no-store, private',
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
              'x-robots-tag': 'noindex, nofollow, noarchive',
            }
          );
        }
        if((url.searchParams.get('format')||'').startsWith('warp-'))return json({ok:false,error:'Format lama ini tidak lagi didukung; ambil konfigurasi terbaru dari WARP Workshop.'},410);
        let labeledSettings=enrichUserView(matched).status==='active'?await refreshCountryLabels(runtime.settings,fetch,{hosts:buildNodeDescriptors(enrichUserView(matched),runtime.settings,url.host).map(n=>n.address)}):runtime.settings;
        const subRes = await serveSubscription(request, matched, labeledSettings, await getInlineAssets());
        if ((subRes.headers.get('content-type') || '').includes('text/html')) {
          return subRes;
        }
        return await privateSubscriptionResponse(request, subRes, enrichUserView(matched).status === 'active', runtime.auth?.ver || 1);
      }

      // 6) Stealth Mode catch-all for any remaining non-tunnel path
      if (stealthActive && !(await hasStealthAccess())) {
        return await serveDecoyOrFallback(request, runtime);
      }

      // 7) Camouflage / Root mode handling on `/`
      if (rawPath === '/' && runtime.initialized) {
        if (runtime.settings.rootMode === 'gazette') {
          return new Response(renderDecoyGazette(await getInlineAssets()), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (runtime.settings.fallbackDomain && runtime.settings.rootMode === 'fallback') {
          return await proxyFallbackDomain(request, runtime.settings.fallbackDomain, await getInlineAssets());
        }
      }

      // 8) Fallback reverse-proxy for non-panel paths when fallbackDomain is configured
      if (
        runtime.initialized &&
        runtime.settings.rootMode === 'fallback' &&
        runtime.settings.fallbackDomain &&
        !rawPath.startsWith('/panel') &&
        !viaAdminPath
      ) {
        return await proxyFallbackDomain(request, runtime.settings.fallbackDomain, await getInlineAssets());
      }

      // 9) Default: serve Admin Panel UI
      return await servePanelShell(request, env);
    } catch (err) {
      console.error('NIGHTLINES request failed:', err);
      return json(
        {
          ok: false,
          error: 'Internal error',
          detail: 'Internal error',
        },
        err?.status || 500
      );
    }
  },

  async scheduled(_event, env = {}, ctx = {}) {
    const task = (async () => {
      const runtime = await loadRuntimeState(env, false);
      await runScheduledMaintenance({
        settings: runtime.settings || {},
        usage: cfUsageMemCache?.data || null,
        env,
        ctx,
      });
    })();
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};

/* --------------------------------------------------------- REST API Router */

async function handleApi(request, url, env, runtime) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const cfInfo = extractClientInfo(request, url);
  const clientIp = cfInfo.clientIp;

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': url.origin,
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'content-type',
      },
    });
  }

  // Global defense-in-depth CSRF guard for all non-GET/HEAD API requests
  if (method !== 'GET' && method !== 'HEAD') {
    const origin = request.headers.get('origin');
    const secFetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase();
    if (origin !== url.origin || (secFetchSite && secFetchSite !== 'same-origin')) {
      return json({ ok: false, error: 'Origin denied' }, 403);
    }
  }

  // ---- GET /api/client-info ----
  if (path === '/api/client-info' && method === 'GET') {
    return json({ ok: true, cf: cfInfo, ts: Date.now() }, 200, { 'access-control-allow-origin': '*' });
  }

  // ---- GET /api/speed-probe ----
  if (path === '/api/speed-probe' && method === 'GET') {
    const reqBytes = Number(url.searchParams.get('bytes')) || 32768;
    const payload = getSpeedBuffer(reqBytes);
    return new Response(payload, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store, no-transform',
        'content-length': String(payload.byteLength),
        'access-control-allow-origin': '*',
      },
    });
  }

  // ---- POST /api/speed-probe (bounded same-origin upload observation) ----
  if (path === '/api/speed-probe' && method === 'POST') {
    const maxBytes = 131072;
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > maxBytes) return json({ ok: false, error: 'Probe too large' }, 413);
    const reader = request.body?.getReader();
    if (!reader) return json({ ok: false, error: 'Empty upload probe' }, 400);
    let received = 0;
    try {
      while (received <= maxBytes) {
        const { value, done } = await reader.read();
        if (done) return json({ ok: true, receivedBytes: received });
        received += value?.byteLength || 0;
      }
      await reader.cancel();
      return json({ ok: false, error: 'Probe too large' }, 413);
    } catch {
      return json({ ok: false, error: 'Upload probe failed' }, 400);
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  // ---- GET /api/bootstrap ----
  if (path === '/api/bootstrap' && method === 'GET') {
    const authed = await isAuthenticated(request, runtime);

    if (!runtime.kvBound) {
      return json({
        ok: true,
        version: PANEL_VERSION,
        state: runtime.initialized ? 'stateless' : 'needs_kv',
        mode: 'stateless',
        kvBound: false,
        kvName: runtime.kvName || 'MEMORY',
        memoryFallback: true,
        storageStatus: runtime.storageStatus || 'memory-fallback',
        storage: runtime.storage || storageDiagnostics(env),
        hasEnvUuid: Boolean(runtime.envUuid),
        authenticated: false,
        host: url.host,
        edge: cfInfo.colo,
        cf: cfInfo,
        tgProxy:
          runtime.settings.enableTgProxy !== false
            ? buildTgProxyLinks(url.host, runtime.settings.tgProxySecret, runtime.settings.tgProxyDomain)
            : null,
        statelessUser: runtime.users[0]
          ? buildAdminUserSummary(runtime.users[0], runtime.settings, url.host)
          : null,
      });
    }

    if (!runtime.initialized) {
      return json({
        ok: true,
        version: PANEL_VERSION,
        state: 'needs_setup',
        mode: 'setup',
        kvBound: true,
        kvName: runtime.kvName,
        memoryFallback: false,
        storageStatus: runtime.storageStatus || 'kv-uninitialized',
        ...(runtime.kvError ? { kvError: runtime.kvError } : {}),
        storage: runtime.storage || storageDiagnostics(env),
        authenticated: false,
        host: url.host,
        edge: cfInfo.colo,
        cf: cfInfo,
      });
    }

    if (!authed) {
      return json({
        ok: true,
        version: PANEL_VERSION,
        state: 'locked',
        mode: 'login',
        kvBound: true,
        kvName: runtime.kvName,
        memoryFallback: false,
        storageStatus: 'kv',
        authenticated: false,
        host: url.host,
        edge: cfInfo.colo,
        cf: cfInfo,
      });
    }

    const fresh = await loadRuntimeState(env, true);
    return json(buildFullAdminPayload(fresh, url.host, cfInfo, env));
  }

  // ---- POST /api/setup ----
  if (path === '/api/setup' && method === 'POST') {
    if (String(env.SETUP_LOCKED || '') === 'true') {
      return json({ ok: false, error: 'Public setup is locked on this managed deployment; wait for KV propagation or use admin recovery.' }, 403);
    }
    const setupLimit = hasRateLimiter(env) ? await checkNativeRateLimit(env, 'setup', clientIp, 60) : null;
    if (setupLimit && !setupLimit.allowed) {
      emitRouteAnalytics(env, {
        route: 'ratelimit',
        mode: setupLimit.source || 'rate_limiter',
        transport: 'http',
        target: '/api/setup',
        ok: false,
        error: 'setup_rate_limited',
      });
      return json(
        { ok: false, error: `Terlalu banyak percobaan. Tunggu ${setupLimit.retrySec} detik.` },
        429,
        { 'retry-after': String(setupLimit.retrySec) }
      );
    }
    if (!runtime.kvBound) {
      return json(
        {
          ok: false,
          error: 'No persistent Cloudflare KV namespace is bound (active fallback: MEMORY). Bind a KV namespace named "KV" in Worker Settings -> Bindings.',
        },
        400
      );
    }
    if (runtime.initialized) {
      return json({ ok: false, error: 'Panel is already initialized. Please sign in.' }, 403);
    }

    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

    const password = String(body.password || '');
    if (password.trim().length < 6 || password.length > 128) {
      return json({ ok: false, error: 'Admin password must be 6–128 non-whitespace characters.' }, 400);
    }

    const rawPreferredUuid = String(body.preferredUuid || body.uuid || '').trim();
    if (rawPreferredUuid && !isValidUUID(rawPreferredUuid)) {
      return json({ ok: false, error: 'Invalid UUID format (expected standard 8-4-4-4-12 hex UUID).' }, 400);
    }

    let created;
    try {
      created = await initializePanelState(env, {
        password,
        firstUserName: String(body.firstUserName || 'Primary Admin').trim().slice(0, 48) || 'Primary Admin',
        preferredUuid: rawPreferredUuid,
      });
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err || 'KV write failed during setup');
      return json({ ok: false, error: `Setup storage failed: ${msg}`, detail: msg }, 500);
    }

    const token = await signSession(
      { sub: 'admin', ver: created.auth.ver, exp: Date.now() + SESSION_TTL_MS },
      created.auth.secret
    );

    return json(buildFullAdminPayload(created, url.host, cfInfo, env), 200, {
      'set-cookie': formatSessionCookie(token, url.protocol === 'https:'),
    });
  }

  // ---- POST /api/login ----
  if (path === '/api/login' && method === 'POST') {
    if (!runtime.initialized || !runtime.auth) {
      return json({ ok: false, error: 'Panel belum dikonfigurasi.' }, 400);
    }

    const nativeLimit = hasRateLimiter(env) ? await checkNativeLoginRateLimit(env, clientIp) : null;
    if (nativeLimit && !nativeLimit.allowed) {
      emitRouteAnalytics(env, {
        route: 'ratelimit',
        mode: nativeLimit.source || 'rate_limiter',
        transport: 'http',
        target: '/api/login',
        ok: false,
        error: 'login_rate_limited',
      });
      return json(
        { ok: false, error: `Terlalu banyak percobaan gagal. Tunggu ${nativeLimit.retrySec} detik.` },
        429,
        { 'retry-after': String(nativeLimit.retrySec) }
      );
    }

    const limit = hasCoordinator(env)?await centralLogin(env,clientIp,'check'):checkLoginRateLimit(clientIp);
    if (!limit.allowed) {
      return json(
        { ok: false, error: `Terlalu banyak percobaan gagal. Tunggu ${limit.retrySec} detik.` },
        429
      );
    }

    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

    const rawPw = String(body.password || '');
    const valid = await verifyPassword(rawPw, runtime.auth);
    if (!valid) {
      if(hasCoordinator(env))await centralLogin(env,clientIp,'fail');else recordLoginFailure(clientIp);
      return json({ ok: false, error: 'Kata sandi salah.' }, 401);
    }

    if(hasCoordinator(env))await centralLogin(env,clientIp,'clear');else clearLoginFailures(clientIp);
    let fresh = await loadRuntimeState(env, true);

    // Auto-migrate legacy high-iteration PBKDF2 records down to Free-Tier-safe 10,000 iterations
    if ((fresh.auth?.iter || 0) > PBKDF2_DEFAULT_ITER) {
      const upgraded = await hashPassword(rawPw, null, PBKDF2_DEFAULT_ITER);
      fresh.auth = { ...fresh.auth, ...upgraded };
      fresh = await saveRuntimeState(env, fresh);
    }

    const token = await signSession(
      { sub: 'admin', ver: fresh.auth.ver, exp: Date.now() + SESSION_TTL_MS },
      fresh.auth.secret
    );

    return json(buildFullAdminPayload(fresh, url.host, cfInfo, env), 200, {
      'set-cookie': formatSessionCookie(token, url.protocol === 'https:'),
    });
  }

  // ---- POST /api/logout ----
  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, {
      'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${url.protocol==='https:'?'; Secure':''}`,
    });
  }

  // =========================================================================
  // Authenticated admin endpoints below
  // =========================================================================
  if(path==='/api/admin/factory-reset'&&!(await isAuthenticated(request,runtime)))return json({ok:false,error:'Admin required'},403);
  if (!(await isAuthenticated(request, runtime))) {
    return json({ ok: false, error: 'Sesi admin telah kedaluwarsa atau belum masuk.' }, 401);
  }

  const state = await loadRuntimeState(env, true);
  if(!(await isAuthenticated(request,state)))return json({ok:false,error:'Sesi admin tidak valid.'},401);
  const expected=request.headers.get('if-match');if(expected&&['PUT','POST','DELETE'].includes(method)&&['/api/settings','/api/users','/api/restore','/api/password'].some(p=>path===p||path.startsWith(p+'/'))&&expected!==String(state.configRevision||0))return json({ok:false,error:'Data halaman sudah usang; muat ulang dan coba lagi.'},409);
  if(path.startsWith('/api/warp/'))return json({ok:false,error:'Endpoint lama ini tidak lagi didukung; gunakan WARP Workshop.'},410);

  if(path==='/api/tools/warp/register'&&method==='POST'){
    const previous=warpRegistrationLimits.get(clientIp)||0;if(Date.now()-previous<60000)return json({ok:false,error:'Tunggu satu menit sebelum mendaftar ulang / Wait one minute before retrying'},429,{'retry-after':'60'});
    const body=await readJsonBody(request);if(body.__parseError)return json({ok:false,error:body.__parseError},400);
    warpRegistrationLimits.set(clientIp,Date.now());if(warpRegistrationLimits.size>256)warpRegistrationLimits.delete(warpRegistrationLimits.keys().next().value);
    try{return json(await registerWarp(body),200,{'cache-control':'no-store'});}catch(e){return json({ok:false,error:String(e.message||'Registration failed').slice(0,600)},e.status||400,{'cache-control':'no-store'});}
  }

  if(path==='/api/tools/geoip'&&method==='POST'){
    const body=await readJsonBody(request);if(body.__parseError)return json({ok:false,error:body.__parseError},400);
    if(!Array.isArray(body.ips)||body.ips.length>16||body.ips.some(ip=>typeof ip!=='string'||ip.length>64))return json({ok:false,error:'Setiap permintaan GeoIP maksimal 16 IP; sisanya diantrekan otomatis.'},400);
    return json({ok:true,results:await lookupCountries(body.ips,fetch,{force:body.refresh===true})});
  }

  // ---- GET /api/cf/ip-ranges: official public Cloudflare CIDRs, no CF token ----
  if (path === '/api/cf/ip-ranges' && method === 'GET') {
    if (cfIpRangesCache && Date.now() - cfIpRangesCache.fetchedAt < 6 * 3600_000) {
      return json({ ok: true, ...cfIpRangesCache, cached: true });
    }
    // Only the local E2E harness sets this override; production uses Cloudflare's public API.
    const feedUrl = env?.NL_CF_IP_RANGES_TEST_URL || CF_IP_RANGES_URL;
    const upstream = await fetchJsonWithTimeout(feedUrl, {}, 6500, request.signal);
    const raw = upstream.data?.result;
    const ipv4 = Array.isArray(raw?.ipv4_cidrs) ? raw.ipv4_cidrs.filter((cidr) => {
      const parts = String(cidr).split('/');
      const bytes = parts[0].split('.').map(Number);
      return parts.length === 2 && bytes.length === 4 && bytes.every((x) => Number.isInteger(x) && x >= 0 && x < 256) &&
        /^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1]);
    }).slice(0, 48) : [];
    const ipv6 = Array.isArray(raw?.ipv6_cidrs) ? raw.ipv6_cidrs.filter((cidr) =>
      /^[0-9a-f:]+\/(?:\d{1,2}|1[01]\d|12[0-8])$/i.test(String(cidr)) && String(cidr).includes(':')
    ).slice(0, 32) : [];
    if (!upstream.ok || upstream.data?.success !== true || !ipv4.length || !ipv6.length) {
      if (cfIpRangesCache) return json({ ok: true, ...cfIpRangesCache, cached: true, stale: true });
      return json({ ok: false, error: 'Sumber resmi rentang IP Cloudflare tidak tersedia; tidak ada rentang tebakan yang dipakai.' }, 502);
    }
    cfIpRangesCache = { ipv4, ipv6, source: feedUrl, etag: String(raw.etag || ''), fetchedAt: Date.now() };
    return json({ ok: true, ...cfIpRangesCache, cached: false });
  }

  // ---- POST /api/killswitch ----
  if (path === '/api/killswitch' && method === 'POST') {
    const body = await readJsonBody(request);
    const nextKill =
      !body.__parseError && typeof body.killSwitch === 'boolean'
        ? body.killSwitch
        : !state.settings.killSwitch;
    state.settings = sanitizeSettings(
      { ...state.settings, killSwitch: nextKill },
      state.settings
    );
    appendLog(
      state,
      'killswitch',
      state.settings.killSwitch ? 'Kill Switch darurat diaktifkan' : 'Kill Switch darurat dinonaktifkan'
    );
    const saved = await saveRuntimeState(env, state);
    return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
  }

  // ---- PUT /api/settings ----
  if (path === '/api/settings' && (method === 'PUT' || method === 'POST')) {
    const patch = await readJsonBody(request);
    if (patch.__parseError) return json({ ok: false, error: patch.__parseError }, 400);

    if(Array.isArray(patch.cleanIPs)&&patch.cleanIPs.length>4096)return json({ok:false,error:'Daftar tersimpan maksimal 4096 entri; pemindaian berkelanjutan tidak dibatasi.'},400);
    const hasExplicitChainPatch = typeof patch.chainProxy === 'string' && !isBareProxyIP(patch.chainProxy);
    const resolvedDeployMode =
      patch.outboundDeployMode === 'standalone' || patch.outboundDeployMode === 'vps'
        ? patch.outboundDeployMode
        : hasExplicitChainPatch
          ? (patch.chainProxy.trim() ? 'vps' : 'standalone')
          : (state.settings.outboundDeployMode === 'vps' ||
             (state.settings.outboundDeployMode !== 'standalone' && Boolean(String(state.settings.chainProxy || '').trim()))
              ? 'vps'
              : 'standalone');
    if (patch.chainViaVpc === true && resolvedDeployMode !== 'vps') {
      return json({ ok: false, error: 'Mode Chain via VPC hanya dapat diaktifkan pada Mode +VPS (outboundDeployMode = "vps").' }, 400);
    }
    if(patch.outboundDeployMode==='standalone'){patch.chainProxy='';patch.chainViaVpc=false;}
    if (patch.externalVpsNodes !== undefined) {
      const extCheck = parseExternalVpsNodes(patch.externalVpsNodes);
      if (extCheck.errors.length > 0) {
        return json({ ok: false, error: `Node Hybrid VPS tidak valid: ${extCheck.errors[0]}` }, 400);
      }
      patch.externalVpsNodes = extCheck.nodes.map((n) => n.uri);
    }
    if (typeof patch.chainVpcHost === 'string' && patch.chainVpcHost.trim()) {
      if (/[\r\n\0\s]/.test(patch.chainVpcHost.trim()) || !parseVpcHostOverride(patch.chainVpcHost)) {
        return json({ ok: false, error: 'Host internal VPC tidak valid (contoh: nightlines-hub.internal atau nightlines-hub.internal:1080).' }, 400);
      }
    }
    if(typeof patch.chainProxy==='string'&&isBareProxyIP(patch.chainProxy)){patch.proxyIPs=[patch.chainProxy.trim().replace(/^\[|\]$/g,'')];patch.chainProxy='';}
    let parsedChain = null;
    if(patch.chainProxy!==undefined){try{parsedChain=parseChainProxy(patch.chainProxy);if(parsedChain){assertChainRuntimeSupported(parsedChain);if(parsedChain.canonicalUri)patch.chainProxy=parsedChain.canonicalUri;}}catch(e){return json({ok:false,error:e.message},400);}}
    else if(state.settings.chainProxy){try{parsedChain=parseChainProxy(state.settings.chainProxy);}catch{}}
    const nextChainViaVpc =
      typeof patch.chainViaVpc === 'boolean'
        ? patch.chainViaVpc
        : (resolvedDeployMode === 'standalone' ? false : Boolean(state.settings.chainViaVpc));
    if (nextChainViaVpc && parsedChain && parsedChain.protocol === 'https') {
      return json(
        { ok: false, error: 'Chain HTTPS (https://) tidak didukung saat mode VPC aktif — Workers VPC connect() hanya mendukung TCP plaintext (gunakan SOCKS4/SOCKS5).' },
        400
      );
    }
    const nextWsPath = typeof patch.wsPath === 'string'
      ? ((patch.wsPath.trim().split('?')[0] || '/').startsWith('/') ? (patch.wsPath.trim().split('?')[0] || '/') : '/' + (patch.wsPath.trim().split('?')[0] || '/')).slice(0, 64)
      : (state.settings.wsPath || '/');
    const nextXhttpPath = typeof patch.xhttpPath === 'string'
      ? normalizeXhttpPath(patch.xhttpPath)
      : normalizeXhttpPath(state.settings.xhttpPath || '/xhttp');
    if (patch.adminPath !== undefined) {
      const adminPathCheck = validateAdminPath(patch.adminPath, nextWsPath, nextXhttpPath);
      if (!adminPathCheck.ok) return json({ ok: false, error: adminPathCheck.error }, 400);
      patch.adminPath = adminPathCheck.path;
    } else if ((patch.wsPath !== undefined || patch.xhttpPath !== undefined) && state.settings.adminPath) {
      const existingAdminCheck = validateAdminPath(state.settings.adminPath, nextWsPath, nextXhttpPath);
      if (!existingAdminCheck.ok) return json({ ok: false, error: existingAdminCheck.error }, 400);
    }
    const nextSettings = sanitizeSettings(patch, state.settings);
    if (nextSettings.stealthMode && nextSettings.adminPath === '/panel') {
      return json(
        { ok: false, error: 'Stealth Mode memerlukan adminPath rahasia selain "/panel" agar admin tidak terkunci saat sesi berakhir.' },
        400
      );
    }
    state.settings = nextSettings;
    appendLog(state, 'settings', `Pengaturan inti dan perutean diperbarui (chainMode=${state.settings.chainMode})`);
    const saved = await saveRuntimeState(env, state);
    return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
  }

  // ---- POST /api/password ----
  if (path === '/api/password' && method === 'POST') {
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

    const currentOk = await verifyPassword(String(body.currentPassword || ''), state.auth);
    if (!currentOk) {
      return json({ ok: false, error: 'Kata sandi saat ini salah.' }, 400);
    }
    const nextPw = String(body.newPassword || '');
    if (nextPw.trim().length < 6 || nextPw.length > 128) {
      return json({ ok: false, error: 'New password must be 6–128 non-whitespace characters.' }, 400);
    }
    const pwRec = await hashPassword(nextPw, null, PBKDF2_DEFAULT_ITER);
    state.auth = {
      ...state.auth,
      ...pwRec,
      ver: (state.auth.ver || 1) + 1,
      updatedAt: Date.now(),
    };
    appendLog(state, 'security', 'Kata sandi admin diubah');
    const saved = await saveRuntimeState(env, state);
    const token = await signSession(
      { sub: 'admin', ver: saved.auth.ver, exp: Date.now() + SESSION_TTL_MS },
      saved.auth.secret
    );
    return json({ ok: true }, 200, {
      'set-cookie': formatSessionCookie(token, url.protocol === 'https:'),
    });
  }

  // ---- POST /api/users ----
  if (path === '/api/users' && method === 'POST') {
    if (state.users.length >= 200) {
      return json({ ok: false, error: 'Maksimal 200 pelanggan didukung dalam satu Worker.' }, 400);
    }
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

    const requestedUuid = String(body.uuid || '').trim().toLowerCase();
    const requestedTrojan = String(body.trojanPassword || '').trim();
    if (requestedUuid && !isValidUUID(requestedUuid)) {
      return json({ ok: false, error: 'Invalid UUID format (expected standard 8-4-4-4-12 hex UUID).' }, 400);
    }
    if (requestedTrojan && (requestedTrojan.length > 128 || /[\r\n\0]/.test(requestedTrojan))) {
      return json({ ok: false, error: 'Invalid Trojan password format (max 128 chars, no control characters).' }, 400);
    }
    if (requestedUuid && state.users.some((u) => String(u.uuid || '').toLowerCase() === requestedUuid)) {
      return json({ ok: false, error: 'This UUID is already assigned to another subscriber.' }, 400);
    }
    if (requestedTrojan && state.users.some((u) => String(u.trojanPassword || '') === requestedTrojan)) {
      return json({ ok: false, error: 'This Trojan password is already assigned to another subscriber.' }, 400);
    }

    let candidateUuid = requestedUuid || randomUUID();
    while (state.users.some((u) => String(u.uuid || '').toLowerCase() === candidateUuid.toLowerCase())) {
      candidateUuid = randomUUID();
    }
    let candidateTrojan = requestedTrojan || randomPassword(14);
    while (state.users.some((u) => String(u.trojanPassword || '') === candidateTrojan)) {
      candidateTrojan = randomPassword(14);
    }
    let candidateSubToken = randomStrongToken(24);
    while (state.users.some((u) => u.subToken === candidateSubToken)) {
      candidateSubToken = randomStrongToken(24);
    }

    const newUser = normalizeUser({
      id: '',
      name: body.name || `Pelanggan ${state.users.length + 1}`,
      note: body.note || '',
      uuid: candidateUuid,
      trojanPassword: candidateTrojan,
      subToken: candidateSubToken,
      trafficLimitGB: Number(body.trafficLimitGB || 0),
      usedUpBytes: 0,
      usedDownBytes: 0,
      connections: 0,
      firstConnectedAt: 0,
      lastSeenAt: 0,
      expiryDays: Number(body.expiryDays || 0),
      startOnFirstUse: Boolean(body.startOnFirstUse),
      enabled: body.enabled !== false,
    });

    state.users = [...state.users, newUser];
    appendLog(state, 'user:add', `Pelanggan baru dibuat: ${newUser.name}`);
    const saved = await saveRuntimeState(env, state);
    return json({ ...buildFullAdminPayload(saved, url.host, cfInfo, env), createdId: newUser.id });
  }

  // ---- GET /api/users/:id/nodes ----
  const userNodesMatch = path.match(/^\/api\/users\/([^/]+)\/nodes$/);
  if (userNodesMatch && method === 'GET') {
    const uid = safeDecodeURIComponent(userNodesMatch[1], '');
    const target = state.users.find((u) => u.id === uid);
    if (!target) return json({ ok: false, error: 'Pelanggan tidak ditemukan.' }, 404);
    const uView = enrichUserView(target);
    const nodeSettings=await refreshCountryLabels(state.settings,fetch,{hosts:buildNodeDescriptors(uView,state.settings,url.host).map(n=>n.address),force:true});
    return json({
      ok: true,
      user: buildAdminUserSummary(target, state.settings, url.host),
      subscriptionTitle:buildSubscriptionTitle(uView,nodeSettings,url.host),
      subscriptionLinks:buildSubscriptionLinks(url.origin,uView,nodeSettings,url.host),
      countryCheckedAt:nodeSettings.countryCheckedAt||null,
      nodes: buildNodeDescriptors(uView, nodeSettings, url.host),
      xrayPreview: buildXrayConfigs(uView, nodeSettings, url.host)[0] || null,
      singboxPreview: buildSingboxConfig(uView, nodeSettings, url.host),
      clashPreview: buildClashYaml(uView, nodeSettings, url.host),
    });
  }

  // ---- POST / DELETE /api/users/:id/press-pass ----
  const userPressPassMatch = path.match(/^\/api\/users\/([^/]+)\/press-pass$/);
  if (userPressPassMatch) {
    const uid = safeDecodeURIComponent(userPressPassMatch[1], '');
    const idx = state.users.findIndex((u) => u.id === uid);
    if (idx === -1) return json({ ok: false, error: 'Pelanggan tidak ditemukan.' }, 404);

    if (method === 'DELETE') {
      const nextUsers = [...state.users];
      nextUsers[idx] = { ...state.users[idx], pressPass: null };
      state.users = nextUsers;
      appendLog(state, 'user:press-pass-revoke', `Press Pass dicabut: ${nextUsers[idx].name}`);
      const saved = await saveRuntimeState(env, state);
      return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
    }

    if (method === 'POST') {
      const target = state.users[idx];
      if (enrichUserView(target).status !== 'active') {
        return json({ ok: false, error: 'Press Pass hanya dapat dibuat untuk pelanggan aktif.' }, 400);
      }
      const body = await readJsonBody(request);
      if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);
      const ttlMinutes = Math.max(1, Math.min(1440, Math.round(Number(body.ttlMinutes) || 15)));
      const maxUses = Math.max(1, Math.min(5, Math.round(Number(body.maxUses) || 1)));
      const now = Date.now();
      const rawToken = randomStrongToken(24);
      const expiresAt = now + ttlMinutes * 60_000;
      const nextUsers = [...state.users];
      nextUsers[idx] = {
        ...target,
        pressPass: {
          hash: sha256Hex(rawToken),
          issuedAt: now,
          expiresAt,
          maxUses,
          uses: 0,
        },
      };
      state.users = nextUsers;
      appendLog(state, 'user:press-pass', `Press Pass sementara dibuat (${ttlMinutes}m, max ${maxUses}x): ${target.name}`);
      const saved = await saveRuntimeState(env, state);
      return json({
        ...buildFullAdminPayload(saved, url.host, cfInfo, env),
        pressPass: {
          url: `https://${url.host}/sub/pass/${encodeURIComponent(rawToken)}`,
          expiresAt,
          maxUses,
          ttlMinutes,
        },
      });
    }
  }

  // ---- PUT / DELETE / POST actions on /api/users/:id ----
  const userMatch = path.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch) {
    const uid = safeDecodeURIComponent(userMatch[1], '');
    const idx = state.users.findIndex((u) => u.id === uid);
    if (idx === -1) return json({ ok: false, error: 'Pelanggan tidak ditemukan.' }, 404);

    if (method === 'DELETE') {
      if (state.users.length <= 1) {
        return json({ ok: false, error: 'Minimal satu akun pelanggan harus tetap ada di panel.' }, 400);
      }
      const nextUsers = [...state.users];
      const removed = nextUsers.splice(idx, 1)[0];

      state.users = nextUsers;
      appendLog(state, 'user:del', `Pelanggan dihapus: ${removed.name}`);
      const saved = await saveRuntimeState(env, state);
      return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
    }

    if (method === 'PUT' || method === 'POST') {
      const body = await readJsonBody(request);
      if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

      const cur = { ...state.users[idx] };
      const nextUsers = [...state.users];
      const doReset = body.action === 'reset_traffic' || Boolean(body.resetTraffic);
      const doRotate = body.action === 'rotate_keys' || Boolean(body.rotateKeys);
      const doRevoke = body.action === 'revoke' || body.revoked === true;
      const doUnrevoke = body.action === 'unrevoke' || (body.revoked === false && cur.revoked);

      if (doReset) {
        cur.usedUpBytes = 0;
        cur.usedDownBytes = 0;
        cur.connections = 0;
        nextUsers[idx] = normalizeUser(cur, true);
        state.users = nextUsers;
        appendLog(state, 'user:reset', `Reset pemakaian trafik: ${cur.name}`);
      } else if (doRotate) {
        cur.uuid = randomUUID();
        cur.trojanPassword = randomPassword(14);
        let nextTok = randomStrongToken(24);
        while (state.users.some((u, i) => i !== idx && u.subToken === nextTok)) {
          nextTok = randomStrongToken(24);
        }
        cur.subToken = nextTok;
        cur.pressPass = null;
        nextUsers[idx] = normalizeUser(cur);
        state.users = nextUsers;
        appendLog(state, 'user:rotate', `Rotasi kunci keamanan: ${cur.name}`);
      } else if (doRevoke) {
        cur.revoked = true;
        cur.revokedAt = Date.now();
        cur.enabled = false;
        cur.pressPass = null;
        let nextTok = randomStrongToken(24);
        while (state.users.some((u, i) => i !== idx && u.subToken === nextTok)) {
          nextTok = randomStrongToken(24);
        }
        cur.subToken = nextTok;
        nextUsers[idx] = normalizeUser(cur, true);
        state.users = nextUsers;
        appendLog(state, 'user:revoke', `Langganan dicabut & token diputar: ${cur.name}`);
      } else if (doUnrevoke) {
        cur.revoked = false;
        cur.revokedAt = 0;
        cur.enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
        nextUsers[idx] = normalizeUser(cur, true);
        state.users = nextUsers;
        appendLog(state, 'user:unrevoke', `Langganan dipulihkan: ${cur.name}`);
      } else {
        const nextUuid = String(body.uuid || cur.uuid || '').trim().toLowerCase();
        const nextTrojan = String(body.trojanPassword || cur.trojanPassword || '').trim();
        if (body.uuid !== undefined && String(body.uuid).trim() && !isValidUUID(nextUuid)) {
          return json({ ok: false, error: 'Invalid UUID format (expected standard 8-4-4-4-12 hex UUID).' }, 400);
        }
        if (body.trojanPassword !== undefined && String(body.trojanPassword).trim() && (nextTrojan.length > 128 || /[\r\n\0]/.test(nextTrojan))) {
          return json({ ok: false, error: 'Invalid Trojan password format (max 128 chars, no control characters).' }, 400);
        }
        if (nextUuid && state.users.some((u, i) => i !== idx && String(u.uuid || '').toLowerCase() === nextUuid)) {
          return json({ ok: false, error: 'This UUID belongs to another subscriber.' }, 400);
        }
        if (nextTrojan && state.users.some((u, i) => i !== idx && String(u.trojanPassword || '') === nextTrojan)) {
          return json({ ok: false, error: 'This Trojan password belongs to another subscriber.' }, 400);
        }

        const expiryDays = body.expiryDays !== undefined ? Math.max(0, Number(body.expiryDays) || 0) : cur.expiryDays;
        const startOnFirstUse = body.startOnFirstUse !== undefined ? Boolean(body.startOnFirstUse) : cur.startOnFirstUse;
        let expiresAt = cur.expiresAt;

        if (body.expiryDays !== undefined || body.startOnFirstUse !== undefined) {
          if (expiryDays === 0) expiresAt = 0;
          else if (startOnFirstUse) expiresAt = 0;
          else expiresAt = Date.now() + expiryDays * 86_400_000;
        }

        const pwUnchanged = !body.trojanPassword || body.trojanPassword === cur.trojanPassword;
        nextUsers[idx] = normalizeUser(
          {
            ...cur,
            name: body.name !== undefined ? body.name : cur.name,
            note: body.note !== undefined ? body.note : cur.note,
            enabled: body.enabled !== undefined ? Boolean(body.enabled) : cur.enabled,
            uuid: body.uuid || cur.uuid,
            trojanPassword: body.trojanPassword || cur.trojanPassword,
            trafficLimitGB: body.trafficLimitGB !== undefined ? Number(body.trafficLimitGB) : cur.trafficLimitGB,
            expiryDays,
            startOnFirstUse,
            expiresAt,
            clearExpiry: expiryDays === 0,
          },
          pwUnchanged
        );
        state.users = nextUsers;
        appendLog(state, 'user:edit', `Edit pelanggan: ${state.users[idx].name}`);
      }

      const saved = await saveRuntimeState(env, state);
      return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
    }
  }

  // ---- POST /api/tgproxy/rotate ----
  if (path === '/api/tgproxy/rotate' && method === 'POST') {
    state.settings = sanitizeSettings(
      { ...state.settings, tgProxySecret: generateTgSecret() },
      state.settings
    );
    appendLog(state, 'tgproxy', 'Kunci rahasia Proksi Telegram diperbarui');
    const saved = await saveRuntimeState(env, state);
    return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
  }

  // ---- POST /api/tools/parse-chain ----
  if (path === '/api/tools/parse-chain' && method === 'POST') {
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);
    try {
      const parsed = parseChainProxy(body.config || body.target || '');
      if (!parsed) return json({ ok: false, error: 'Konfigurasi outbound kosong' }, 400);
      return json({
        ok: true,
        compatible: !parsed.runtimeError,
        runtimeError: parsed.runtimeError || null,
        parsed: {
          protocol: parsed.protocol,
          sourceFormat: parsed.sourceFormat,
          name: parsed.name || '',
          host: parsed.host,
          port: parsed.port,
          net: parsed.net || 'tcp',
          xhttpMode: parsed.xhttpMode || '',
          tls: Boolean(parsed.tls || parsed.secure),
          sni: parsed.sni || '',
          wsHost: parsed.wsHost || '',
          wsPath: parsed.wsPath || '',
          earlyData: parsed.earlyData || 0,
          udp: Boolean(parsed.udp),
          fp: parsed.fp || '',
          alpn: parsed.alpn || '',
          ipVersion: parsed.ipVersion || '',
          ignoredRuntime: parsed.ignoredRuntime || [],
          canonicalUri: parsed.canonicalUri || '',
        },
      });
    } catch (e) {
      return json({ ok: false, error: e.message }, 400);
    }
  }

  // ---- GET /api/routes (Recent x-nightlines-route telemetry) ----
  if (path === '/api/routes' && method === 'GET') {
    const telemetry = getRecentRouteTelemetry();
    const latestRoute = telemetry.recent[0]?.route || 'none';
    return json(
      {
        ok: true,
        chainConfigured: Boolean(state.settings.chainProxy),
        chainPrimary: Boolean(state.settings.chainProxy),
        antiLeak: Boolean(state.settings.chainProxy),
        chainViaVpc: Boolean(state.settings.chainViaVpc),
        chainVpcHost: String(state.settings.chainVpcHost || ''),
        vpcBound: hasVpcBinding(env),
        chainMode: state.settings.chainProxy ? 'primary' : 'direct',
        order: state.settings.chainProxy
          ? ['chain']
          : ['direct', 'proxyip', 'nat64'],
        gamingPreset: Boolean(state.settings.gamingPreset),
        gamingMlbbBypass: Boolean(state.settings.gamingPreset && state.settings.gamingBypassMlbb !== false),
        udpBypassDirect: Boolean(state.settings.udpBypassDirect),
        dohDailyLimitPerToken: Number(state.settings.dohDailyLimitPerToken) || DOH_DEFAULT_DAILY_LIMIT,
        allowLegacyPressPass: Boolean(state.settings.allowLegacyPressPass),
        socksGamingReady: Boolean(state.settings.gamingPreset && isSocksChainProxy(state.settings.chainProxy)),
        externalVpsNodeCount: Array.isArray(state.settings.externalVpsNodes) ? state.settings.externalVpsNodes.length : 0,
        quotaGuard: getQuotaGuardSnapshot(),
        observability: buildObservabilitySummary(env),
        telemetry,
      },
      200,
      { 'x-nightlines-route': latestRoute }
    );
  }

  // ---- POST /api/tools/amneziawg ----
  if (path === '/api/tools/amneziawg' && method === 'POST') {
    const body = await readJson(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);
    return json(generateAmneziaWgProfile(body), 200, { 'cache-control': 'no-store' });
  }

  // ---- POST /api/tools/probe-proxy & /api/test-proxyip ----
  if ((path === '/api/tools/probe-proxy' || path === '/api/test-proxyip') && method === 'POST') {
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);
    let target=body.target||'';
    const probeViaVpc = typeof body.chainViaVpc === 'boolean' ? body.chainViaVpc : Boolean(state.settings.chainViaVpc);
    const probeVpcHost = typeof body.chainVpcHost === 'string'
      ? body.chainVpcHost.trim().slice(0, 255)
      : String(state.settings.chainVpcHost || '');
    if(body.kind==='chain'&&!isBareProxyIP(target)){
      try{
        const parsedChain=parseChainProxy(target);
        if(parsedChain){
          assertChainRuntimeSupported(parsedChain);
          if(probeViaVpc && parsedChain.protocol==='https'){
            return json({ok:false,error:'Chain HTTPS (https://) tidak didukung saat mode VPC aktif — Workers VPC connect() hanya mendukung TCP plaintext (gunakan SOCKS4/SOCKS5).'},400,{'x-nightlines-route':'none'});
          }
          if(parsedChain.canonicalUri)target=parsedChain.canonicalUri;
        }
      }catch(e){return json({ok:false,error:e.message},400,{'x-nightlines-route':'none'});}
    }
    const result = await probeOutboundEndpoint(target, request.signal, {
      env,
      settings: probeViaVpc
        ? { ...state.settings, chainViaVpc: true, chainVpcHost: probeVpcHost }
        : { ...state.settings, chainViaVpc: false },
    });
    const routeTag = result.ok ? (result.route || (body.kind === 'chain' ? 'chain' : 'proxyip')) : 'none';
    return json(result, 200, { 'x-nightlines-route': routeTag });
  }

  if(path==='/api/admin/factory-reset'&&method==='POST'){
    const body=await readJsonBody(request);if(body.__parseError)return json({ok:false,error:body.__parseError},400);
    const backup=await resetWithReceipt(state,body);const saved=await saveRuntimeState(env,state);
    return json({...buildFullAdminPayload(saved,url.host,cfInfo,env),backup});
  }
  // ---- GET /api/backup ----
  if (path === '/api/backup' && method === 'GET') {
    if(url.searchParams.get('purpose')==='reset'){const b=await makeResetBackup(state);return new Response(b.text,{headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-disposition':'attachment; filename="'+b.filename+'"','x-nightlines-backup-sha256':b.hash,'x-nightlines-backup-receipt':b.receipt,'x-nightlines-backup-filename':b.filename}});}
    return new Response(
      JSON.stringify(
        {
          ok: true,
          version: 2,
          nightlinesBackupVersion: 2,
          exportedAt: new Date().toISOString(),
          settings: state.settings,
          users: state.users,
        },
        null,
        2
      ),
      {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control':'no-store',
          'content-disposition': `attachment; filename="nightlines-backup-${new Date().toISOString().slice(0, 10)}.json"`,
        },
      }
    );
  }

  // ---- POST /api/restore ----
  if (path === '/api/restore' && method === 'POST') {
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);
    if (!body || (!body.settings && !Array.isArray(body.users))) {
      return json({ ok: false, error: 'File cadangan tidak valid.' }, 400);
    }
    if (body.settings && typeof body.settings === 'object') {
      const restoredSettings = sanitizeSettings(body.settings, state.settings);
      if (restoredSettings.stealthMode && restoredSettings.adminPath === '/panel') {
        return json(
          { ok: false, error: 'Cadangan mengaktifkan Stealth Mode dengan adminPath "/panel" yang tidak valid.' },
          400
        );
      }
      state.settings = restoredSettings;
    }
    if (Array.isArray(body.users) && body.users.length > 0) {
      state.users = body.users.slice(0, 200).map((u) => normalizeUser(u));
    }
    appendLog(state, 'restore', 'Cadangan berhasil dipulihkan');
    const saved = await saveRuntimeState(env, state);
    return json(buildFullAdminPayload(saved, url.host, cfInfo, env));
  }

  // ---- POST /api/cf/config (Verify / Save / Clear Cloudflare API Token) ----
  if (path === '/api/cf/config' && method === 'POST') {
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

    if (body.action === 'clear') {
      state.cfApi = {
        token: '',
        accountId: '',
        accountName: '',
        scriptName: '',
        dailyLimit: 100000,
        canEditWorkers: false,
        updatedAt: Date.now(),
      };
      cfUsageMemCache = null;
      appendLog(state, 'cf:clear', 'Token API Cloudflare dihapus dari panel');
      const saved = await saveRuntimeState(env, state);
      return json({
        ok: true,
        cleared: true,
        cfIntegration: sanitizeCfPublicInfo(saved.cfApi, url.host),
      });
    }

    const rawInputToken = String(body.token || '').trim();
    const effectiveToken =
      rawInputToken && rawInputToken !== '__SAVED__'
        ? rawInputToken
        : String(state.cfApi?.token || '').trim();

    if (!effectiveToken || effectiveToken.length < 20) {
      return json(
        {
          ok: false,
          error: 'Silakan masukkan Cloudflare API Token yang valid.',
        },
        400
      );
    }

    const preferredAccountId = String(body.accountId || state.cfApi?.accountId || '').trim();
    const preferredScript =
      String(body.scriptName || state.cfApi?.scriptName || '').trim() || inferWorkerNameFromHost(url.host);
    const dailyLimit = Math.max(1000, Math.min(100_000_000, Number(body.dailyLimit) || state.cfApi?.dailyLimit || 100000));

    const check = await verifyAndProbeCloudflareToken({
      token: effectiveToken,
      accountId: preferredAccountId,
      scriptName: preferredScript,
      dailyLimit,
      env,
      signal: request.signal,
    });

    if (!check.ok) {
      return json(check, 400);
    }

    const shouldSave = body.action !== 'verify';
    let cfPublic = sanitizeCfPublicInfo(
      {
        token: effectiveToken,
        accountId: check.accountId,
        accountName: check.accountName,
        scriptName: check.scriptName,
        dailyLimit,
        canEditWorkers: check.canEditWorkers,
        updatedAt: Date.now(),
      },
      url.host
    );

    if (shouldSave) {
      state.cfApi = {
        token: effectiveToken,
        accountId: check.accountId,
        accountName: check.accountName,
        scriptName: check.scriptName,
        dailyLimit,
        canEditWorkers: check.canEditWorkers,
        updatedAt: Date.now(),
      };
      cfUsageMemCache = check.usage ? { at: Date.now(), accountId: check.accountId, data: check.usage } : null;
      appendLog(state, 'cf:token', `Token Cloudflare terhubung (${check.accountName || check.accountId})`);
      const saved = await saveRuntimeState(env, state);
      cfPublic = sanitizeCfPublicInfo(saved.cfApi, url.host);
    }

    return json({
      ok: true,
      saved: shouldSave,
      verified: true,
      tokenStatus: check.tokenStatus,
      accountId: check.accountId,
      accountName: check.accountName,
      scriptName: check.scriptName,
      availableScripts: check.availableScripts || [],
      canReadAnalytics: check.canReadAnalytics,
      canEditWorkers: check.canEditWorkers,
      cfIntegration: cfPublic,
      usage: check.usage || null,
    });
  }

  // ---- GET /api/cf/usage (Daily Request Limit Telemetry) ----
  if (path === '/api/cf/usage' && method === 'GET') {
    const cfApi = state.cfApi || {};
    if (!cfApi.token || !cfApi.accountId) {
      return json({
        ok: false,
        needsToken: true,
        cfIntegration: sanitizeCfPublicInfo(cfApi, url.host),
      });
    }
    const forceFresh = url.searchParams.get('fresh') === '1';
    if (
      !forceFresh &&
      cfUsageMemCache &&
      cfUsageMemCache.accountId === cfApi.accountId &&
      Date.now() - cfUsageMemCache.at < 300_000
    ) {
      return json({
        ok: true,
        cached: true,
        cfIntegration: sanitizeCfPublicInfo(cfApi, url.host),
        usage: {
          ...cfUsageMemCache.data,
          dailyLimit: cfApi.dailyLimit || 100000,
          pct: Math.min(
            100,
            Math.round(((cfUsageMemCache.data.usedToday || 0) / Math.max(1, cfApi.dailyLimit || 100000)) * 1000) / 10
          ),
        },
      });
    }

    const usageRes = await queryCloudflareDailyRequests({
      token: cfApi.token,
      accountId: cfApi.accountId,
      scriptName: cfApi.scriptName || inferWorkerNameFromHost(url.host),
      dailyLimit: cfApi.dailyLimit || 100000,
      env,
      signal: request.signal,
    });
    if (!usageRes.ok) {
      return json(
        {
          ok: false,
          error: usageRes.error,
          cfIntegration: sanitizeCfPublicInfo(cfApi, url.host),
        },
        400
      );
    }
    cfUsageMemCache = { at: Date.now(), accountId: cfApi.accountId, data: usageRes.usage };
    return json({
      ok: true,
      cached: false,
      cfIntegration: sanitizeCfPublicInfo(cfApi, url.host),
      usage: usageRes.usage,
    });
  }

  // ---- GET /api/update/check (Hardcoded GitHub: awaqian/Nightlines) ----
  if (path === '/api/update/check' && method === 'GET') {
    const info = await checkOfficialGitHubUpdate(state.cfApi, url.host, env, request.signal);
    return json(info, info.ok ? 200 : 502);
  }

  // ---- POST /api/update/apply (In-Panel Self-Update from awaqian/Nightlines) ----
  if (path === '/api/update/apply' && method === 'POST') {
    const body = await readJsonBody(request);
    if (body.__parseError) return json({ ok: false, error: body.__parseError }, 400);

    const token =
      body.token && String(body.token).trim() && String(body.token).trim() !== '__SAVED__'
        ? String(body.token).trim()
        : String(state.cfApi?.token || '').trim();
    const accountId = String(body.accountId || state.cfApi?.accountId || '').trim();
    const scriptName =
      String(body.scriptName || state.cfApi?.scriptName || '').trim() || inferWorkerNameFromHost(url.host);

    if (!token) {
      return json(
        {
          ok: false,
          needsToken: true,
          error:
            'Untuk pembaruan otomatis dari dalam panel, simpan terlebih dahulu Cloudflare API Token (dengan izin Workers Scripts: Edit).',
        },
        400
      );
    }

    const result = await applyOfficialGitHubSelfUpdate({
      token,
      accountId,
      scriptName,
      env,approvedHash:body.approvedHash,force:body.force===true,rollback:body.action==='rollback',
    });
    if (!result.ok) {
      return json(result, 400);
    }

    if(result.needsConfirmation)return json(result);
    state.cfApi = {
      ...(state.cfApi || {}),
      token,
      accountId: result.accountId,
      accountName: result.accountName || state.cfApi?.accountName || '',
      scriptName: result.scriptName,
      dailyLimit: state.cfApi?.dailyLimit || 100000,
      canEditWorkers: true,
      updatedAt: Date.now(),
    };
    appendLog(
      state,
      'system:update',
      `Pembaruan inti dari repositori resmi ke versi ${result.targetVersion} pada Worker ${result.scriptName} selesai`
    );
    await saveRuntimeState(env, state);
    return json(result);
  }

  return json({ ok: false, error: 'Rute API tidak ditemukan.' }, 404);
}

/* --------------------------------------------------------------- Utilities */

function buildAdminUserSummary(user, settings, host) {
  const v = enrichUserView(user);
  const subBase = `https://${host}/sub/${encodeURIComponent(v.subToken)}`;
  const quickMeta = computeQuickUserNodeMeta(v, settings, host);
  const now = Date.now();
  const pp = v.pressPass && typeof v.pressPass === 'object' ? v.pressPass : null;
  const ppActive = Boolean(
    !v.revoked &&
    v.status === 'active' &&
    pp &&
    pp.expiresAt > now &&
    (pp.uses || 0) < (pp.maxUses || 1)
  );
  const pressPassSummary = ppActive
    ? {
        active: true,
        issuedAt: pp.issuedAt,
        expiresAt: pp.expiresAt,
        maxUses: pp.maxUses,
        uses: pp.uses || 0,
        remainingUses: Math.max(0, (pp.maxUses || 1) - (pp.uses || 0)),
      }
    : { active: false };
  return {
    id: v.id,
    name: v.name,
    note: v.note,
    enabled: v.enabled,
    revoked: v.revoked,
    revokedAt: v.revokedAt,
    status: v.status,
    uuid: v.uuid,
    trojanPassword: v.trojanPassword,
    trojanHash: v.trojanHash,
    subToken: v.subToken,
    pressPass: pressPassSummary,
    trafficLimitGB: v.trafficLimitGB,
    usedUpBytes: v.usedUpBytes,
    usedDownBytes: v.usedDownBytes,
    usedBytes: v.usedBytes,
    limitBytes: v.limitBytes,
    connections: v.connections,
    expiryDays: v.expiryDays,
    expiresAt: v.expiresAt,
    effectiveExpiresAt: v.effectiveExpiresAt,
    remainingDays: v.remainingDays,
    startOnFirstUse: v.startOnFirstUse,
    firstConnectedAt: v.firstConnectedAt,
    lastSeenAt: v.lastSeenAt,
    nodeCount: quickMeta.nodeCount,
    urls: {
      pressPass: subBase,
      pressPassMode: settings?.allowLegacyPressPass ? 'legacy' : 'hardened',
      normalSub: `${subBase}?format=b64`,
      rawSub: `${subBase}?format=raw`,
      xrayFragmentSub: `${subBase}?format=xray`,
      singboxSub: `${subBase}?format=singbox`,
      clashSub: `${subBase}?format=clash`,
      privateDoH: `https://${host}/dns-query/${encodeURIComponent(v.subToken)}`,
      primaryVless: quickMeta.primaryVless,
      primaryVmess: quickMeta.primaryVmess,
      primaryTrojan: quickMeta.primaryTrojan,
    },
  };
}

function buildObservabilitySummary(env = {}) {
  return {
    analyticsBound: hasAnalyticsEngine(env),
    analyticsDataset: 'nightlines_metrics',
    rateLimiterBound: hasRateLimiter(env),
    vpcBound: hasVpcBinding(env),
    dohCache: getDoHCacheStats(),
  };
}

function buildFullAdminPayload(state, host, cf = null, env = {}) {
  const users = (state.users || []).map((u) => buildAdminUserSummary(u, state.settings, host));
  const totals = users.reduce(
    (acc, u) => {
      acc.totalUsedBytes += u.usedBytes;
      acc.totalConnections += u.connections;
      if (u.status === 'active') acc.activeUsers += 1;
      return acc;
    },
    { totalUsedBytes: 0, totalConnections: 0, activeUsers: 0 }
  );

  const firstRaw = state.users && state.users[0] ? enrichUserView(state.users[0]) : null;
  const initialNodes = firstRaw ? buildNodeDescriptors(firstRaw, state.settings, host) : [];
  const tgProxy =
    state.settings.enableTgProxy !== false && state.settings.tgProxySecret
      ? buildTgProxyLinks(host, state.settings.tgProxySecret, state.settings.tgProxyDomain)
      : null;

  let pinInfo = { pinned: false, source: 'none' };
  try { pinInfo = resolveReleasePublicKey(env); } catch { pinInfo = { pinned: true, source: 'invalid' }; }

  return {
    ok: true,
    version: PANEL_VERSION,
    state: 'ready',
    mode: 'admin',
    installedChanges: INSTALLED_CHANGES,
    configRevision:state.configRevision||0,
    storage:state.storage||null,
    usageHistory:state.usageHistory||{},
    host,
    edge: cf?.colo || 'CF-GLOBAL',
    kvBound: state.kvBound,
    kvName: state.kvName,
    authenticated: true,
    brand: PANEL_BRAND,
    settings: state.settings,
    cfIntegration: sanitizeCfPublicInfo(state.cfApi, host),
    updater: {
      repo: GITHUB_REPO,
      repoUrl: GITHUB_REPO_URL,
      currentVersion: PANEL_VERSION,
      signaturePinned: pinInfo.pinned,
      signaturePinSource: pinInfo.source,
    },
    tgProxy,
    users,
    initialNodes,
    totals,
    routeTelemetry: getRecentRouteTelemetry(),
    observability: buildObservabilitySummary(env),
    logs: state.logs || [],
    ...(cf ? { cf } : {}),
  };
}

function findSubscriptionUser(runtime, token) {
  if (!token || !Array.isArray(runtime?.users)) return null;
  const low = token.toLowerCase();
  const tokenIsUuid = isValidUUID(token);
  for (const u of runtime.users) {
    if (!u || u.revoked) continue;
    if (u.subToken && timingSafeEqualStr(u.subToken, token)) return u;
    if (tokenIsUuid && u.uuid && timingSafeEqualStr(String(u.uuid).toLowerCase(), low)) return u;
  }
  return null;
}

function findActiveDoHTokenUser(runtime, token) {
  if (!token || !Array.isArray(runtime?.users)) return null;
  for (const u of runtime.users) {
    if (!u || u.revoked) continue;
    if (u.subToken && timingSafeEqualStr(u.subToken, token)) {
      return enrichUserView(u).status === 'active' ? u : null;
    }
  }
  return null;
}

async function isAuthenticated(request, runtime) {
  if (!runtime || !runtime.initialized || !runtime.auth || !runtime.auth.secret) return false;
  const cookie = readCookie(request.headers.get('cookie') || '', SESSION_COOKIE);
  if (!cookie) return false;
  const session = await verifySession(cookie, runtime.auth.secret, runtime.auth.ver || 1);
  return Boolean(session && session.sub === 'admin');
}

function readCookie(cookieHeader, name) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return safeDecodeURIComponent(part.slice(idx + 1).trim(), '');
  }
  return '';
}

function formatSessionCookie(token, isHttps) {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${isHttps ? '; Secure' : ''}`;
}

async function readJsonBody(request) {
  try {
    const lenHeader = Number(request.headers.get('content-length') || 0);
    if (lenHeader > MAX_JSON_BODY_BYTES) {
      return { __parseError: 'Ukuran data yang dikirim melebihi batas yang diizinkan.' };
    }
    const text = await request.text();
    if (!text || !text.trim()) return {};
    if (text.length > MAX_JSON_BODY_BYTES) {
      return { __parseError: 'Ukuran data yang dikirim melebihi batas yang diizinkan.' };
    }
    const parsed = safeJsonParse(text, undefined);
    if (parsed === undefined || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { __parseError: 'Struktur JSON yang dikirim tidak valid.' };
    }
    return parsed;
  } catch {
    return { __parseError: 'Gagal membaca isi permintaan.' };
  }
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function proxyFallbackDomain(request, fallbackDomain, inlineAssets) {
  const reqSignal = request?.signal || null;
  if (reqSignal?.aborted) {
    return new Response(null, { status: 499 });
  }
  const ctrl = new AbortController();
  const onParentAbort = () => {
    try { ctrl.abort(reqSignal.reason); } catch {}
  };
  if (reqSignal && typeof reqSignal.addEventListener === 'function') {
    reqSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const tid = setTimeout(() => {
    try { ctrl.abort(); } catch {}
  }, 8000);
  try {
    const srcUrl = new URL(request.url);
    const targetUrl = new URL(`https://${fallbackDomain}${srcUrl.pathname}${srcUrl.search}`);
    const headers = new Headers(request.headers);
    headers.set('host', targetUrl.host);
    headers.delete('cookie');
    const resp = await fetch(targetUrl.toString(), {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method.toUpperCase()) ? undefined : request.body,
      redirect: 'manual',
      signal: ctrl.signal,
    });
    return new Response(resp.body, {
      status: resp.status,
      headers: new Headers(resp.headers),
    });
  } catch {
    if (reqSignal?.aborted) {
      return new Response(null, { status: 499 });
    }
    return new Response(renderDecoyGazette(inlineAssets), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  } finally {
    clearTimeout(tid);
    if (reqSignal && typeof reqSignal.removeEventListener === 'function') {
      reqSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

const PANEL_SECURITY_HEADERS = Object.freeze({
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https: wss: ws:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

async function serveDecoyOrFallback(request, runtime) {
  const inlineAssets = await getInlineAssets();
  if (runtime?.settings?.fallbackDomain && runtime?.settings?.rootMode === 'fallback') {
    return await proxyFallbackDomain(request, runtime.settings.fallbackDomain, inlineAssets);
  }
  return new Response(renderDecoyGazette(inlineAssets), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

async function servePanelShell(request, env) {
  if (request.headers.get('if-none-match') === PANEL_ETAG) {
    return new Response(null, {
      status: 304,
      headers: {
        etag: PANEL_ETAG,
        'cache-control': 'private, no-cache',
        ...PANEL_SECURITY_HEADERS,
      },
    });
  }
  if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
    try {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = '/index.html';
      const assetResp = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      if (assetResp && assetResp.ok) {
        const hdrs = new Headers(assetResp.headers);
        hdrs.set(
          'content-security-policy',
          "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https: wss: ws:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
        );
        hdrs.set('x-frame-options', 'DENY');
        hdrs.set('referrer-policy', 'no-referrer');
        hdrs.set('x-content-type-options', 'nosniff');
        return new Response(assetResp.body, {
          status: assetResp.status,
          statusText: assetResp.statusText,
          headers: hdrs,
        });
      }
    } catch {}
  }
  const html = await getPanelHtml();
  if (typeof html === 'string' && html.length > 0) {
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-cache',
        etag: PANEL_ETAG,
        ...PANEL_SECURITY_HEADERS,
      },
    });
  }
  return new Response('NIGHTLINES UI bundle missing — run `npm run build`.', { status: 500 });
}

/* ---------------- Cloudflare Daily Quota & Hardcoded GitHub Self-Updater ---------------- */

let cfUsageMemCache = null;

function inferWorkerNameFromHost(host) {
  const clean = String(host || '').split(':')[0].trim().toLowerCase();
  if (clean.endsWith('.workers.dev')) {
    const parts = clean.split('.');
    if (parts.length >= 4) return parts[0];
  }
  return '';
}

function sanitizeCfPublicInfo(cfApi, host) {
  const raw = cfApi && typeof cfApi === 'object' ? cfApi : {};
  const tok = String(raw.token || '').trim();
  const inferredScript = String(raw.scriptName || '').trim() || inferWorkerNameFromHost(host);
  return {
    hasToken: Boolean(tok),
    maskedToken: tok ? `••••••••${tok.slice(-4)}` : '',
    accountId: String(raw.accountId || '').trim(),
    accountName: String(raw.accountName || '').trim(),
    scriptName: inferredScript,
    dailyLimit: Math.max(1000, Number(raw.dailyLimit) || 100000),
    canEditWorkers: Boolean(raw.canEditWorkers),
    updatedAt: Number(raw.updatedAt) || 0,
    tokensDashboardUrl: 'https://dash.cloudflare.com/profile/api-tokens',
  };
}

async function fetchJsonWithTimeout(urlStr, options = {}, timeoutMs = 10000, parentSignal = null) {
  const ctrl = new AbortController();
  const onParentAbort = () => {
    try { ctrl.abort(parentSignal.reason); } catch {}
  };
  if (parentSignal && typeof parentSignal.addEventListener === 'function') {
    if (parentSignal.aborted) {
      onParentAbort();
      return { ok: false, status: 0, data: null, text: '', error: 'Request aborted' };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const tid = setTimeout(() => {
    try { ctrl.abort(); } catch {}
  }, timeoutMs);
  try {
    const res = await fetch(urlStr, { ...options, signal: ctrl.signal });
    const text = await res.text();
    const data = safeJsonParse(text, null);
    return { ok: res.ok, status: res.status, data, text };
  } catch (err) {
    return { ok: false, status: 0, data: null, text: '', error: err?.message || String(err) };
  } finally {
    clearTimeout(tid);
    if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

async function resolveCloudflareAccount(cfBase, token, preferredAccountId = '', signal = null) {
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  if (preferredAccountId) {
    const accRes = await fetchJsonWithTimeout(
      `${cfBase}/accounts/${encodeURIComponent(preferredAccountId)}`,
      { headers },
      10000,
      signal
    );
    if (accRes.ok && accRes.data?.success && accRes.data?.result?.id) {
      return {
        ok: true,
        accountId: accRes.data.result.id,
        accountName: accRes.data.result.name || '',
      };
    }
  }
  const listRes = await fetchJsonWithTimeout(`${cfBase}/accounts?per_page=10`, { headers }, 10000, signal);
  if (listRes.ok && listRes.data?.success && Array.isArray(listRes.data.result) && listRes.data.result.length > 0) {
    const chosen = preferredAccountId
      ? listRes.data.result.find((a) => a.id === preferredAccountId) || listRes.data.result[0]
      : listRes.data.result[0];
    return {
      ok: true,
      accountId: chosen.id,
      accountName: chosen.name || '',
    };
  }
  const cfErr = listRes.data?.errors?.[0]?.message || '';
  return {
    ok: false,
    error: cfErr
      ? `Tidak dapat mengakses akun Cloudflare: ${cfErr}`
      : 'Token tidak valid atau tidak memiliki izin membaca akun (Account Settings / Analytics: Read).',
  };
}

async function verifyAndProbeCloudflareToken({ token, accountId, scriptName, dailyLimit = 100000, env, signal = null }) {
  const cfBase = String(env?.NL_CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };

  let tokenStatus = 'unknown';
  const userVerify = await fetchJsonWithTimeout(`${cfBase}/user/tokens/verify`, { headers }, 10000, signal);
  if (userVerify.ok && userVerify.data?.success) {
    tokenStatus = userVerify.data?.result?.status || 'active';
    if (tokenStatus && tokenStatus !== 'active') {
      return { ok: false, error: `Status token Cloudflare tidak aktif (${tokenStatus}).` };
    }
  }

  const accInfo = await resolveCloudflareAccount(cfBase, token, accountId, signal);
  if (!accInfo.ok) {
    if (!userVerify.ok) {
      const msg = userVerify.data?.errors?.[0]?.message || accInfo.error;
      return { ok: false, error: `Gagal memverifikasi token Cloudflare: ${msg}` };
    }
    if (!accountId) {
      return {
        ok: false,
        error:
          'Token valid tetapi Account ID tidak ditemukan otomatis. Berikan izin Account Settings: Read atau masukkan Account ID secara manual.',
      };
    }
  }

  const resolvedAccountId = accInfo.ok ? accInfo.accountId : accountId;
  const resolvedAccountName = accInfo.ok ? accInfo.accountName : '';

  if (tokenStatus === 'unknown' && resolvedAccountId) {
    const accVerify = await fetchJsonWithTimeout(
      `${cfBase}/accounts/${encodeURIComponent(resolvedAccountId)}/tokens/verify`,
      { headers },
      10000,
      signal
    );
    if (accVerify.ok && accVerify.data?.success) {
      tokenStatus = accVerify.data?.result?.status || 'active';
    } else if (accInfo.ok) {
      tokenStatus = 'active';
    }
  }

  let availableScripts = [];
  let resolvedScript = scriptName || '';
  let canEditWorkers = false;
  if (resolvedAccountId) {
    const scriptsRes = await fetchJsonWithTimeout(
      `${cfBase}/accounts/${encodeURIComponent(resolvedAccountId)}/workers/scripts`,
      { headers },
      10000,
      signal
    );
    if (scriptsRes.ok && scriptsRes.data?.success && Array.isArray(scriptsRes.data.result)) {
      availableScripts = scriptsRes.data.result.map((s) => s.id).filter(Boolean).slice(0, 30);
      if (!resolvedScript && availableScripts.length === 1) {
        resolvedScript = availableScripts[0];
      } else if (resolvedScript && !availableScripts.includes(resolvedScript)) {
        const ci = availableScripts.find((s) => s.toLowerCase() === resolvedScript.toLowerCase());
        if (ci) resolvedScript = ci;
      }
      const probeTarget = resolvedScript || availableScripts[0] || '';
      if (probeTarget) {
        const setRes = await fetchJsonWithTimeout(
          `${cfBase}/accounts/${encodeURIComponent(resolvedAccountId)}/workers/scripts/${encodeURIComponent(probeTarget)}/settings`,
          { headers },
          10000,
          signal
        );
        if (setRes.ok && setRes.data?.success) {
          canEditWorkers = true;
        }
      } else {
        canEditWorkers = true;
      }
    }
  }

  const usageRes = await queryCloudflareDailyRequests({
    token,
    accountId: resolvedAccountId,
    scriptName: resolvedScript,
    dailyLimit,
    env,
    signal,
  });

  if (!usageRes.ok) {
    return {
      ok: false,
      error:
        usageRes.error ||
        'Token terdeteksi tetapi izin membaca statistik (Account Analytics: Read) belum aktif.',
    };
  }

  return {
    ok: true,
    tokenStatus: tokenStatus || 'active',
    accountId: resolvedAccountId,
    accountName: resolvedAccountName,
    scriptName: resolvedScript,
    availableScripts,
    canReadAnalytics: true,
    canEditWorkers,
    usage: usageRes.usage,
  };
}

async function queryCloudflareDailyRequests({ token, accountId, scriptName = '', dailyLimit = 100000, env, signal = null }) {
  const cfBase = String(env?.NL_CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const now = new Date();
  const startOfUtcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  const nextUtcMidnight = new Date(startOfUtcDay.getTime() + 86_400_000);

  const gqlQuery = `
    query NightlinesDailyQuota($accountTag: string!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(limit: 200, filter: { datetime_geq: $since, datetime_leq: $until }) {
            dimensions { scriptName }
            sum { requests subrequests errors }
          }
        }
      }
    }
  `;

  const res = await fetchJsonWithTimeout(
    `${cfBase}/graphql`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        query: gqlQuery,
        variables: {
          accountTag: accountId,
          since: startOfUtcDay.toISOString(),
          until: now.toISOString(),
        },
      }),
    },
    10000,
    signal
  );

  if (!res.ok || !res.data) {
    return {
      ok: false,
      error: 'Tidak menerima respons dari GraphQL Cloudflare. Periksa izin Account Analytics: Read pada token.',
    };
  }

  if (Array.isArray(res.data.errors) && res.data.errors.length > 0 && !res.data.data) {
    return {
      ok: false,
      error: `Gagal mengakses statistik Cloudflare: ${res.data.errors[0]?.message || 'GraphQL Error'}`,
    };
  }

  const accounts = res.data?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return {
      ok: false,
      error: 'Akses ke statistik akun Cloudflare ditolak (memerlukan Account Analytics: Read).',
    };
  }

  const rows = Array.isArray(accounts[0]?.workersInvocationsAdaptive)
    ? accounts[0].workersInvocationsAdaptive
    : [];

  let usedToday = 0;
  let subrequestsToday = 0;
  let errorsToday = 0;
  let scriptRequests = 0;

  for (const row of rows) {
    const reqs = Math.max(0, Number(row?.sum?.requests) || 0);
    const subs = Math.max(0, Number(row?.sum?.subrequests) || 0);
    const errs = Math.max(0, Number(row?.sum?.errors) || 0);
    usedToday += reqs;
    subrequestsToday += subs;
    errorsToday += errs;
    if (scriptName && row?.dimensions?.scriptName === scriptName) {
      scriptRequests += reqs;
    }
  }

  const safeLimit = Math.max(1000, Number(dailyLimit) || 100000);
  const pct = Math.min(100, Math.round((usedToday / safeLimit) * 1000) / 10);

  return {
    ok: true,
    usage: {
      usedToday,
      scriptRequests,
      subrequestsToday,
      errorsToday,
      dailyLimit: safeLimit,
      remainingToday: Math.max(0, safeLimit - usedToday),
      pct,
      sinceUtc: startOfUtcDay.toISOString(),
      resetAtUtc: nextUtcMidnight.toISOString(),
      resetInSec: Math.max(0, Math.floor((nextUtcMidnight.getTime() - now.getTime()) / 1000)),
      fetchedAt: Date.now(),
    },
  };
}

function normalizeVersionString(v) {
  return String(v || '')
    .trim()
    .replace(/^[vV]+/, '')
    .split('-')[0]
    .trim();
}

function compareSemver(a, b) {
  const pa = normalizeVersionString(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersionString(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function checkOfficialGitHubUpdate(cfApi, host, env, signal = null) {
  const GITHUB_REPO=repository(env),GITHUB_REPO_URL='https://github.com/'+GITHUB_REPO;
  const ghApiBase = String(env?.NL_GH_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
  const ghRawBase = String(env?.NL_GH_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
  const ghHeaders = {
    accept: 'application/vnd.github+json',
    'user-agent': `NIGHTLINES-Updater/${PANEL_VERSION}`,
  };

  let latestVersion = '';
  let releaseUrl = GITHUB_REPO_URL;
  let releaseNotes = '';
  let publishedAt = '';
  let assetWorkerUrl = '';
  let tagRef = 'main',checksumUrl='',signatureUrl='';

  const relRes = await fetchJsonWithTimeout(
    `${ghApiBase}/repos/${GITHUB_REPO}/releases/latest`,
    { headers: ghHeaders },
    9000,
    signal
  );

  if (relRes.ok && relRes.data && relRes.data.tag_name) {
    tagRef = String(relRes.data.tag_name).trim();
    latestVersion = normalizeVersionString(tagRef);
    releaseUrl = String(relRes.data.html_url || `${GITHUB_REPO_URL}/releases`);
    releaseNotes = String(relRes.data.body || '').slice(0, 1500);
    publishedAt = String(relRes.data.published_at || '');
    if (Array.isArray(relRes.data.assets)) {
      const workerAsset = relRes.data.assets.find(
        (a) => a && a.name === 'worker-single-file.js' && a.browser_download_url
      );
      if (workerAsset) {
        assetWorkerUrl = String(workerAsset.browser_download_url);
        checksumUrl=String(relRes.data.assets.find(a=>a.name==='worker-single-file.js.sha256')?.browser_download_url||'');signatureUrl=String(relRes.data.assets.find(a=>a.name==='worker-single-file.js.sig')?.browser_download_url||'');
      }
    }
  }

  // Also check main branch package.json if no release exists yet or main has newer version
  const pkgRes = await fetchJsonWithTimeout(
    `${ghRawBase}/${GITHUB_REPO}/main/package.json`,
    { headers: { 'user-agent': `NIGHTLINES-Updater/${PANEL_VERSION}` } },
    8000,
    signal
  );
  if (pkgRes.ok && pkgRes.data && pkgRes.data.version) {
    const mainVer = normalizeVersionString(pkgRes.data.version);
    if (!latestVersion || compareSemver(mainVer, latestVersion) > 0) {
      latestVersion = mainVer;
      tagRef = 'main';
      assetWorkerUrl = `${ghRawBase}/${GITHUB_REPO}/main/worker-single-file.js`;checksumUrl='';signatureUrl='';
    }
  }

  if (!latestVersion) {
    if (relRes.status === 404 || pkgRes.status === 404) {
      return {
        ok: true,
        repo: GITHUB_REPO,
        repoUrl: GITHUB_REPO_URL,
        currentVersion: PANEL_VERSION,
        latestVersion: PANEL_VERSION,
        updateAvailable: false,
        notPublishedYet: true,
        releaseUrl: GITHUB_REPO_URL,
        releaseNotes: '',
        publishedAt: '',
        scriptUrl: `${ghRawBase}/${GITHUB_REPO}/main/worker-single-file.js`,
        cfConfigured: Boolean(cfApi?.token),
        scriptName: String(cfApi?.scriptName || '').trim() || inferWorkerNameFromHost(host),
      };
    }
    return {
      ok: false,
      repo: GITHUB_REPO,
      repoUrl: GITHUB_REPO_URL,
      currentVersion: PANEL_VERSION,
      error: 'Gagal terhubung ke repositori GitHub untuk memeriksa versi terbaru.',
    };
  }

  if (!assetWorkerUrl) {
    assetWorkerUrl = `${ghRawBase}/${GITHUB_REPO}/${encodeURIComponent(tagRef)}/worker-single-file.js`;
  }

  const updateAvailable = compareSemver(latestVersion, PANEL_VERSION) > 0;
  let pinInfo = { pinned: false, source: 'none' };
  try { pinInfo = resolveReleasePublicKey(env); } catch { pinInfo = { pinned: true, source: 'invalid' }; }
  return {
    ok: true,
    repo: GITHUB_REPO,
    repoUrl: GITHUB_REPO_URL,
    currentVersion: PANEL_VERSION,
    latestVersion,
    updateAvailable,
    releaseUrl,
    releaseNotes,
    publishedAt,
    scriptUrl: assetWorkerUrl,
    checksumUrl,signatureUrl,
    signaturePinned: pinInfo.pinned,
    signaturePinSource: pinInfo.source,
    hasSignatureAsset: Boolean(signatureUrl),
    cfConfigured: Boolean(cfApi?.token),
    canEditWorkers: Boolean(cfApi?.canEditWorkers),
    scriptName: String(cfApi?.scriptName || '').trim() || inferWorkerNameFromHost(host),
  };
}

async function applyOfficialGitHubSelfUpdate({ token, accountId, scriptName, env, approvedHash, force=false, rollback=false }) {
  const GITHUB_REPO=repository(env),GITHUB_REPO_URL='https://github.com/'+GITHUB_REPO;
  const cfBase = String(env?.NL_CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const ghRawBase = String(env?.NL_GH_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/+$/, '');

  // 1. Resolve Cloudflare Account
  const accInfo = await resolveCloudflareAccount(cfBase, token, accountId);
  if (!accInfo.ok) {
    return { ok: false, error: accInfo.error };
  }
  const resolvedAccountId = accInfo.accountId;

  // 2. Resolve Worker Script Name
  const cfHeaders = { authorization: `Bearer ${token}` };
  let targetScript = String(scriptName || '').trim();
  if (!targetScript) {
    const listRes = await fetchJsonWithTimeout(
      `${cfBase}/accounts/${encodeURIComponent(resolvedAccountId)}/workers/scripts`,
      { headers: cfHeaders }
    );
    if (listRes.ok && Array.isArray(listRes.data?.result) && listRes.data.result.length === 1) {
      targetScript = listRes.data.result[0].id;
    }
  }
  if (!targetScript) {
    return {
      ok: false,
      error: 'Nama Worker (Worker Name) belum ditentukan. Masukkan nama Worker Cloudflare Anda dengan tepat.',
    };
  }

  // 3. Check official GitHub release / main bundle from awaqian/Nightlines
  const updateInfo = rollback?{ok:true}:await checkOfficialGitHubUpdate({ token, scriptName: targetScript }, '', env);
  if (!updateInfo.ok) {
    return { ok: false, error: updateInfo.error || 'Gagal mengambil informasi repositori GitHub.' };
  }

  const kvInfo = findKV(env);
  const kv = kvInfo && !kvInfo.isMemory ? kvInfo.binding : null;
  if (!kv) return { ok: false, error: 'A persistent Cloudflare KV binding is required for pre-update backup (currently in MEMORY fallback).' };
  let workerCode,verification;
  try{
    if(rollback){const previous=await readLastGood(kv);workerCode=previous.code;verification={version:previous.version,sha256:previous.sha256,rollback:true};}
    else{
      workerCode=await fetchUpdateText(updateInfo.scriptUrl,env);
      let expectedHash=String(env.NL_RELEASE_SHA256||'').trim();
      if(!expectedHash&&updateInfo.checksumUrl){const digest=await fetchUpdateText(updateInfo.checksumUrl,env,4096);expectedHash=digest.match(/^[a-fA-F0-9]{64}(?=\s|$)/)?.[0]||'';if(!expectedHash)throw Error('Invalid checksum asset');}
      const pinned=resolveReleasePublicKey(env);
      let signature='';
      if(pinned.pinned){
        signature=String(env.NL_RELEASE_SIGNATURE||(updateInfo.signatureUrl?await fetchUpdateText(updateInfo.signatureUrl,env,4096):'')).trim();
        if(!signature)throw Error('Pinned release key requires a detached Ed25519 signature');
      }
      verification=await verifyUpdate(workerCode,{
        publicKey:pinned.publicKey,
        signature,
        requireSignature:pinned.pinned,
        currentVersion:PANEL_VERSION,
        targetVersion:updateInfo.latestVersion,
        expectedHash,
        approvedHash,
        force,
      });
      if(verification.needsConfirmation)return {ok:true,needsConfirmation:true,...verification,repo:GITHUB_REPO,error:'Review SHA-256 and approve exact bytes; an unsigned bundle without verified checksum never auto-applies.'};
    }
  }catch(e){return {ok:false,error:e.message};}

  // 4. Read existing Worker settings so KV bindings, vars & compatibility flags are 100% preserved
  const settingsUrl = `${cfBase}/accounts/${encodeURIComponent(resolvedAccountId)}/workers/scripts/${encodeURIComponent(targetScript)}/settings`;
  const curSettingsRes = await fetchJsonWithTimeout(settingsUrl, { headers: cfHeaders }, 10000);
  if (!curSettingsRes.ok || !curSettingsRes.data?.success) {
    const cfMsg = curSettingsRes.data?.errors?.[0]?.message || '';
    return {
      ok: false,
      error: cfMsg
        ? `Tidak dapat mengakses pengaturan Worker (${targetScript}): ${cfMsg} — pastikan nama Worker benar dan token memiliki izin Workers Scripts: Edit.`
        : `Worker "${targetScript}" tidak ditemukan atau token Cloudflare tidak memiliki izin Workers Scripts: Edit.`,
    };
  }

  const existing = curSettingsRes.data.result || {};
  const preservedBindings = Array.isArray(existing.bindings)
    ? existing.bindings
        .filter((b) => b && b.name)
        .map((b) => (b.type === 'secret_text' || b.type === 'secret_key' ? { type: 'inherit', name: b.name } : b))
    : [];

  if(preservedBindings.some(b=>b.name==='NL_COORDINATOR')&&!workerCode.includes('NightlinesCoordinator'))return {ok:false,error:'Central storage binding requires an exported NightlinesCoordinator class'};
  const compatDate = existing.compatibility_date || '2026-11-26';
  const existingFlags = Array.isArray(existing.compatibility_flags) ? existing.compatibility_flags : [];
  const needsNodeCompat =
    compatDate < '2026-08-04' &&
    !existingFlags.includes('nodejs_compat') &&
    !existingFlags.includes('no_nodejs_compat');
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: compatDate,
    compatibility_flags: needsNodeCompat ? [...existingFlags, 'nodejs_compat'] : existingFlags,
    bindings: preservedBindings,
    keep_bindings: ['secret_text', 'secret_key'],
  };
  if (existing.usage_model) metadata.usage_model = existing.usage_model;
  if (existing.placement && typeof existing.placement === 'object') metadata.placement = existing.placement;

  const uploadUrl = `${cfBase}/accounts/${encodeURIComponent(resolvedAccountId)}/workers/scripts/${encodeURIComponent(targetScript)}`;
  let previousCode;
  try{previousCode=await downloadCurrentBundle(uploadUrl,cfHeaders);await saveLastGood(kv,previousCode);}catch(e){return {ok:false,error:'Pre-update backup failed: '+e.message};}
  // 5. Upload new ES Module Worker bundle via Cloudflare Workers API
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append(
    'worker.js',
    new Blob([workerCode], { type: 'application/javascript+module' }),
    'worker.js'
  );


  const uploadRes = await fetchJsonWithTimeout(
    uploadUrl,
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    },
    20000
  );

  if (!uploadRes.ok || !uploadRes.data?.success) {
    const recovery=new FormData();recovery.append('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}));recovery.append('worker.js',new Blob([previousCode],{type:'application/javascript+module'}),'worker.js');
    const recovered=await fetchJsonWithTimeout(uploadUrl,{method:'PUT',headers:cfHeaders,body:recovery},20000);
    const errMsg = (uploadRes.data?.errors?.[0]?.message || 'Deployment failed')+' · rollback '+(recovered.ok&&recovered.data?.success?'accepted by Cloudflare':'NOT confirmed; restore manually');
    return {
      ok: false,
      error: `Pembaruan Worker gagal: ${errMsg}`,
    };
  }

  return {
    ok: true,
    updated: true,
    previousVersion: PANEL_VERSION,
    targetVersion: verification.version,
    sha256:verification.sha256,
    verifiedHash:!!verification.verifiedHash,
    verifiedSignature:!!verification.verifiedSignature,
    rollback,
    scriptName: targetScript,
    accountId: resolvedAccountId,
    accountName: accInfo.accountName || '',
    repoUrl: GITHUB_REPO_URL,
    reloadAfterMs: 2200,
  };
}

function isBareProxyIP(value){const s=String(value||'').trim().replace(/^\[|\]$/g,'');if(/^(?:\d{1,3}\.){3}\d{1,3}$/.test(s))return s.split('.').every(n=>Number(n)<=255);if(s.includes(':')&&!s.includes('://')){try{return !!new URL('http://['+s+']/').hostname;}catch{}}return false;}
