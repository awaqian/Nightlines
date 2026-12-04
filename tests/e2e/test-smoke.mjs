import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import WebSocket from 'ws';

const VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const PORT = 19100 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const persistDir = `/tmp/nl-smoke-kv-${Date.now()}`;

const proc = spawn(
  'node_modules/.bin/wrangler',
  ['dev', '--local', '--port', String(PORT), '--persist-to', persistDir],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }
);
let logs = '';
proc.stdout.on('data', (d) => (logs += d.toString()));
proc.stderr.on('data', (d) => (logs += d.toString()));

function stop() {
  try {
    if (process.platform !== 'win32') process.kill(-proc.pid, 'SIGTERM');
    else proc.kill('SIGTERM');
  } catch {}
}

try {
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    if (proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(ready, `wrangler dev --local failed to start:\n${logs.slice(-2000)}`);

  // 1. GET /
  const rRoot = await fetch(`${BASE}/`);
  assert.equal(rRoot.status, 200);
  const rootHtml = await rRoot.text();
  assert(rootHtml.includes('NIGHTLINES'));

  // 2. GET /panel (+ verify embedded CSS/JS assets load with 200)
  const rPanel = await fetch(`${BASE}/panel`);
  assert.equal(rPanel.status, 200);
  const panelHtml = await rPanel.text();
  assert(panelHtml.includes('NIGHTLINES') && panelHtml.includes('v-admin'));
  const cssMatch = panelHtml.match(/href="(\/assets\/panel\.css\.[^"]+)"/);
  const jsMatch = panelHtml.match(/src="(\/assets\/panel\.js\.[^"]+)"/);
  assert(cssMatch && jsMatch, 'Panel HTML must link immutable /assets/panel.css and /assets/panel.js');
  const rCss = await fetch(`${BASE}${cssMatch[1]}`);
  assert.equal(rCss.status, 200);
  const rJs = await fetch(`${BASE}${jsMatch[1]}`);
  assert.equal(rJs.status, 200);

  // 3. GET /health
  const rHealth = await fetch(`${BASE}/health`);
  assert.equal(rHealth.status, 200);
  const health = await rHealth.json();
  assert.equal(health.ok, true);
  assert.equal(health.version, VERSION);
  assert.equal(health.kvBound, true);
  assert.equal(health.kvName, 'KV');

  // 4. GET /api/bootstrap (pre-setup)
  const rBoot1 = await fetch(`${BASE}/api/bootstrap`);
  assert.equal(rBoot1.status, 200);
  const boot1 = await rBoot1.json();
  assert.equal(boot1.ok, true);
  assert.equal(boot1.version, VERSION);
  assert.equal(boot1.kvBound, true);
  assert.equal(boot1.kvName, 'KV');
  assert.equal(boot1.state, 'needs_setup');

  // 5. GET /api/client-info
  const rInfo = await fetch(`${BASE}/api/client-info`, {
    headers: { 'cf-connecting-ip': '203.0.113.42', 'cf-ipcountry': 'NL' },
  });
  assert.equal(rInfo.status, 200);
  const info = await rInfo.json();
  assert.equal(info.ok, true);
  assert.equal(info.cf.clientIp, '203.0.113.42');
  assert.equal(info.cf.country, 'NL');

  // Setup panel to exercise /sub, Telegram proxy, and /tools/network-lab
  const setupRes = await fetch(`${BASE}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ password: 'SmokePassword27!', firstUserName: 'Smoke Admin' }),
  });
  assert.equal(setupRes.status, 200);
  const setupData = await setupRes.json();
  assert.equal(setupData.kvName, 'KV');
  const subToken = setupData.users[0].subToken;

  // 6. GET /sub (404 without token, 200 with token for raw, b64, xray, singbox, clash, html)
  const rSub404 = await fetch(`${BASE}/sub`);
  assert.equal(rSub404.status, 404);
  for (const fmt of ['raw', 'b64', 'xray', 'singbox', 'clash']) {
    const r = await fetch(`${BASE}/sub/${subToken}?format=${fmt}`);
    assert.equal(r.status, 200, `/sub?format=${fmt} failed with ${r.status}`);
    assert((await r.text()).length > 20, `/sub?format=${fmt} returned empty body`);
  }
  const rSubHtml = await fetch(`${BASE}/sub/${subToken}`, {
    headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0' },
  });
  assert.equal(rSubHtml.status, 200);
  assert((await rSubHtml.text()).includes('NIGHTLINES'));

  // 7. GET /favicon.ico
  const rFav = await fetch(`${BASE}/favicon.ico`);
  assert.equal(rFav.status, 200);
  assert((rFav.headers.get('content-type') || '').includes('image/svg+xml'));

  // Bonus: /tools/network-lab + Telegram Web Proxy (HMAC bridge + session + WS lane) + DoH HTML guide
  const rLab = await fetch(`${BASE}/tools/network-lab`);
  assert.equal(rLab.status, 200);
  assert((await rLab.text()).includes('Nightlines ' + VERSION));

  const rDohHtml = await fetch(`${BASE}/dns-query/${subToken}`, { headers: { accept: 'text/html' } });
  assert.equal(rDohHtml.status, 200);
  const dohHtmlBody = await rDohHtml.text();
  assert(dohHtmlBody.includes('NIGHTLINES Private DoH'), 'DoH guide must render its NIGHTLINES brand heading');
  assert(dohHtmlBody.includes('NOT WHOLE-HOME DNS'), 'DoH guide must render the limited-scope notice');

  const tgSecret = setupData.settings.tgProxySecret;
  const hmacCap = crypto
    .createHmac('sha256', Buffer.from(tgSecret, 'hex'))
    .update('tdesktop-web-proxy-bridge-v1\n127.0.0.1')
    .digest('base64url');
  const bridgeHtml = await (await fetch(`${BASE}/?bridge=${hmacCap}`)).text();
  const bootMatch = /boot="([A-Za-z0-9_-]{43})"/.exec(bridgeHtml);
  assert(bootMatch, 'Telegram proxy bridge HTML must embed 43-char boot token');
  const sessRes = await fetch(`${BASE}/api/v1/session`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bootMatch[1]}`, 'content-type': 'application/octet-stream' },
    body: new Uint8Array([0x10, 0, 0, 0, 0, 0, 0, 1, 1]),
  });
  assert.equal(sessRes.status, 200);
  const sessToken = sessRes.headers.get('x-session-token') || '';
  await new Promise((resolve, reject) => {
    const subproto = `tproxy-lane-v1.${sessToken}.1`;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/v1/ws`, subproto);
    ws.on('open', () => {
      assert.equal(ws.protocol, subproto);
      ws.close();
      resolve();
    });
    ws.on('error', reject);
  });

  console.log(
    `PASS live wrangler dev --local 7-route smoke (/, /panel + /assets, /health, /api/bootstrap, /api/client-info, /sub [all 6 formats], /favicon.ico) + /tools/network-lab + DoH HTML + Telegram Web Proxy WS on v${VERSION}`
  );
} catch (err) {
  console.error('SMOKE FAILED:', err);
  console.error(logs.slice(-2500));
  process.exitCode = 1;
} finally {
  stop();
  try {
    fs.rmSync(persistDir, { recursive: true, force: true });
  } catch {}
}
