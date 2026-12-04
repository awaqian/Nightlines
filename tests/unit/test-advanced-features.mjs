import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { generateAmneziaWgProfile } from '../../src/core/amneziawg.js';
import {
  evaluateQuotaPressure,
  maybeSendQuotaAlert,
  QUOTA_THROTTLED_URLTEST_SEC,
  resetQuotaGuardRuntime,
  resolveUrlTestIntervalSec,
  runScheduledMaintenance,
} from '../../src/core/quota-guard.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/core/storage.js';
import { buildClashYaml, buildSingboxConfig } from '../../src/core/sub.js';

const SAMPLE_USER = {
  id: 'u-adv-1',
  name: 'RouterTester',
  uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  password: 'trojan-password-test',
  subToken: 'tok_adv_12345678901234567890123456',
  enabled: true,
  usedBytes: 0,
  limitBytes: 0,
  effectiveExpiresAt: 0,
  remainingDays: 0,
  startOnFirstUse: false,
  expiryDays: 0,
  status: 'active',
};

// 1. AmneziaWG WARP-Safe invariant: S1-S4=0, H1-H4=1..4, MLBB preset MTU=1280 + IPv4-only + Keepalive=15
const warpAwg = generateAmneziaWgProfile({ mode: 'warp', gamingMlbb: true });
assert.equal(warpAwg.warpSafeHeaders, true);
assert.equal(warpAwg.params.s1, 0);
assert.equal(warpAwg.params.s4, 0);
assert.equal(warpAwg.params.h1, 1);
assert.equal(warpAwg.params.h4, 4);
assert.equal(warpAwg.params.mtu, 1280);
assert.equal(warpAwg.params.keepalive, 15);
assert(warpAwg.config.includes('AllowedIPs = 0.0.0.0/0\n'), 'MLBB WARP profile must be IPv4-only');
assert(warpAwg.config.includes('DNS = 1.1.1.1, 8.8.8.8'), 'MLBB WARP profile must use fast DNS');
assert(warpAwg.config.includes('I1 = <b 0x'), 'WARP profile must include CPS hex mimicry');
console.log('PASS [1/5] AmneziaWG WARP-Safe + MLBB Gaming profile enforces S1-S4=0 & H1-H4=1..4.');

// 2. AmneziaWG 3.1 Self-Hosted VPS uses non-standard randomized S1-S4 & unique H1-H4 > 4
const vpsAwg = generateAmneziaWgProfile({ mode: 'vps-awg31', endpoint: 'sg.example.com:51820' });
assert.equal(vpsAwg.warpSafeHeaders, false);
assert(vpsAwg.params.s1 >= 15 && vpsAwg.params.s2 >= 15);
assert(vpsAwg.params.h1 > 4 && vpsAwg.params.h2 > 4 && vpsAwg.params.h3 > 4 && vpsAwg.params.h4 > 4);
assert.equal(new Set([vpsAwg.params.h1, vpsAwg.params.h2, vpsAwg.params.h3, vpsAwg.params.h4]).size, 4);
console.log('PASS [2/5] AmneziaWG 3.1 Self-Hosted VPS generates randomized non-colliding S1-S4 & H1-H4.');

// 3. Router / OpenWrt TUN profile for Sing-box & Clash/Mihomo
const sbTun = buildSingboxConfig(SAMPLE_USER, { ...DEFAULT_SETTINGS, gamingPreset: true }, 'panel.example.com', { tun: true });
const tunInbound = sbTun.inbounds.find((i) => i.type === 'tun');
assert(tunInbound, 'Sing-box router profile must include tun inbound');
assert.equal(tunInbound.auto_route, true);
assert.equal(tunInbound.strict_route, true);
assert.equal(tunInbound.mtu, 1280);
const clashTun = buildClashYaml(SAMPLE_USER, { ...DEFAULT_SETTINGS, gamingPreset: true }, 'panel.example.com', { tun: true });
assert(clashTun.includes('allow-lan: true'), 'Clash router profile must enable allow-lan');
assert(clashTun.includes('tun:\n  enable: true'), 'Clash router profile must include tun block');
assert(clashTun.includes('"*.lan"'), 'Clash router profile must filter local .lan domains from fake-ip');
// REGRESSION (RUN 4b / defect 6): the root `tun:` block used to be emitted in the middle of the `dns:`
// block, so default-nameserver/nameserver became children of `tun` and Clash saw an empty dns section.
const tunBlockIdx = clashTun.indexOf('\ntun:');
const dnsNameserverIdx = clashTun.indexOf('\n  nameserver:');
assert.ok(tunBlockIdx > 0, 'Clash router profile must emit a root tun block');
assert.ok(
  dnsNameserverIdx > 0 && tunBlockIdx > dnsNameserverIdx,
  'Clash router profile must finish the dns block (default-nameserver/nameserver) before the root tun block',
);
const clashDnsBlock = clashTun.slice(clashTun.indexOf('\ndns:'), tunBlockIdx);
assert.ok(clashDnsBlock.includes('\n  default-nameserver:'), 'default-nameserver must be a child of dns');
assert.ok(clashDnsBlock.includes('\n  nameserver:'), 'nameserver must be a child of dns');
assert.ok(!clashDnsBlock.includes('\nproxies:'), 'the dns block must not swallow the proxies section');
console.log('PASS [3/5] Router / OpenWrt TUN profiles for Sing-box & Clash/Mihomo verified.');

