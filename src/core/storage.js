import {PANEL_VERSION} from './version.js';
import {mergeCommit} from './state-commit.js';
import {hasCoordinator,coordinatorCall} from './coordinator.js';
import { parseExternalVpsNodes } from './hybrid-nodes.js';
/**
 * NIGHTLINES — State & KV Storage Layer (CPU-optimized, locked NIGHTLINES identity).
 */

import {
  bytesToHex,
  decryptCfApiToken,
  encryptCfApiToken,
  hashPassword,
  isEncryptedCfApiToken,
  isValidUUID,
  randomPassword,
  randomStrongToken,
  randomToken,
  randomUUID,
  resolveCfApiKeyBytes,
  safeJsonParse,
  sha224Hex,
  sha256Hex,
} from './crypto.js';

export const PANEL_BRAND = 'NIGHTLINES';
export {PANEL_VERSION} from './version.js';
export const GITHUB_REPO = 'awaqian/Nightlines';
export const GITHUB_REPO_URL = 'https://github.com/awaqian/Nightlines';
export const STATE_KEY = 'nl:state:v2';
export const COUNTERS_KEY = 'nl:counters:v2';
export const KV_CONFIG_CACHE_TTL_SEC = 600;
const KV_CONFIG_REV_TTL_SEC = 900;
const CACHE_TTL_MS = 45_000;
const USAGE_FLUSH_INTERVAL_MS = 600_000;
const MIN_FLUSH_BYTES = 16_384;
const MIN_FLUSH_CONNS = 3;
const MAX_MAP_SIZE = 1000;

export const DEFAULT_PROXY_IPS = [
  'ProxyIP.SG.CMLiussss.net',
  'ProxyIP.JP.CMLiussss.net',
  'ProxyIP.NL.CMLiussss.net',
  'ProxyIP.DE.CMLiussss.net',
  'ProxyIP.US.CMLiussss.net',
];

export const GAMING_PROXY_IPS_SG_JP = [
  'ProxyIP.SG.CMLiussss.net',
  'ProxyIP.HK.CMLiussss.net',
  'ProxyIP.JP.CMLiussss.net',
  'ProxyIP.KR.CMLiussss.net',
];

export const MLBB_DOMAINS = [
  'mobilelegends.com',
  'moonton.com',
  'youngjoygame.com',
  'mlbb.com',
  'bytedgame.com',
];

export const MLBB_PORT_RANGES = [
  '5000-5221',
  '5500-5599',
  '9000-9999',
  '10000-10100',
  '30000-30300',
];

export const DEFAULT_NAT64_PREFIXES = [
  '2a02:898:146:64::',
  '2602:fc59:b0:64::',
  '2602:fc59:11:64::',
];

export const DEFAULT_SETTINGS = {
  enableVless: true,
  enableVmess: true,
  vmessSecurity: 'auto',
  enableTrojan: true,
  enableShadowsocks: false,
  ssMethod: 'aes-128-gcm',
  ssPath: '/ss',
  enableWstunnel: false,
  wstPath: '/wst',
  socksWsPath: '/socks-ws',
  enableGrpc: false,
  grpcServiceName: 'NightlinesTun',
  dnsttDomain: '',
  killSwitch: false,
  wsPath: '/',
  earlyData: 2048,
  tlsPorts: [443, 8443, 2053, 2083, 2087, 2096],
  httpPorts: [80, 8080, 8880, 2052, 2082, 2086, 2095],
  enableHttpPorts: false,
  fingerprint: 'chrome',
  alpn: 'http/1.1',
  enableECH: false,
  echConfigList: '',
  echQueryServer: 'https://1.1.1.1/dns-query',

  enableXhttp: false,
  xhttpPath: '/xhttp',
  xhttpMode: 'stream-one',
  xhttpXmuxMaxConcurrency: '16-32',
  xhttpXmuxHMaxRequestTimes: '600-900',
  xhttpXmuxHMaxReusableSecs: '1800-3000',
  xhttpDownloadHost: '',
  xhttpDownloadPath: '',

  gamingPreset: false,
  gamingRegion: 'sg-jp',
  gamingCloudfrontDomain: '',
  gamingUdpOverTcp: true,
  gamingBypassMlbb: true,
  udpBypassDirect: false,
  tcpKeepAliveIdle: 100,

  cleanIPs: ['www.speedtest.net#Speedtest'],
  customDomains: [],
  proxyIPs: [...DEFAULT_PROXY_IPS],
  enableNAT64: true,
  nat64Prefixes: [...DEFAULT_NAT64_PREFIXES],
  chainProxy: '',
  chainMode: 'primary',
  outboundDeployMode: 'standalone',
  chainViaVpc: false,
  chainVpcHost: '',
  externalVpsNodes: [],
  quotaThrottleMode: 'auto',

  enableTgProxy: true,
  tgProxySecret: '',
  tgProxyDomain: '',

  enableFragment: true,
  fragmentMode: 'tlshello',
  fragmentPackets: 'tlshello',
  fragmentLength: '100-200',
  fragmentInterval: '1-3',
  enableNoise: false,

  upstreamDoH: 'https://1.1.1.1/dns-query',
  remoteDnsMode: 'private-doh',
  directDns: '8.8.8.8',
  dohDailyLimitPerToken: 2000,

  bypassIran: true,
  bypassLAN: true,
  bypassChina: false,
  bypassRussia: false,
  blockQuic: true,
  blockAds: true,
  blockAdult: false,
  sanctionBypass: true,
  customDirectDomains: [],
  customProxyDomains: [
    'chatgpt.com',
    'openai.com',
    'claude.ai',
    'anthropic.com',
    'gemini.google.com',
    'docker.io',
    'github.com',
    'gitlab.com',
  ],
  customBlockDomains: [],

  showSubInfoNodes: true,
  subUpdateHours: 12,
  allowLegacyPressPass: false,
  rootMode: 'panel',
  fallbackDomain: '',
  stealthMode: false,
  adminPath: '/panel',
};

let memCache = null;
let memCacheAt = 0;
let lastKnownConfigRev = 0;

export function resetStorageRuntimeCache() {
  memCache = null;
  memCacheAt = 0;
  memCacheBinding = null;
  lastKnownConfigRev = 0;
}

const pendingUsage = new Map();
let pendingBytesTotal = 0;
let lastUsageFlushAt = 0;

const loginAttempts = new Map();
const bucketAttempts = new Map();
const BUCKET_RATE_WINDOW_MS = 60_000;
const BUCKET_RATE_MAX = 10;
let usageActor='';let usageSeq=0,saveTail=Promise.resolve(),memCacheBinding=null;
const bases=new WeakMap();const diagnostics={writes:0,failures:0,lastError:'',lastWriteAt:0};
async function documentOf(s, keyBytes = null) {
  const doc = structuredClone({ version: 3, revision: s.revision || 0, configRevision: s.configRevision || 0, auth: s.auth, cfApi: s.cfApi || {}, settings: s.settings || {}, users: s.users || [], logs: s.logs || [], usageHistory: s.usageHistory || {}, resetUsageHistory: s.resetUsageHistory === true });
  // cfApi.token is stored encrypted at rest (AES-256-GCM, deterministic IV —
  // see crypto.js). The in-memory state keeps the plaintext token; only the
  // persisted document carries the ciphertext. Legacy plaintext tokens pass
  // through untouched and are encrypted on the next save.
  const tok = doc.cfApi && typeof doc.cfApi.token === 'string' ? doc.cfApi.token : '';
  if (tok && keyBytes && !isEncryptedCfApiToken(tok)) {
    doc.cfApi = { ...doc.cfApi, token: await encryptCfApiToken(tok, keyBytes) };
  }
  return doc;
}
async function exposed(s, env = {}, persistedCfApiToken = undefined) {
  const clone = structuredClone(s);
  const keyBytes = await resolveCfApiKeyBytes(env, s?.auth?.secret).catch(() => null);
  const baseDoc = await documentOf(s, keyBytes);
  // The merge base must reflect the token AS PERSISTED, not the re-encrypted
  // in-memory token: a legacy plaintext token in storage must differ from the
  // encrypted `wanted` form so the next save migrates it. (For encrypted
  // stored tokens the override is a no-op — deterministic encryption gives
  // the identical ciphertext.)
  if (persistedCfApiToken !== undefined && baseDoc.cfApi) {
    baseDoc.cfApi = { ...baseDoc.cfApi, token: persistedCfApiToken };
  }
  bases.set(clone, baseDoc);
  return clone;
}
const EXCLUDED_KV_NAMES = new Set([
  'ASSETS',
  'NL_COORDINATOR',
  'DB',
  'D1',
  'R2',
  'BUCKET',
  'AI',
  'BROWSER',
  'QUEUE',
  'ANALYTICS',
  'NL_ANALYTICS',
  'ANALYTICS_ENGINE',
  'RATE_LIMITER',
  'IMAGES',
]);
const PREFERRED_KV_NAMES = ['KV', 'kv', 'NL_KV', 'NIGHTLINES_KV'];

