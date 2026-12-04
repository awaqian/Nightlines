/**
 * Quota Guard, Subscription Auto-Throttle, Telegram Alerting & Scheduled ProxyIP Maintenance.
 *
 * Designed strictly for Cloudflare Free Plan hygiene:
 *   - Zero KV writes on scheduled ticks (uses negative edge/isolate cache + NL_ANALYTICS).
 *   - Telegram alerts are rate-limited to at most once per 12h per isolate and read credentials only from env secrets.
 *   - Auto-throttle relaxes client `url-test` intervals from 5m/6m to 15m when daily quota crosses 80%.
 */

import { markOutboundRouteDead, probeOutboundEndpoint } from './protocols.js';

export const QUOTA_WARN_RATIO = 0.80;
export const QUOTA_CRITICAL_RATIO = 0.95;
export const QUOTA_THROTTLED_URLTEST_SEC = 900; // 15m
export const ALERT_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const MAX_SCHEDULED_PROBES = 8;

let lastAlertSentAt = 0;
let lastAlertLevel = 'ok';
let lastQuotaSnapshot = { level: 'ok', ratio: 0, requestsToday: 0, dailyLimit: 100000, updatedAt: 0 };

export function resetQuotaGuardRuntime() {
  lastAlertSentAt = 0;
  lastAlertLevel = 'ok';
  lastQuotaSnapshot = { level: 'ok', ratio: 0, requestsToday: 0, dailyLimit: 100000, updatedAt: 0 };
}

export function getQuotaGuardSnapshot() {
  return { ...lastQuotaSnapshot };
}

/**
 * Evaluates current Cloudflare daily request pressure and determines whether auto-throttle should engage.
 */
export function evaluateQuotaPressure(usage = {}, settings = {}) {
  const dailyLimit = Math.max(1000, Number(usage.dailyLimit || settings.cfDailyLimit || 100000));
  const requestsToday = Math.max(0, Number(usage.usedToday ?? usage.requestsToday ?? usage.todayRequests ?? usage.requests ?? 0));
  const ratio = Number((requestsToday / dailyLimit).toFixed(4));
  const mode = ['auto', 'off', 'force'].includes(settings.quotaThrottleMode)
    ? settings.quotaThrottleMode
    : 'auto';

  let level = 'ok';
  if (ratio >= QUOTA_CRITICAL_RATIO) level = 'critical';
  else if (ratio >= QUOTA_WARN_RATIO) level = 'warn';

  const throttleActive = mode === 'force' || (mode === 'auto' && level !== 'ok');
  const recommendedUrlTestSec = throttleActive
    ? QUOTA_THROTTLED_URLTEST_SEC
    : settings.gamingPreset
      ? 300
      : 360;

  lastQuotaSnapshot = {
    level,
    ratio,
    requestsToday,
    dailyLimit,
    throttleActive,
    recommendedUrlTestSec,
    updatedAt: Date.now(),
  };

  return {
    ...lastQuotaSnapshot,
    shouldAlert: level === 'warn' || level === 'critical',
  };
}

/**
 * Resolves the effective url-test interval (in seconds) for Clash/Sing-box exports.
 */
export function resolveUrlTestIntervalSec(settings = {}) {
  const mode = settings.quotaThrottleMode || 'auto';
  if (mode === 'force') return QUOTA_THROTTLED_URLTEST_SEC;
  if (mode === 'auto' && (settings.quotaThrottleActive === true || lastQuotaSnapshot.throttleActive === true)) {
    return QUOTA_THROTTLED_URLTEST_SEC;
  }
  return settings.gamingPreset ? 300 : 360;
}

/**
 * Sends a one-shot Telegram alert when quota pressure crosses 80% or 95%.
 * Reads `TG_ALERT_BOT_TOKEN` and `TG_ALERT_CHAT_ID` strictly from Worker env secrets.
 */