// 4. Quota Guard auto-throttle + one-shot Telegram alert + cooldown
resetQuotaGuardRuntime();
// REGRESSION (RUN 4b / defect 5): the Cloudflare usage object produced by worker.js exposes `usedToday`,
// but the evaluator only read requestsToday/todayRequests/requests, so real usage always read as 0 and
// throttling + alerts could never trigger.
const cfUsageEval = evaluateQuotaPressure({ usedToday: 85000, dailyLimit: 100000, pct: 85 }, { quotaThrottleMode: 'auto' });
assert.equal(cfUsageEval.requestsToday, 85000, 'quota evaluator must read the real `usedToday` counter');
assert.equal(cfUsageEval.level, 'warn', '85% of the daily quota must raise a warning');
assert.equal(cfUsageEval.throttleActive, true);
const cfCriticalEval = evaluateQuotaPressure({ usedToday: 96000, dailyLimit: 100000 }, { quotaThrottleMode: 'auto' });
assert.equal(cfCriticalEval.level, 'critical', '96% of the daily quota must raise a critical alert');
const legacyKeyEval = evaluateQuotaPressure({ requestsToday: 85000, dailyLimit: 100000 }, { quotaThrottleMode: 'auto' });
assert.equal(legacyKeyEval.level, 'warn', 'legacy requestsToday key must keep working as a fallback');
const warnEval = evaluateQuotaPressure({ requestsToday: 85000, dailyLimit: 100000 }, { quotaThrottleMode: 'auto' });
assert.equal(warnEval.level, 'warn');
assert.equal(warnEval.throttleActive, true);
assert.equal(resolveUrlTestIntervalSec({ quotaThrottleMode: 'auto', gamingPreset: true }), QUOTA_THROTTLED_URLTEST_SEC);
const clashThrottled = buildClashYaml(SAMPLE_USER, { ...DEFAULT_SETTINGS, quotaThrottleMode: 'auto', gamingPreset: true }, 'panel.example.com');
assert(clashThrottled.includes('interval: 900'), 'Clash url-test interval must auto-throttle to 900s under quota pressure');
let tgCalls = 0;
const mockFetch = async () => { tgCalls++; return new Response('{"ok":true}', { status: 200 }); };
const alert1 = await maybeSendQuotaAlert(warnEval, { TG_ALERT_BOT_TOKEN: 'bot123', TG_ALERT_CHAT_ID: '999' }, { fetcher: mockFetch, now: 1000 });
const alert2 = await maybeSendQuotaAlert(warnEval, { TG_ALERT_BOT_TOKEN: 'bot123', TG_ALERT_CHAT_ID: '999' }, { fetcher: mockFetch, now: 2000 });
assert.equal(alert1.sent, true);
assert.equal(alert2.sent, false);
assert.equal(alert2.reason, 'cooldown_active');
assert.equal(tgCalls, 1);
resetQuotaGuardRuntime();
console.log('PASS [4/5] Quota Guard auto-throttles url-test to 900s & enforces Telegram alert cooldown.');

// 5. Scheduled maintenance auto-prunes dead ProxyIPs + Workers Static Assets exporter works
const markedDead = [];
const analyticsPoints = [];
const maint = await runScheduledMaintenance(
  {
    settings: sanitizeSettings({ proxyIPs: ['1.1.1.1:443', '203.0.113.9:443'] }, DEFAULT_SETTINGS),
    usage: { requestsToday: 12000, dailyLimit: 100000 },
    env: { NL_ANALYTICS: { writeDataPoint: (pt) => analyticsPoints.push(pt) } },
  },
  {
    probeFn: async (spec) => ({ ok: spec.startsWith('1.1.1.1'), latencyMs: 22, error: 'timeout' }),
    markDeadFn: async (kind, spec) => { markedDead.push(`${kind}:${spec}`); },
  }
);
assert.equal(maint.probed, 2);
assert.equal(maint.healthyCount, 1);
assert.equal(maint.deadCount, 1);
assert.deepEqual(markedDead, ['proxyip:203.0.113.9:443']);
assert.equal(analyticsPoints.length, 1);

execFileSync('node', ['scripts/export-static-assets.mjs'], { stdio: 'pipe' });
assert(fs.existsSync('dist/assets/_headers'), 'Static assets exporter must emit dist/assets/_headers');
assert(fs.existsSync('config/wrangler.assets.toml'), 'config/wrangler.assets.toml must exist');
console.log('PASS [5/5] Scheduled ProxyIP auto-pruning & Workers Static Assets exporter verified.');
console.log('ALL 5/5 ADVANCED NIGHTLINES FEATURES TESTS PASSED!');