const memoryKvStore = new Map();
const MEMORY_KV_BINDING = {
  async get(key, type) {
    const k = String(key);
    if (!memoryKvStore.has(k)) return null;
    const val = memoryKvStore.get(k);
    const resolvedType = typeof type === 'object' && type ? type.type : type;
    if (resolvedType === 'json') return safeJsonParse(val, null);
    return val;
  },
  async put(key, value) {
    memoryKvStore.set(String(key), typeof value === 'string' ? value : JSON.stringify(value));
  },
  async delete(key) {
    memoryKvStore.delete(String(key));
  },
  async list() {
    return { keys: [...memoryKvStore.keys()].map((name) => ({ name })), list_complete: true };
  },
};

function isValidKVNamespace(binding) {
  if (!binding || typeof binding !== 'object') return false;
  if (typeof binding.fetch === 'function') return false;
  if (typeof binding.idFromName === 'function' || typeof binding.getByName === 'function') return false;
  if (typeof binding.prepare === 'function' || typeof binding.batch === 'function') return false;
  if (typeof binding.createMultipartUpload === 'function' || typeof binding.head === 'function') return false;
  if (typeof binding.limit === 'function' || typeof binding.writeDataPoint === 'function') return false;
  return (
    typeof binding.get === 'function' &&
    typeof binding.put === 'function' &&
    typeof binding.delete === 'function'
  );
}

export function hasRateLimiter(env) {
  return Boolean(env?.RATE_LIMITER && typeof env.RATE_LIMITER.limit === 'function');
}

export function hasAnalyticsEngine(env) {
  const ae = env?.NL_ANALYTICS || env?.ANALYTICS;
  return Boolean(ae && typeof ae.writeDataPoint === 'function');
}

export function storageDiagnostics(env) {
  const central = hasCoordinator(env);
  const kvInfo = findKV(env);
  const isMemory = !central && Boolean(kvInfo?.isMemory);
  const day = new Date().toISOString().slice(0, 10);
  const count = memCache?.writeStats?.day === day ? Number(memCache.writeStats.count) || 0 : 0;
  return {
    mode: central ? 'central-sqlite' : (isMemory ? 'memory-ephemeral' : 'kv-best-effort'),
    kvName: kvInfo ? kvInfo.name : 'MEMORY',
    kvBound: Boolean(kvInfo && !kvInfo.isMemory),
    memoryFallback: isMemory,
    ...diagnostics,
    pendingBytes: pendingBytesTotal,
    pendingUsers: pendingUsage.size,
    globalConsistency: central,
    dailyWriteBudget: central ? null : 1000,
    dailyStateWrites: count,
    lastFlushAt: memCache?.writeStats?.lastFlushAt || diagnostics.lastWriteAt || 0,
    flushIntervalMs: central ? 0 : Math.max(Number(env?.NL_FLUSH_MS) || USAGE_FLUSH_INTERVAL_MS, count >= 750 ? 1_200_000 : 1000),
    pendingEvents: [...pendingUsage.values()].reduce((n, r) => n + (r.events?.length || 0), 0),
    budgetWarning: !central && count >= 900,
  };
}
function pendingSnapshot(){return [...pendingUsage.values()].flatMap(r=>r.events||[]).map(e=>({...e}));}
function acknowledge(events){const ack=new Set(events.map(e=>e.actor+':'+e.seq));for(const [id,r]of pendingUsage){r.events=(r.events||[]).filter(e=>!ack.has(e.actor+':'+e.seq));if(!r.events.length){pendingUsage.delete(id);continue;}r.up=r.events.reduce((n,e)=>n+e.up,0);r.down=r.events.reduce((n,e)=>n+e.down,0);r.conns=r.events.reduce((n,e)=>n+e.conns,0);r.firstSeen=Math.min(...r.events.map(e=>e.at));r.lastSeen=Math.max(...r.events.map(e=>e.at));}pendingBytesTotal=[...pendingUsage.values()].reduce((n,r)=>n+r.up+r.down,0);}


export function findKV(env) {
  try {
    if (env && typeof env === 'object') {
      for (const name of PREFERRED_KV_NAMES) {
        if (EXCLUDED_KV_NAMES.has(name.toUpperCase())) continue;
        const binding = env[name];
        if (isValidKVNamespace(binding)) {
          return { binding, name, isMemory: false };
        }
      }
      for (const name of Object.keys(env)) {
        if (!name || name === 'ASSETS' || EXCLUDED_KV_NAMES.has(name.toUpperCase())) continue;
        if (PREFERRED_KV_NAMES.includes(name)) continue;
        const binding = env[name];
        if (isValidKVNamespace(binding)) {
          return { binding, name, isMemory: false };
        }
      }
    }
  } catch {}
  return { binding: MEMORY_KV_BINDING, name: 'MEMORY', isMemory: true };
}