export async function maybeSendQuotaAlert(evaluation, env = {}, { fetcher = fetch, now = Date.now() } = {}) {
  if (!evaluation?.shouldAlert) return { sent: false, reason: 'below_threshold' };

  const botToken = String(env.TG_ALERT_BOT_TOKEN || '').trim();
  const chatId = String(env.TG_ALERT_CHAT_ID || '').trim();
  if (!botToken || !chatId) return { sent: false, reason: 'missing_env_secrets' };

  const escalated = evaluation.level === 'critical' && lastAlertLevel !== 'critical';
  if (!escalated && lastAlertSentAt > 0 && now - lastAlertSentAt < ALERT_COOLDOWN_MS) {
    return { sent: false, reason: 'cooldown_active' };
  }

  const pct = (evaluation.ratio * 100).toFixed(1);
  const text =
    `[Nightlines Quota Guard · ${evaluation.level.toUpperCase()}]\n` +
    `Pemakaian harian: ${evaluation.requestsToday.toLocaleString('en-US')} / ${evaluation.dailyLimit.toLocaleString('en-US')} (${pct}%)\n` +
    `Auto-throttle url-test: ${evaluation.throttleActive ? 'AKTIF (15m)' : 'Nonaktif'}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetcher(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) return { sent: false, reason: `telegram_http_${res.status}` };
    lastAlertSentAt = now;
    lastAlertLevel = evaluation.level;
    return { sent: true, level: evaluation.level };
  } catch (err) {
    return { sent: false, reason: String(err?.message || err).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Scheduled maintenance tick (`scheduled()` Cron Trigger):
 *   1. Probes up to MAX_SCHEDULED_PROBES configured ProxyIPs with a tight timeout and marks dead ones in negative cache.
 *   2. Evaluates daily quota pressure and optionally sends a one-shot Telegram alert.
 *   3. Writes a single telemetry point to NL_ANALYTICS when bound (zero KV writes).
 */
export async function runScheduledMaintenance(
  { settings = {}, usage = null, env = {}, ctx = null } = {},
  { probeFn = probeOutboundEndpoint, markDeadFn = markOutboundRouteDead, fetcher = fetch } = {}
) {
  const rawList = Array.isArray(settings.proxyIPs) ? settings.proxyIPs : [];
  const targets = rawList
    .map((entry) => String(entry || '').trim())
    .filter(Boolean)
    .slice(0, MAX_SCHEDULED_PROBES);

  const probeResults = [];
  for (const spec of targets) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await probeFn(spec, controller.signal, { env, settings });
      const ok = Boolean(res && res.ok);
      if (!ok) {
        await markDeadFn('proxyip', spec, res?.error || 'scheduled_probe_failed', { ctx, ttlSec: 3600 });
      }
      probeResults.push({ spec, ok, latencyMs: Number(res?.latencyMs) || 0 });
    } catch (err) {
      await markDeadFn('proxyip', spec, String(err?.message || err).slice(0, 96), { ctx, ttlSec: 3600 });
      probeResults.push({ spec, ok: false, latencyMs: 0 });
    } finally {
      clearTimeout(timer);
    }
  }

  const healthyCount = probeResults.filter((r) => r.ok).length;
  const deadCount = probeResults.length - healthyCount;

  const quota = usage ? evaluateQuotaPressure(usage, settings) : getQuotaGuardSnapshot();
  const alert = usage ? await maybeSendQuotaAlert(quota, env, { fetcher }) : { sent: false, reason: 'no_usage' };

  try {
    if (env?.NL_ANALYTICS && typeof env.NL_ANALYTICS.writeDataPoint === 'function') {
      env.NL_ANALYTICS.writeDataPoint({
        blobs: ['scheduled_maintenance', quota.level || 'ok'],
        doubles: [healthyCount, deadCount, quota.ratio || 0],
        indexes: ['cron'],
      });
    }
  } catch {
    /* Analytics Engine write is best-effort */
  }

  return {
    ok: true,
    probed: probeResults.length,
    healthyCount,
    deadCount,
    probeResults,
    quota,
    alert,
  };
}