export function cleanStringList(arr, maxItems = 100) {
  if (typeof arr === 'string') {
    arr = arr.split(/[\r\n,]+/);
  }
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = String(item ?? '').trim();
    if (!s || s.length > 260 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

const ALLOWED_TLS_PORTS = [443, 2053, 2083, 2087, 2096, 8443];
const ALLOWED_HTTP_PORTS = [80, 8080, 8880, 2052, 2082, 2086, 2095];
const ALLOWED_FPS = ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'randomized'];
const ALLOWED_ALPNS = ['http/1.1', 'h2,http/1.1', 'h2', 'h3'];

const RESERVED_ADMIN_PATHS = new Set([
  '/',
  '/sub',
  '/dns-query',
  '/api',
  '/assets',
  '/tools',
  '/health',
  '/favicon',
]);

export function normalizeXhttpPath(rawPath) {
  let xp = String(rawPath || '').trim().split('?')[0] || '/xhttp';
  if (!xp.startsWith('/')) xp = '/' + xp;
  xp = xp.replace(/\/+$/, '') || '/xhttp';
  if (xp === '/' || RESERVED_ADMIN_PATHS.has(xp.toLowerCase())) xp = '/xhttp';
  return xp.slice(0, 64);
}

export function validateAdminPath(rawPath, wsPath = '/', xhttpPath = '/xhttp') {
  if (typeof rawPath !== 'string') {
    return { ok: false, path: '/panel', error: 'adminPath harus berupa string yang diawali "/".' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/')) {
    return { ok: false, path: '/panel', error: 'adminPath harus diawali "/".' };
  }
  if (!/^\/[A-Za-z0-9_-]{1,63}$/.test(trimmed)) {
    return {
      ok: false,
      path: '/panel',
      error: 'adminPath hanya boleh diawali "/" diikuti huruf, angka, "-" atau "_" (1-63 karakter).',
    };
  }
  const low = trimmed.toLowerCase();
  if (RESERVED_ADMIN_PATHS.has(low)) {
    return {
      ok: false,
      path: '/panel',
      error: `adminPath "${trimmed}" bentrok dengan rute sistem/langganan.`,
    };
  }
  const normWs = String(wsPath || '/').trim().split('?')[0];
  if (normWs && normWs !== '/') {
    const wsFirstSeg = '/' + normWs.replace(/^\/+/, '').split('/')[0].toLowerCase();
    if (low === normWs.toLowerCase() || low === wsFirstSeg) {
      return {
        ok: false,
        path: '/panel',
        error: `adminPath "${trimmed}" bentrok dengan rute tunnel wsPath "${normWs}".`,
      };
    }
  }
  const normXhttp = String(xhttpPath || '/xhttp').trim().split('?')[0];
  if (normXhttp && normXhttp !== '/') {
    const xhttpFirstSeg = '/' + normXhttp.replace(/^\/+/, '').split('/')[0].toLowerCase();
    if (low === normXhttp.toLowerCase() || low === xhttpFirstSeg) {
      return {
        ok: false,
        path: '/panel',
        error: `adminPath "${trimmed}" bentrok dengan rute XHTTP "${normXhttp}".`,
      };
    }
  }
  return { ok: true, path: trimmed };
}

function validFragmentRange(value, min, max) {
  if (!/^\d+(-\d+)?$/.test(value)) return false;
  const [lo, hi = lo] = value.split('-').map(Number);
  return lo >= min && hi >= lo && hi <= max;
}

export function sanitizeSettings(patch = {}, current = DEFAULT_SETTINGS) {
  const safePatch = patch && typeof patch === 'object' ? patch : {};
  const rawCur = current && typeof current === 'object' ? current : {};
  const base = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (rawCur[k] !== undefined) base[k] = rawCur[k];
  }
  const next = { ...base, showSubInfoNodes: true };

  for (const boolKey of [
    'enableVless', 'enableVmess', 'enableTrojan', 'enableShadowsocks', 'enableWstunnel', 'enableGrpc', 'enableXhttp', 'killSwitch', 'enableHttpPorts', 'enableECH',
    'gamingPreset', 'gamingUdpOverTcp', 'gamingBypassMlbb', 'udpBypassDirect',
    'enableNAT64', 'enableTgProxy', 'enableFragment', 'enableNoise', 'bypassIran', 'bypassLAN',
    'bypassChina', 'bypassRussia', 'blockQuic', 'blockAds', 'blockAdult',
    'sanctionBypass', 'stealthMode', 'allowLegacyPressPass',
  ]) {
    if (typeof safePatch[boolKey] === 'boolean') next[boolKey] = safePatch[boolKey];
  }

  if (typeof safePatch.vmessSecurity === 'string' && ['auto', 'aes-128-gcm', 'chacha20-poly1305', 'none'].includes(safePatch.vmessSecurity)) {
    next.vmessSecurity = safePatch.vmessSecurity;
  }
  if (typeof safePatch.gamingRegion === 'string' && ['sg-jp', 'sg', 'jp', 'auto'].includes(safePatch.gamingRegion)) {
    next.gamingRegion = safePatch.gamingRegion;
  }
  if (typeof safePatch.gamingCloudfrontDomain === 'string') {
    next.gamingCloudfrontDomain = safePatch.gamingCloudfrontDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/[^a-z0-9.-]/g, '')
      .slice(0, 120);
  }
  if (safePatch.tcpKeepAliveIdle !== undefined) {
    const ka = Math.round(Number(safePatch.tcpKeepAliveIdle));
    next.tcpKeepAliveIdle = Number.isFinite(ka) && ka >= 15 && ka <= 300 ? ka : (next.gamingPreset ? 25 : 100);
  }

  if (typeof safePatch.tgProxySecret === 'string') {
    const cleanSec = safePatch.tgProxySecret.trim().toLowerCase();
    if (/^[0-9a-f]{32}$/.test(cleanSec)) {
      next.tgProxySecret = cleanSec;
    } else if (/^(?:dd|ee|ef)[0-9a-f]{32}$/.test(cleanSec)) {
      next.tgProxySecret = cleanSec.slice(-32);
    } else if (!cleanSec) {
      next.tgProxySecret = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    }
  }
  if (!/^[0-9a-f]{32}$/.test(String(next.tgProxySecret || ''))) {
    next.tgProxySecret = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  }

  if (typeof safePatch.tgProxyDomain === 'string') {
    next.tgProxyDomain = safePatch.tgProxyDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/[^a-z0-9.-]/g, '')
      .slice(0, 120);
  }

  if (typeof safePatch.wsPath === 'string') {
    let p = safePatch.wsPath.trim().split('?')[0] || '/';
    if (!p.startsWith('/')) p = '/' + p;
    next.wsPath = p.slice(0, 64);
  }

  if (typeof safePatch.ssMethod === 'string' && ['aes-128-gcm', 'none'].includes(safePatch.ssMethod)) {
    next.ssMethod = safePatch.ssMethod;
  }
  if (typeof safePatch.ssPath === 'string') {
    let p = safePatch.ssPath.trim().split('?')[0] || '/ss';
    if (!p.startsWith('/')) p = '/' + p;
    next.ssPath = p.replace(/\/+$/, '').slice(0, 48) || '/ss';
  }
  if (typeof safePatch.wstPath === 'string') {
    let p = safePatch.wstPath.trim().split('?')[0] || '/wst';
    if (!p.startsWith('/')) p = '/' + p;
    next.wstPath = p.replace(/\/+$/, '').slice(0, 48) || '/wst';
  }
  if (typeof safePatch.socksWsPath === 'string') {
    let p = safePatch.socksWsPath.trim().split('?')[0] || '/socks-ws';
    if (!p.startsWith('/')) p = '/' + p;
    next.socksWsPath = p.replace(/\/+$/, '').slice(0, 48) || '/socks-ws';
  }
  if (typeof safePatch.grpcServiceName === 'string') {
    const svc = safePatch.grpcServiceName.trim().replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48);
    next.grpcServiceName = svc || 'NightlinesTun';
  }
  if (typeof safePatch.dnsttDomain === 'string') {
    next.dnsttDomain = safePatch.dnsttDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '').replace(/[^a-z0-9.-]/g, '').slice(0, 120);
  }
  if (typeof safePatch.xhttpPath === 'string') {
    next.xhttpPath = normalizeXhttpPath(safePatch.xhttpPath);
  }
  if (typeof safePatch.xhttpMode === 'string' && ['auto', 'stream-one', 'packet-up'].includes(safePatch.xhttpMode)) {
    next.xhttpMode = safePatch.xhttpMode;
  }
  if (typeof safePatch.xhttpXmuxMaxConcurrency === 'string') {
    const v = safePatch.xhttpXmuxMaxConcurrency.trim();
    if (validFragmentRange(v, 1, 256)) next.xhttpXmuxMaxConcurrency = v;
  }
  if (typeof safePatch.xhttpXmuxHMaxRequestTimes === 'string') {
    const v = safePatch.xhttpXmuxHMaxRequestTimes.trim();
    if (validFragmentRange(v, 1, 10000)) next.xhttpXmuxHMaxRequestTimes = v;
  }
  if (typeof safePatch.xhttpXmuxHMaxReusableSecs === 'string') {
    const v = safePatch.xhttpXmuxHMaxReusableSecs.trim();
    if (validFragmentRange(v, 10, 86400)) next.xhttpXmuxHMaxReusableSecs = v;
  }
  if (typeof safePatch.xhttpDownloadHost === 'string') {
    next.xhttpDownloadHost = safePatch.xhttpDownloadHost
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/[^a-z0-9.:_-]/g, '')
      .slice(0, 120);
  }
  if (typeof safePatch.xhttpDownloadPath === 'string') {
    let dp = safePatch.xhttpDownloadPath.trim().split('?')[0];
    if (dp && !dp.startsWith('/')) dp = '/' + dp;
    next.xhttpDownloadPath = dp ? dp.replace(/\/+$/, '').slice(0, 64) : '';
  }

  if (typeof safePatch.echConfigList === 'string') {
    const rawEch = safePatch.echConfigList.trim();
    if (!rawEch) {
      next.echConfigList = '';
    } else if (rawEch.length <= 4096 && /^[A-Za-z0-9+/=._:+-]+$/.test(rawEch)) {
      next.echConfigList = rawEch;
    }
  }
  if (typeof safePatch.echQueryServer === 'string') {
    const rawQ = safePatch.echQueryServer.trim();
    try {
      const parsed = new URL(rawQ);
      if (parsed.protocol === 'https:') next.echQueryServer = parsed.toString().slice(0, 200);
    } catch {}
  }

  if (safePatch.earlyData !== undefined) {
    const ed = Number(safePatch.earlyData);
    next.earlyData = [0, 1024, 2048, 2560].includes(ed) ? ed : 2048;
  }

  if (Array.isArray(safePatch.tlsPorts)) {
    const ports = safePatch.tlsPorts.map(Number).filter((p) => ALLOWED_TLS_PORTS.includes(p));
    next.tlsPorts = ports.length ? [...new Set(ports)] : [443];
  }

  if (Array.isArray(safePatch.httpPorts)) {
    const ports = safePatch.httpPorts.map(Number).filter((p) => ALLOWED_HTTP_PORTS.includes(p));
    next.httpPorts = ports.length ? [...new Set(ports)] : [80];
  }

  if (typeof safePatch.fingerprint === 'string' && ALLOWED_FPS.includes(safePatch.fingerprint)) {
    next.fingerprint = safePatch.fingerprint;
  }
  if (typeof safePatch.alpn === 'string' && ALLOWED_ALPNS.includes(safePatch.alpn)) {
    next.alpn = safePatch.alpn;
  }

  for (const listKey of [
    'cleanIPs', 'customDomains', 'proxyIPs', 'nat64Prefixes',
    'customDirectDomains', 'customProxyDomains', 'customBlockDomains',
  ]) {
    if (safePatch[listKey] !== undefined) {
      next[listKey] = cleanStringList(safePatch[listKey], listKey==='cleanIPs'?4096:80);
    }
  }

  if (typeof safePatch.chainProxy === 'string') {
    next.chainProxy = safePatch.chainProxy.trim().slice(0, 2048);
  }
  if (safePatch.outboundDeployMode === 'standalone' || safePatch.outboundDeployMode === 'vps') {
    next.outboundDeployMode = safePatch.outboundDeployMode;
  } else if (typeof safePatch.chainProxy === 'string') {
    next.outboundDeployMode = next.chainProxy ? 'vps' : 'standalone';
  } else {
    next.outboundDeployMode =
      current?.outboundDeployMode === 'vps' ||
      (current?.outboundDeployMode !== 'standalone' && Boolean(String(next.chainProxy || '').trim()))
        ? 'vps'
        : 'standalone';
  }
  if (typeof safePatch.chainViaVpc === 'boolean') {
    next.chainViaVpc = safePatch.chainViaVpc;
  } else {
    next.chainViaVpc = Boolean(next.chainViaVpc);
  }
  if (typeof safePatch.chainVpcHost === 'string') {
    next.chainVpcHost = safePatch.chainVpcHost
      .trim()
      .replace(/^(?:socks4a?|socks5h?|socks|tcp|https?):\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/[^a-zA-Z0-9.:_\[\]-]/g, '')
      .slice(0, 255);
  } else {
    next.chainVpcHost = String(next.chainVpcHost || '').slice(0, 255);
  }
  if (next.outboundDeployMode === 'standalone') {
    next.chainProxy = '';
    next.chainViaVpc = false;
  }

  if (safePatch.externalVpsNodes !== undefined) {
    const parsedExternal = parseExternalVpsNodes(safePatch.externalVpsNodes);
    next.externalVpsNodes = parsedExternal.nodes.map((n) => n.uri);
  } else if (!Array.isArray(next.externalVpsNodes)) {
    next.externalVpsNodes = [];
  }

  if (typeof safePatch.quotaThrottleMode === 'string' && ['auto', 'off', 'force'].includes(safePatch.quotaThrottleMode)) {
    next.quotaThrottleMode = safePatch.quotaThrottleMode;
  } else if (!['auto', 'off', 'force'].includes(next.quotaThrottleMode)) {
    next.quotaThrottleMode = 'auto';
  }
  // Outbound Chain is ALWAYS Primary (Fail-Closed Anti-Leak), never in the fallback queue
  next.chainMode = 'primary';

  if (typeof safePatch.fragmentMode === 'string' && ['severe', 'tlshello', 'mild', 'custom'].includes(safePatch.fragmentMode)) {
    next.fragmentMode = safePatch.fragmentMode;
  }
  if (typeof safePatch.fragmentPackets === 'string') {
    const fp = safePatch.fragmentPackets.trim();
    if (fp === 'tlshello' || validFragmentRange(fp, 1, 65535)) next.fragmentPackets = fp;
  }
  if (typeof safePatch.fragmentLength === 'string') {
    const fl = safePatch.fragmentLength.trim();
    if (validFragmentRange(fl, 1, 16384)) next.fragmentLength = fl;
  }
  if (typeof safePatch.fragmentInterval === 'string') {
    const fi = safePatch.fragmentInterval.trim();
    if (validFragmentRange(fi, 0, 1000)) next.fragmentInterval = fi;
  }

  if (typeof safePatch.upstreamDoH === 'string') {
    const u = safePatch.upstreamDoH.trim();
    try {
      const parsed = new URL(u);
      if (parsed.protocol === 'https:') next.upstreamDoH = parsed.toString().slice(0, 200);
    } catch {}
  }
  if (typeof safePatch.remoteDnsMode === 'string' && ['private-doh', 'cloudflare', 'google', 'quad9'].includes(safePatch.remoteDnsMode)) {
    next.remoteDnsMode = safePatch.remoteDnsMode;
  }
  if (typeof safePatch.directDns === 'string' && safePatch.directDns.trim()) {
    next.directDns = safePatch.directDns.trim().slice(0, 64);
  }
  if (safePatch.dohDailyLimitPerToken !== undefined) {
    const dl = Math.round(Number(safePatch.dohDailyLimitPerToken));
    if (Number.isFinite(dl)) next.dohDailyLimitPerToken = Math.max(50, Math.min(10000, dl));
  }

  if (safePatch.subUpdateHours !== undefined) {
    next.subUpdateHours = Math.max(1, Math.min(72, Number(safePatch.subUpdateHours) || 6));
  }

  if (typeof safePatch.rootMode === 'string' && ['panel', 'gazette', 'fallback'].includes(safePatch.rootMode)) {
    next.rootMode = safePatch.rootMode;
  }
  if (typeof safePatch.fallbackDomain === 'string') {
    next.fallbackDomain = safePatch.fallbackDomain
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/[^a-zA-Z0-9.:_-]/g, '')
      .slice(0, 120);
  }
  if (typeof safePatch.adminPath === 'string') {
    const check = validateAdminPath(safePatch.adminPath, next.wsPath, next.xhttpPath);
    if (check.ok) next.adminPath = check.path;
  }
  if (!validateAdminPath(next.adminPath, next.wsPath, next.xhttpPath).ok) {
    next.adminPath = '/panel';
  }

  return next;
}

export function normalizeUser(raw = {}, trustExistingHash = false) {
  const safe = raw && typeof raw === 'object' ? raw : {};
  const now = Date.now();
  const uuid = isValidUUID(safe.uuid) ? String(safe.uuid).trim().toLowerCase() : randomUUID();
  const rawPass = String(safe.trojanPassword || '').trim();
  const trojanPassword = rawPass || randomPassword(14);
  const trojanHash =
    trustExistingHash && rawPass && typeof safe.trojanHash === 'string' && /^[0-9a-f]{56}$/.test(safe.trojanHash)
      ? safe.trojanHash
      : sha224Hex(trojanPassword);

  const subToken = String(safe.subToken || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || randomStrongToken(24);
  const expiryDays = Math.max(0, Number.isFinite(Number(safe.expiryDays)) ? Number(safe.expiryDays) : 0);
  const startOnFirstUse = Boolean(safe.startOnFirstUse);
  let expiresAt = Math.max(0, Number.isFinite(Number(safe.expiresAt)) ? Number(safe.expiresAt) : 0);

  if (expiryDays > 0 && !startOnFirstUse && !expiresAt) {
    expiresAt = now + expiryDays * 86_400_000;
  } else if (expiryDays === 0 && safe.clearExpiry) {
    expiresAt = 0;
  }

  const safeNum = (v) => Math.max(0, Number.isFinite(Number(v)) ? Number(v) : 0);
  const revoked = Boolean(safe.revoked);
  const revokedAt = revoked ? (safeNum(safe.revokedAt) || now) : 0;
  let pressPass = null;
  if (!revoked && safe.pressPass && typeof safe.pressPass === 'object') {
    const ppHash = String(safe.pressPass.hash || '').trim().toLowerCase();
    const ppExp = safeNum(safe.pressPass.expiresAt);
    if (/^[0-9a-f]{64}$/.test(ppHash) && ppExp > 0) {
      const ppNonce = String(safe.pressPass.useNonce || '').trim().slice(0, 32);
      pressPass = {
        hash: ppHash,
        issuedAt: safeNum(safe.pressPass.issuedAt) || now,
        expiresAt: ppExp,
        maxUses: Math.max(1, Math.min(5, Math.round(Number(safe.pressPass.maxUses) || 1))),
        uses: safeNum(safe.pressPass.uses),
        ...(ppNonce ? { useNonce: ppNonce } : {}),
      };
    }
  }

  return {
    id: String(safe.id || '').trim() || `u_${randomToken(10)}`,
    name: String(safe.name || '').trim().slice(0, 48) || 'Pengguna 1',
    note: String(safe.note || '').trim().slice(0, 160),
    enabled: revoked ? false : safe.enabled !== false,
    revoked,
    revokedAt,
    uuid,
    trojanPassword,
    trojanHash,
    subToken,
    pressPass,
    trafficLimitGB: safeNum(safe.trafficLimitGB),
    usedUpBytes: safeNum(safe.usedUpBytes),
    usedDownBytes: safeNum(safe.usedDownBytes),
    connections: safeNum(safe.connections),
    expiryDays,
    expiresAt,
    startOnFirstUse,
    firstConnectedAt: safeNum(safe.firstConnectedAt),
    lastSeenAt: safeNum(safe.lastSeenAt),
    createdAt: safeNum(safe.createdAt) || now,
  };
}

export function evaluateUserStatus(user, now = Date.now()) {
  if (!user || typeof user !== 'object') {
    return {
      ok: false,
      status: 'paused',
      usedUpBytes: 0,
      usedDownBytes: 0,
      usedBytes: 0,
      limitBytes: 0,
      connections: 0,
      lastSeenAt: 0,
      firstConnectedAt: 0,
      effectiveExpiresAt: 0,
      remainingDays: 0,
    };
  }

  const pend = pendingUsage.get(user.id);
  const usedUp = (user.usedUpBytes || 0) + (pend ? pend.up : 0);
  const usedDown = (user.usedDownBytes || 0) + (pend ? pend.down : 0);
  const usedBytes = usedUp + usedDown;
  const limitBytes = user.trafficLimitGB > 0 ? Math.round(user.trafficLimitGB * 1073741824) : 0;
  const firstConn = user.firstConnectedAt || (pend ? pend.firstSeen : 0) || 0;

  let effectiveExpiresAt = user.expiresAt || 0;
  if (user.startOnFirstUse && user.expiryDays > 0) {
    effectiveExpiresAt = firstConn > 0 ? firstConn + user.expiryDays * 86_400_000 : 0;
  }

  let status = 'active';
  if (user.revoked) status = 'revoked';
  else if (!user.enabled) status = 'paused';
  else if (effectiveExpiresAt > 0 && now > effectiveExpiresAt) status = 'expired';
  else if (limitBytes > 0 && usedBytes >= limitBytes) status = 'quota';

  const remainingDays = effectiveExpiresAt > 0
    ? Math.max(0, Math.ceil((effectiveExpiresAt - now) / 86_400_000))
    : (user.startOnFirstUse && user.expiryDays > 0 ? user.expiryDays : null);

  return {
    ok: status === 'active',
    status,
    usedUpBytes: usedUp,
    usedDownBytes: usedDown,
    usedBytes,
    limitBytes,
    connections: (user.connections || 0) + (pend ? pend.conns : 0),
    lastSeenAt: Math.max(user.lastSeenAt || 0, pend ? pend.lastSeen : 0),
    firstConnectedAt: firstConn,
    effectiveExpiresAt,
    remainingDays,
  };
}

export function enrichUserView(user, now = Date.now()) {
  const st = evaluateUserStatus(user, now);
  return {
    ...(user || {}),
    revoked: Boolean(user?.revoked),
    revokedAt: Number(user?.revokedAt) || 0,
    usedUpBytes: st.usedUpBytes,
    usedDownBytes: st.usedDownBytes,
    usedBytes: st.usedBytes,
    limitBytes: st.limitBytes,
    connections: st.connections,
    lastSeenAt: st.lastSeenAt,
    firstConnectedAt: st.firstConnectedAt,
    effectiveExpiresAt: st.effectiveExpiresAt,
    remainingDays: st.remainingDays,
    status: st.status,
  };
}

function buildEnvFallbackState(env, kvInfo, kvError = '') {
  const hasRealKV = Boolean(kvInfo && !kvInfo.isMemory);
  const envUuid = String(env?.uuid || env?.UUID || '').trim();
  const validEnvUuid = isValidUUID(envUuid) ? envUuid.toLowerCase() : '';
  const proxyRaw = String(env?.PROXYIP || env?.PROXY_IP || '').trim();
  const trojanPass = String(env?.TROJAN_PASSWORD || env?.TR_PASS || '').trim() || (validEnvUuid ? validEnvUuid.slice(0, 14) : '');
  const tgSecretEnv = String(env?.TG_SECRET || '').trim().toLowerCase();
  const deterministicTgSecret = /^[0-9a-f]{32}$/.test(tgSecretEnv)
    ? tgSecretEnv
    : sha224Hex(`nl-tg-stateless:${validEnvUuid || 'nightlines'}`).slice(0, 32);

  const settings = sanitizeSettings({
    proxyIPs: proxyRaw ? proxyRaw.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_SETTINGS.proxyIPs,
    tgProxySecret: deterministicTgSecret,
  });

  const users = validEnvUuid
    ? [
        normalizeUser({
          id: 'u_env',
          name: 'Primary (ENV)',
          uuid: validEnvUuid,
          trojanPassword: trojanPass,
          subToken: validEnvUuid,
        }),
      ]
    : [];

  return {
    mode: hasRealKV ? 'uninitialized' : 'stateless',
    kvBound: hasRealKV,
    kvName: kvInfo ? kvInfo.name : 'MEMORY',
    memoryFallback: !hasRealKV,
    storageStatus: hasRealKV ? (kvError ? 'kv-read-error' : 'kv-uninitialized') : 'memory-fallback',
    kvError: kvError || null,
    initialized: !hasRealKV && Boolean(validEnvUuid),
    envUuid: validEnvUuid || null,
    auth: null,
    settings,
    users,
    logs: [],
  };
}

function splitStateDocument(doc) {
  const userCounters = {};
  const staticUsers = (Array.isArray(doc.users) ? doc.users : []).map((u) => {
    const id = u.id;
    userCounters[id] = {
      usedUpBytes: Number(u.usedUpBytes) || 0,
      usedDownBytes: Number(u.usedDownBytes) || 0,
      connections: Number(u.connections) || 0,
      firstConnectedAt: Number(u.firstConnectedAt) || 0,
      lastSeenAt: Number(u.lastSeenAt) || 0,
    };
    const {
      usedUpBytes: _usedUpBytes,
      usedDownBytes: _usedDownBytes,
      connections: _connections,
      firstConnectedAt: _firstConnectedAt,
      lastSeenAt: _lastSeenAt,
      ...staticFields
    } = u;
    return staticFields;
  });

  const configDoc = {
    version: doc.version || 3,
    revision: Number(doc.revision) || 0,
    configRevision: Number(doc.configRevision) || 0,
    updatedAt: Number(doc.updatedAt) || 0,
    auth: doc.auth,
    cfApi: doc.cfApi || {},
    settings: doc.settings || {},
    users: staticUsers,
  };

  const countersDoc = {
    version: 3,
    revision: Number(doc.revision) || 0,
    configRevision: Number(doc.configRevision) || 0,
    updatedAt: Number(doc.updatedAt) || 0,
    writeStats: doc.writeStats || {},
    usageHistory: doc.usageHistory || {},
    usageActors: doc.usageActors || {},
    logs: Array.isArray(doc.logs) ? doc.logs.slice(0, 40) : [],
    userCounters,
  };

  return { configDoc, countersDoc };
}

function mergeStateAndCounters(configRaw, countersRaw) {
  if (!configRaw || typeof configRaw !== 'object') return null;
  if (!countersRaw || typeof countersRaw !== 'object') return configRaw;
  const ucMap = countersRaw.userCounters && typeof countersRaw.userCounters === 'object' ? countersRaw.userCounters : null;
  const users = Array.isArray(configRaw.users)
    ? configRaw.users.map((u) => {
        const c = ucMap && u && u.id ? ucMap[u.id] : null;
        if (!c || typeof c !== 'object') return u;
        return {
          ...u,
          usedUpBytes: Number(c.usedUpBytes) || 0,
          usedDownBytes: Number(c.usedDownBytes) || 0,
          connections: Number(c.connections) || 0,
          firstConnectedAt: Number(c.firstConnectedAt) || 0,
          lastSeenAt: Number(c.lastSeenAt) || 0,
        };
      })
    : [];
  return {
    ...configRaw,
    revision: Math.max(Number(configRaw.revision) || 0, Number(countersRaw.revision) || 0),
    configRevision: Math.max(Number(configRaw.configRevision) || 0, Number(countersRaw.configRevision) || 0),
    updatedAt: Math.max(Number(configRaw.updatedAt) || 0, Number(countersRaw.updatedAt) || 0),
    users,
    writeStats: countersRaw.writeStats || configRaw.writeStats || {},
    usageHistory: countersRaw.usageHistory || configRaw.usageHistory || {},
    usageActors: countersRaw.usageActors || configRaw.usageActors || {},
    logs: Array.isArray(countersRaw.logs) ? countersRaw.logs : (Array.isArray(configRaw.logs) ? configRaw.logs : []),
  };
}

async function readKvState(kvBinding, { useCacheTtl = true, minConfigRev = 0 } = {}) {
  const configOpts = useCacheTtl ? { type: 'text', cacheTtl: KV_CONFIG_CACHE_TTL_SEC } : 'text';
  const [configText, countersText] = await Promise.all([
    kvBinding.get(STATE_KEY, configOpts),
    kvBinding.get(COUNTERS_KEY, 'text'),
  ]);
  let configRaw = safeJsonParse(configText, null);
  const countersRaw = safeJsonParse(countersText, null);

  const countersRev = Number(countersRaw?.configRevision) || 0;
  const targetRev = Math.max(countersRev, Number(minConfigRev) || 0);
  const configRev = Number(configRaw?.configRevision) || 0;

  if (targetRev > 0 && (!configRaw || configRev < targetRev)) {
    const revText = await kvBinding.get(
      `${STATE_KEY}:r${targetRev}`,
      useCacheTtl ? { type: 'text', cacheTtl: KV_CONFIG_CACHE_TTL_SEC } : 'text'
    );
    const revRaw = safeJsonParse(revText, null);
    if (revRaw && Number(revRaw.configRevision) >= targetRev) {
      configRaw = revRaw;
    } else if (useCacheTtl) {
      const freshText = await kvBinding.get(STATE_KEY, 'text');
      const freshRaw = safeJsonParse(freshText, null);
      if (freshRaw && (!configRaw || Number(freshRaw.configRevision || 0) >= configRev)) {
        configRaw = freshRaw;
      }
    }
  }

  if (!configRaw) return { raw: null, hadSplitCounters: Boolean(countersRaw) };
  return {
    raw: mergeStateAndCounters(configRaw, countersRaw),
    hadSplitCounters: Boolean(countersRaw),
  };
}

export async function loadRuntimeState(env, forceRefresh = false) {
  const kvInfo = findKV(env);
  if (!kvInfo || kvInfo.isMemory) {
    return Object.assign(buildEnvFallbackState(env, kvInfo), { storage: storageDiagnostics(env) });
  }

  const binding = env?.NL_COORDINATOR || kvInfo.binding;
  if (memCacheBinding !== binding) {
    memCache = null;
    memCacheAt = 0;
    lastKnownConfigRev = 0;
    memCacheBinding = binding;
  }
  const now = Date.now();
  if (!forceRefresh && memCache && now - memCacheAt < CACHE_TTL_MS) {
    return Object.assign(await exposed(memCache, env), { storage: storageDiagnostics(env) });
  }

  let raw = null;
  try {
    if (hasCoordinator(env)) {
      const response = await coordinatorCall(env, '/read', {});
      raw = response.document;
      if (!raw) {
        const seed = (await readKvState(kvInfo.binding, { useCacheTtl: false })).raw;
        if (seed?.auth) raw = (await coordinatorCall(env, '/read', { seed })).document;
      }
    } else {
      raw = (await readKvState(kvInfo.binding, { useCacheTtl: !forceRefresh, minConfigRev: lastKnownConfigRev })).raw;
    }
  } catch (err) {
    const errMsg = err?.message ? String(err.message) : String(err);
    diagnostics.failures++;
    diagnostics.lastError = errMsg.slice(0, 240);
    if (hasCoordinator(env)) throw err;
    if (memCache) return Object.assign(await exposed(memCache, env), { kvError: errMsg, storage: storageDiagnostics(env) });
    return Object.assign(buildEnvFallbackState(env, kvInfo, errMsg), { storage: storageDiagnostics(env) });
  }

  if (!raw || typeof raw !== 'object' || !raw.auth || typeof raw.auth !== 'object') {
    const fallback = buildEnvFallbackState(env, kvInfo);
    memCache = fallback;
    memCacheAt = now;
    lastKnownConfigRev = 0;
    return Object.assign(await exposed(fallback, env), { storage: storageDiagnostics(env) });
  }

  const rawSettings = raw.settings && typeof raw.settings === 'object' ? { ...raw.settings } : {};
  if (!rawSettings.tgProxySecret) {
    rawSettings.tgProxySecret = sha224Hex(`nl-tg-kv:${raw.auth.secret || 'nightlines'}`).slice(0, 32);
  }
  if ((Number(raw.version) || 2) < 3) {
    if (!Array.isArray(rawSettings.proxyIPs) || rawSettings.proxyIPs.length === 0) {
      rawSettings.proxyIPs = [...DEFAULT_PROXY_IPS];
    }
    if (!rawSettings.enableNAT64) {
      rawSettings.enableNAT64 = true;
    }
    if (!Array.isArray(rawSettings.nat64Prefixes) || rawSettings.nat64Prefixes.includes('64:ff9b::')) {
      rawSettings.nat64Prefixes = [...DEFAULT_NAT64_PREFIXES];
    }
  }

  const rawCfApi = raw.cfApi && typeof raw.cfApi === 'object' ? raw.cfApi : {};
  // Decrypt the at-rest token (fail-closed: undecryptable -> '' so the operator
  // re-enters it in the panel). Legacy plaintext tokens pass through and are
  // encrypted on the next save.
  let cfApiToken = String(rawCfApi.token || '').trim();
  if (isEncryptedCfApiToken(cfApiToken)) {
    try {
      const keyBytes = await resolveCfApiKeyBytes(env, raw.auth?.secret);
      cfApiToken = keyBytes ? await decryptCfApiToken(cfApiToken, keyBytes) : '';
    } catch (err) {
      diagnostics.lastError = String(err?.message || err).slice(0, 240);
      cfApiToken = '';
    }
  }
  const cfApi = {
    token: cfApiToken,
    accountId: String(rawCfApi.accountId || '').trim(),
    accountName: String(rawCfApi.accountName || '').trim(),
    scriptName: String(rawCfApi.scriptName || '').trim(),
    dailyLimit: Math.max(1000, Number(rawCfApi.dailyLimit) || 100000),
    canEditWorkers: Boolean(rawCfApi.canEditWorkers),
    updatedAt: Number(rawCfApi.updatedAt) || 0,
  };

  const state = {
    mode: 'kv',
    revision: Number(raw.revision) || 0,
    configRevision: Number(raw.configRevision) || 0,
    usageHistory: raw.usageHistory || {},
    writeStats: raw.writeStats || {},
    kvBound: true,
    kvName: kvInfo.name,
    memoryFallback: false,
    storageStatus: 'kv',
    initialized: true,
    envUuid: null,
    auth: raw.auth,
    cfApi,
    settings: sanitizeSettings(rawSettings, DEFAULT_SETTINGS),
    users: Array.isArray(raw.users) ? raw.users.map((u) => normalizeUser(u, true)) : [],
    logs: Array.isArray(raw.logs) ? raw.logs.slice(0, 40) : [],
  };

  memCache = state;
  memCacheAt = now;
  lastKnownConfigRev = Math.max(lastKnownConfigRev, state.configRevision);
  return Object.assign(await exposed(state, env, String(rawCfApi.token || '')),{storage:storageDiagnostics(env)});
}

export function clearPendingUsage(userId) {
  if (!userId) return;
  const pend = pendingUsage.get(userId);
  if (pend) {
    pendingBytesTotal = Math.max(0, pendingBytesTotal - (pend.up || 0) - (pend.down || 0));
    pendingUsage.delete(userId);
  }
}

export async function saveRuntimeState(env, nextState) {
  const work = async () => {
    const kvInfo = findKV(env);
    if (!kvInfo || kvInfo.isMemory) {
      throw new Error(
        'No persistent Cloudflare KV namespace is bound (active fallback: MEMORY). Bind a KV namespace named "KV" in Worker Settings -> Bindings.'
      );
    }
    const events = pendingSnapshot();
    const cfKeyBytes = await resolveCfApiKeyBytes(env, nextState.auth?.secret).catch(() => null);
    const wanted = await documentOf(nextState, cfKeyBytes);
    // Preserve an unreadable stored token: if the in-memory token is empty
    // but the stored token is a ciphertext that does not decrypt with the
    // current key, do not let this save destroy it (the operator may restore
    // the right env key later and recover it). A deliberate clear — stored
    // token decrypts fine under the current key — is NOT preserved.
    const baseForSave = bases.get(nextState) || null;
    const baseTok = baseForSave?.cfApi && typeof baseForSave.cfApi.token === 'string' ? baseForSave.cfApi.token : '';
    if (!wanted.cfApi.token && isEncryptedCfApiToken(baseTok)) {
      let readable = false;
      try {
        if (cfKeyBytes) { await decryptCfApiToken(baseTok, cfKeyBytes); readable = true; }
      } catch { readable = false; }
      if (!readable) wanted.cfApi = { ...wanted.cfApi, token: baseTok };
    }
    wanted.users = wanted.users.map((u) => normalizeUser(u));
    wanted.settings = sanitizeSettings(wanted.settings, DEFAULT_SETTINGS);
    let doc;
    try {
      if (hasCoordinator(env)) {
        doc = (await coordinatorCall(env, '/commit', { base: bases.get(nextState) || null, wanted, events })).document;
      } else {
        const { raw: current, hadSplitCounters } = await readKvState(kvInfo.binding, {
          useCacheTtl: false,
          minConfigRev: lastKnownConfigRev,
        });
        doc = mergeCommit(current, bases.get(nextState) || null, wanted, events);
        const { configDoc, countersDoc } = splitStateDocument(doc);
        const configChanged =
          !current?.auth ||
          !hadSplitCounters ||
          Number(doc.configRevision || 0) !== Number(current.configRevision || 0);
        if (configChanged) {
          const configJson = JSON.stringify(configDoc);
          const writes = [
            kvInfo.binding.put(STATE_KEY, configJson),
            kvInfo.binding.put(COUNTERS_KEY, JSON.stringify(countersDoc)),
          ];
          if (Number(doc.configRevision) > 0) {
            writes.push(
              kvInfo.binding.put(`${STATE_KEY}:r${doc.configRevision}`, configJson, {
                expirationTtl: KV_CONFIG_REV_TTL_SEC,
              })
            );
          }
          await Promise.all(writes);
        } else {
          await kvInfo.binding.put(COUNTERS_KEY, JSON.stringify(countersDoc));
        }
      }
      acknowledge(events);
      diagnostics.writes++;
      diagnostics.lastWriteAt = Date.now();
      diagnostics.lastError = '';
    } catch (err) {
      diagnostics.failures++;
      diagnostics.lastError = String(err?.message || err).slice(0, 240);
      memCacheAt = 0;
      throw err;
    }
    // The merged document carries the at-rest (encrypted) token; the
    // in-memory state returned to callers (and cached in memCache) must hold
    // the plaintext token. Fail-closed on undecryptable tokens.
    let hydratedCfApi = doc.cfApi || {};
    const hydratedTok = typeof hydratedCfApi.token === 'string' ? hydratedCfApi.token : '';
    if (isEncryptedCfApiToken(hydratedTok)) {
      try {
        const pt = cfKeyBytes ? await decryptCfApiToken(hydratedTok, cfKeyBytes) : '';
        hydratedCfApi = { ...hydratedCfApi, token: pt };
      } catch {
        hydratedCfApi = { ...hydratedCfApi, token: '' };
      }
    }
    const hydrated = {
      mode: 'kv',
      usageHistory: doc.usageHistory || {},
      writeStats: doc.writeStats || {},
      revision: doc.revision,
      configRevision: doc.configRevision,
      kvBound: true,
      kvName: kvInfo.name,
      memoryFallback: false,
      storageStatus: 'kv',
      initialized: true,
      envUuid: null,
      auth: doc.auth,
      cfApi: hydratedCfApi,
      settings: doc.settings,
      users: doc.users,
      logs: doc.logs,
    };
    memCache = hydrated;
    memCacheBinding = env.NL_COORDINATOR || kvInfo.binding;
    memCacheAt = Date.now();
    lastKnownConfigRev = Math.max(lastKnownConfigRev, Number(doc.configRevision) || 0);
    return Object.assign(await exposed(hydrated, env), { storage: storageDiagnostics(env) });
  };
  const result = saveTail.then(work, work);
  saveTail = result.catch(() => {});
  return result;
}

export async function initializePanelState(env, { password, firstUserName, preferredUuid, settings: initialOverrides } = {}) {
  const pwRecord = await hashPassword(password);
  const secretBytes = crypto.getRandomValues(new Uint8Array(32));
  const envUuid = String(env?.uuid || env?.UUID || '').trim();
  const initialUuid = isValidUUID(preferredUuid)
    ? String(preferredUuid).toLowerCase()
    : (isValidUUID(envUuid) ? envUuid.toLowerCase() : randomUUID());

  const firstUser = normalizeUser({
    name: firstUserName || 'Admin Utama',
    note: 'Akun default admin',
    uuid: initialUuid,
    trojanPassword: randomPassword(14),
    subToken: randomStrongToken(24),
  });

  const proxyRaw = String(env?.PROXYIP || env?.PROXY_IP || '').trim();
  const initialSettings = sanitizeSettings({
    proxyIPs: proxyRaw ? proxyRaw.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_SETTINGS.proxyIPs,
    ...(initialOverrides && typeof initialOverrides==='object' ? initialOverrides : {}),
  });

  return saveRuntimeState(env, {
    auth: {
      ...pwRecord,
      secret: bytesToHex(secretBytes),
      ver: 1,
      createdAt: Date.now(),
    },
    settings: initialSettings,
    users: [firstUser],
    logs: [{ ts: Date.now(), event: 'setup', detail: 'Inisialisasi awal panel NIGHTLINES selesai' }],
  });
}

export function appendLog(state, event, detail = '') {
  if (!state || typeof state !== 'object') return;
  const safeDetail = String(detail || '')
    .replace(/\/(sub\/pass|sub|dns-query)\/[A-Za-z0-9_-]{8,}/g, '/$1/[redacted]')
    .slice(0, 140);
  const entry = { ts: Date.now(), event: String(event || 'info'), detail: safeDetail };
  state.logs = [entry, ...(Array.isArray(state.logs) ? state.logs : [])].slice(0, 40);
}

export function recordTraffic(env, ctx, user, upBytes, downBytes) {
  try {
    if (!user || !user.id) return;
    if (pendingUsage.size >= MAX_MAP_SIZE && !pendingUsage.has(user.id)) {
      const oldestKey = pendingUsage.keys().next().value;
      if (oldestKey) { diagnostics.lastError='Pending usage buffer full; refusing a new counter.'; return; }
    }

    const now = Date.now();
    const prev = pendingUsage.get(user.id) || {
      up: 0,
      down: 0,
      conns: 0,
      firstSeen: now,
      lastSeen: now,
      events: [],
    };
    const safeUp = Math.max(0, Number(upBytes) || 0);
    const safeDown = Math.max(0, Number(downBytes) || 0);
    if(!usageActor)usageActor=crypto.randomUUID();
    prev.events=prev.events||[];prev.events.push({actor:usageActor,seq:++usageSeq,userId:user.id,up:safeUp,down:safeDown,conns:1,at:now});
    prev.up += safeUp;
    prev.down += safeDown;
    prev.conns += 1;
    prev.lastSeen = now;
    pendingUsage.set(user.id, prev);
    pendingBytesTotal += safeUp + safeDown;

    const kvInfo = findKV(env);
    if (!kvInfo || kvInfo.isMemory || !memCache || !memCache.initialized) return;

    const interval=storageDiagnostics(env).flushIntervalMs;
    const pendingConns=[...pendingUsage.values()].reduce((n,r)=>n+(r.conns||0),0);
    const hasSignificantTraffic=pendingBytesTotal>=MIN_FLUSH_BYTES||pendingConns>=MIN_FLUSH_CONNS;
    const shouldFlush=hasCoordinator(env)||(now-lastUsageFlushAt>=interval&&(hasSignificantTraffic||now-lastUsageFlushAt>=interval*2));

    if (shouldFlush && ctx && typeof ctx.waitUntil === 'function') {
      lastUsageFlushAt = now;
      const bgPromise = (async () => {
        try {
          const fresh = await loadRuntimeState(env, true);
          if (fresh && fresh.mode === 'kv') {
            await saveRuntimeState(env, fresh);
          }
        } catch {}
      })();
      try {
        ctx.waitUntil(bgPromise);
      } catch {}
    }
  } catch {}
}

function pruneLoginAttempts(now) {
  if (loginAttempts.size < MAX_MAP_SIZE) return;
  for (const [k, rec] of loginAttempts.entries()) {
    if (now - rec.lastAt > 600_000 && (!rec.blockedUntil || now > rec.blockedUntil)) {
      loginAttempts.delete(k);
    }
    if (loginAttempts.size < MAX_MAP_SIZE / 2) break;
  }
  if (loginAttempts.size >= MAX_MAP_SIZE) {
    const first = loginAttempts.keys().next().value;
    if (first) loginAttempts.delete(first);
  }
}

export function checkLoginRateLimit(ip) {
  const key = String(ip || 'unknown');
  const rec = loginAttempts.get(key);
  if (!rec) return { allowed: true };
  const now = Date.now();
  if (rec.blockedUntil && now < rec.blockedUntil) {
    const retrySec = Math.max(1, Math.ceil((rec.blockedUntil - now) / 1000));
    return { allowed: false, retrySec };
  }
  return { allowed: true };
}

export function recordLoginFailure(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  pruneLoginAttempts(now);
  const rec = loginAttempts.get(key) || { fails: 0, lastAt: 0, blockedUntil: 0 };
  if (now - rec.lastAt > 600_000) rec.fails = 0;
  rec.fails += 1;
  rec.lastAt = now;
  if (rec.fails >= 6) {
    rec.blockedUntil = now + 600_000;
  }
  loginAttempts.set(key, rec);
}

export function clearLoginFailures(ip) {
  loginAttempts.delete(String(ip || 'unknown'));
}

export function clearBucketRateLimits() {
  bucketAttempts.clear();
}

function checkInMemoryBucketRateLimit(cleanBucket, ip, retrySec = 60) {
  const now = Date.now();
  const rateKey = `${cleanBucket}:${sha224Hex(String(ip || 'unknown')).slice(0, 24)}`;
  if (bucketAttempts.size >= MAX_MAP_SIZE && !bucketAttempts.has(rateKey)) {
    for (const [k, v] of bucketAttempts.entries()) {
      if (now - v.windowStart >= BUCKET_RATE_WINDOW_MS) bucketAttempts.delete(k);
      if (bucketAttempts.size < MAX_MAP_SIZE / 2) break;
    }
    if (bucketAttempts.size >= MAX_MAP_SIZE) {
      const oldest = bucketAttempts.keys().next().value;
      if (oldest !== undefined) bucketAttempts.delete(oldest);
    }
  }
  const prev = bucketAttempts.get(rateKey);
  if (!prev || now - prev.windowStart >= BUCKET_RATE_WINDOW_MS) {
    bucketAttempts.set(rateKey, { windowStart: now, count: 1 });
    return { allowed: true, source: 'memory_bucket' };
  }
  prev.count += 1;
  bucketAttempts.set(rateKey, prev);
  if (prev.count > BUCKET_RATE_MAX) {
    const waitSec = Math.max(1, Math.ceil((prev.windowStart + BUCKET_RATE_WINDOW_MS - now) / 1000));
    return { allowed: false, retrySec: Math.max(1, Math.min(retrySec, waitSec)), source: 'memory_bucket' };
  }
  return { allowed: true, source: 'memory_bucket' };
}

export async function checkNativeRateLimit(env, bucket, ip, retrySec = 60) {
  const cleanBucket = String(bucket || 'req').replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || 'req';
  if (hasRateLimiter(env)) {
    try {
      const rateKey = `${cleanBucket}:${sha224Hex(String(ip || 'unknown')).slice(0, 24)}`;
      const outcome = await env.RATE_LIMITER.limit({ key: rateKey });
      if (outcome && outcome.success === false) {
        return { allowed: false, retrySec, source: 'rate_limiter' };
      }
      return { allowed: true, source: 'rate_limiter' };
    } catch {
      /* Fail-safe: fall back to isolate memory rate limiter if native binding throws */
      if (cleanBucket === 'login') {
        const fallback = checkLoginRateLimit(ip);
        return { ...fallback, source: 'memory' };
      }
      return checkInMemoryBucketRateLimit(cleanBucket, ip, retrySec);
    }
  }
  if (cleanBucket === 'login') {
    const fallback = checkLoginRateLimit(ip);
    return { ...fallback, source: 'memory' };
  }
  return checkInMemoryBucketRateLimit(cleanBucket, ip, retrySec);
}

export async function checkNativeLoginRateLimit(env, ip) {
  return checkNativeRateLimit(env, 'login', ip, 60);
}
