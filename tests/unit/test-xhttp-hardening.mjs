import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../../src/core/worker.js';
import { DEFAULT_SETTINGS, evaluateUserStatus, loadRuntimeState, resetStorageRuntimeCache } from '../../src/core/storage.js';
import {
  clearXhttpSessions,
  handleTunnelXhttp,
  parseXhttpRoute,
} from '../../src/core/protocols.js';

const ENC = new TextEncoder();
const UUID = '11111111-1111-4111-8111-111111111111';
const BASE = { ...DEFAULT_SETTINGS, enableVless: true, xhttpPath: '/xhttp', chainProxy: '' };

function buildVlessFrame(uuid, host, port, payload = new Uint8Array(0)) {
  const hex = uuid.replace(/-/g, '');
  const hostBytes = ENC.encode(host);
  const out = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + 1 + hostBytes.length + payload.byteLength);
  let p = 0;
  out[p++] = 0;
  for (let i = 0; i < 16; i++) out[p++] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  out[p++] = 0;
  out[p++] = 1;
  out[p++] = (port >> 8) & 0xff;
  out[p++] = port & 0xff;
  out[p++] = 2;
  out[p++] = hostBytes.length;
  out.set(hostBytes, p);
  p += hostBytes.length;
  out.set(payload, p);
  return out;
}

function makeSocket() {
  const readable = new ReadableStream({ start() {} });
  const writable = new WritableStream({ write() {} });
  return { opened: Promise.resolve({ remoteAddress: 'test:443' }), readable, writable, close() {} };
}

function makeRuntime() {
  return {
    settings: BASE,
    users: [{ uuid: UUID, enabled: true, effectiveExpiresAt: 0, limitBytes: 0 }],
    deps: { connect: async () => makeSocket() },
  };
}

function makeCtx() {
  return { waitUntil() {} };
}

async function packet(runtime, ctx, sid, seq, body, headers, env) {
  return handleTunnelXhttp(
    new Request(`https://edge.example/xhttp/${sid}/${seq}`, {
      method: 'POST',
      headers,
      body,
      duplex: 'half',
    }),
    env,
    ctx,
    runtime,
  );
}

async function sessionRequest(runtime, ctx, sid, method = 'GET', headers, env) {
  return handleTunnelXhttp(
    new Request(`https://edge.example/xhttp/${sid}`, { method, headers }),
    env,
    ctx,
    runtime,
  );
}

function accountingEnv() {
  let lookups = 0;
  return {
    env: { get KV() { lookups++; return null; } },
    get lookups() { return lookups; },
  };
}

// 1. Header content-length rejects before consuming the request body.
{
  clearXhttpSessions();
  let read = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  const request = {
    url: 'https://edge.example/xhttp/header_cap_01_session/0',
    method: 'POST',
    headers: new Headers({ 'content-length': String(2 * 1024 * 1024 + 1) }),
    get body() {
      read = true;
      return body;
    },
    signal: null,
  };
  const res = await handleTunnelXhttp(request, {}, makeCtx(), makeRuntime());
  assert.equal(res.status, 413);
  assert.equal(read, false, 'oversized content-length must not read request.body');
}

// 2. Chunked bodies are cancelled and rejected as soon as the packet cap is exceeded.
{
  clearXhttpSessions();
  const runtime = makeRuntime();
  const ctx = makeCtx();
  const sid = 'chunked_cap_01_session';
  const first = await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443), undefined);
  assert.equal(first.status, 200);
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(2 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = await packet(runtime, ctx, sid, 1, body);
  assert.equal(res.status, 413);
  assert.equal(cancelled, true, 'oversized chunked body must cancel its reader');
}

// 3. Before the VLESS header arrives, the packet size is limited to 64 KiB.
{
  clearXhttpSessions();
  const res = await packet(makeRuntime(), makeCtx(), 'preauth_session_pkt_01', 0, new Uint8Array(64 * 1024 + 1));
  assert.equal(res.status, 413);
}

// 4. Pending reorder bytes are capped per session and globally.
{
  clearXhttpSessions();
  const runtime = makeRuntime();
  const ctx = makeCtx();
  const perSession = 'pending_cap_01_session';
  assert.equal((await packet(runtime, ctx, perSession, 0, buildVlessFrame(UUID, 'target.test', 443))).status, 200);
  assert.equal((await packet(runtime, ctx, perSession, 2, new Uint8Array(2 * 1024 * 1024))).status, 200);
  assert.equal((await packet(runtime, ctx, perSession, 3, new Uint8Array(2 * 1024 * 1024))).status, 200);
  assert.equal((await packet(runtime, ctx, perSession, 4, new Uint8Array(1))).status, 429);

  clearXhttpSessions();
  for (let i = 0; i < 16; i++) {
    const sid = `global_bytes_cap_${String(i).padStart(2, '0')}`;
    assert.equal((await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443))).status, 200);
    assert.equal((await packet(runtime, ctx, sid, 2, new Uint8Array(2 * 1024 * 1024))).status, 200);
  }
  const rejected = await packet(runtime, ctx, 'global_bytes_cap_16', 0, buildVlessFrame(UUID, 'target.test', 443));
  assert.equal(rejected.status, 200);
  const overGlobal = await packet(runtime, ctx, 'global_bytes_cap_16', 2, new Uint8Array(1));
  assert.equal(overGlobal.status, 429);
}

// 5. Pre-auth sessions are capped at 16 and oldest idle pre-auth sessions are evicted.
{
  clearXhttpSessions();
  const runtime = makeRuntime();
  const ctx = makeCtx();
  for (let i = 0; i < 16; i++) {
    const res = await handleTunnelXhttp(new Request(`https://edge.example/xhttp/preauth_session_${String(i).padStart(2, '0')}`, { method: 'GET' }), {}, ctx, runtime);
    assert.equal(res.status, 200);
  }
  const replacement = await handleTunnelXhttp(new Request('https://edge.example/xhttp/preauth_session_16', { method: 'GET' }), {}, ctx, runtime);
  assert.equal(replacement.status, 200);
  const oldSession = await handleTunnelXhttp(new Request('https://edge.example/xhttp/preauth_session_00', { method: 'GET' }), {}, ctx, runtime);
  assert.equal(oldSession.status, 200, 'oldest pre-auth session must be evicted, not reused');
}

// 6. Packet-up IDs require 16–64 characters from the existing alphabet.
{
  clearXhttpSessions();
  for (const [sid, matched] of [
    ['a'.repeat(15), false],
    ['Ab0_-Cd1_Ef2-Gh3', true],
    ['A'.repeat(64), true],
    ['A'.repeat(65), false],
    ['invalid.session_01', false],
  ]) {
    for (const suffix of ['', '/0']) {
      assert.equal(parseXhttpRoute(`/xhttp/${sid}${suffix}`).matched, matched, `ID: ${sid}${suffix}`);
    }
  }
  for (const method of ['GET', 'POST', 'DELETE']) {
    const path = method === 'POST' ? `${'a'.repeat(15)}/0` : 'a'.repeat(15);
    assert.equal((await sessionRequest(makeRuntime(), makeCtx(), path, method)).status, 404);
  }
  assert.equal(parseXhttpRoute('/xhttp').mode, 'stream-one');
  assert.equal(parseXhttpRoute('/xhttp/').mode, 'stream-one');
  assert.equal(parseXhttpRoute('/custom/Ab0_-Cd1_Ef2-Gh3', '/custom').matched, true);
}

// 7. GET-created sessions reject every foreign-IP method without exposing state.
{
  clearXhttpSessions();
  const runtime = makeRuntime();
  const ctx = makeCtx();
  const sid = 'get_owner_session_01';
  const owner = { 'cf-connecting-ip': '192.0.2.1' };
  const foreign = { 'cf-connecting-ip': '192.0.2.2' };
  assert.equal((await sessionRequest(runtime, ctx, sid, 'GET', owner)).status, 200);
  for (const method of ['GET', 'DELETE']) {
    const response = await sessionRequest(runtime, ctx, sid, method, foreign);
    assert.equal(response.status, 404, method);
    assert.equal(await response.text(), 'Not Found');
  }
  const injected = new Request(`https://edge.example/xhttp/${sid}/0`, {
    method: 'POST', headers: foreign, body: buildVlessFrame(UUID, 'target.test', 443),
  });
  const rejected = await handleTunnelXhttp(injected, {}, ctx, runtime);
  assert.equal(rejected.status, 404);
  assert.equal(await rejected.text(), 'Not Found');
  assert.equal(injected.bodyUsed, false, 'foreign POST must not consume its body');
  assert.equal((await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443), owner)).status, 200);
  assert.equal((await sessionRequest(runtime, ctx, sid, 'GET', owner)).status, 409);
  assert.equal((await sessionRequest(runtime, ctx, sid, 'DELETE', owner)).status, 204);
}

// 8. POST-created sessions protect downlink attachment and authenticated uplink.
{
  clearXhttpSessions();
  const runtime = makeRuntime();
  const ctx = makeCtx();
  const sid = 'post_owner_session_01';
  const owner = { 'cf-connecting-ip': '2001:db8::1' };
  const foreign = { 'cf-connecting-ip': '2001:db8::2' };
  assert.equal((await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443), owner)).status, 200);
  const stolen = await sessionRequest(runtime, ctx, sid, 'GET', foreign);
  assert.equal(stolen.status, 404);
  assert.equal(await stolen.text(), 'Not Found');
  for (const extra of [{}, { 'content-length': String(2 * 1024 * 1024 + 1) }]) {
    const injected = new Request(`https://edge.example/xhttp/${sid}/1`, {
      method: 'POST', headers: { ...foreign, ...extra }, body: ENC.encode('injected'),
    });
    const rejected = await handleTunnelXhttp(injected, {}, ctx, runtime);
    assert.equal(rejected.status, 404, 'IP check must precede packet-specific errors');
    assert.equal(await rejected.text(), 'Not Found');
    assert.equal(injected.bodyUsed, false);
  }
  assert.equal((await packet(runtime, ctx, sid, 1, ENC.encode('owner'), owner)).status, 200);
  assert.equal((await sessionRequest(runtime, ctx, sid, 'DELETE', foreign)).status, 404);
  assert.equal((await sessionRequest(runtime, ctx, sid, 'GET', owner)).status, 200);
  assert.equal((await packet(runtime, ctx, sid, 2, ENC.encode('still open'), owner)).status, 200);
  assert.equal((await sessionRequest(runtime, ctx, sid, 'DELETE', owner)).status, 204);
}

// 9. Missing/empty IPs on either side bypass checks without rebinding a known IP.
{
  const owner = { 'cf-connecting-ip': '192.0.2.1' };
  const foreign = { 'cf-connecting-ip': '192.0.2.2' };
  for (const missing of [undefined, { 'cf-connecting-ip': '' }, { 'cf-connecting-ip': ' \t ' }]) {
    clearXhttpSessions();
    const runtime = makeRuntime();
    const ctx = makeCtx();
    const unknownSid = 'unknown_ip_session_01';
    assert.equal((await packet(runtime, ctx, unknownSid, 0, buildVlessFrame(UUID, 'target.test', 443), missing)).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, unknownSid, 'GET', owner)).status, 200);
    assert.equal((await packet(runtime, ctx, unknownSid, 1, ENC.encode('roaming'), foreign)).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, unknownSid, 'DELETE', foreign)).status, 204);

    const knownSid = 'known_ip_session_01';
    assert.equal((await packet(runtime, ctx, knownSid, 0, buildVlessFrame(UUID, 'target.test', 443), owner)).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, knownSid, 'GET', missing)).status, 200);
    assert.equal((await packet(runtime, ctx, knownSid, 1, ENC.encode('no IP'), missing)).status, 200);
    assert.equal((await packet(runtime, ctx, knownSid, 2, ENC.encode('foreign'), foreign)).status, 404);
    assert.equal((await packet(runtime, ctx, knownSid, 2, ENC.encode('owner'), owner)).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, knownSid, 'DELETE', missing)).status, 204);
  }
}

// 10. Cleanup without env synchronously accounts once using the creation env.
{
  for (const creator of ['GET', 'POST']) {
    clearXhttpSessions();
    const runtime = makeRuntime();
    runtime.users[0].id = `v218-close-${creator}`;
    const ctx = makeCtx();
    const stored = accountingEnv();
    const sid = `env_close_${creator}_session`;
    const frame = buildVlessFrame(UUID, 'target.test', 443);
    if (creator === 'GET') {
      assert.equal((await sessionRequest(runtime, ctx, sid, 'GET', undefined, stored.env)).status, 200);
      assert.equal((await packet(runtime, ctx, sid, 0, frame)).status, 200);
    } else {
      assert.equal((await packet(runtime, ctx, sid, 0, frame, undefined, stored.env)).status, 200);
    }
    const before = stored.lookups;
    assert.equal(evaluateUserStatus(runtime.users[0]).connections, 0);
    clearXhttpSessions();
    assert.equal(evaluateUserStatus(runtime.users[0]).connections, 1);
    assert.equal(evaluateUserStatus(runtime.users[0]).usedUpBytes, frame.byteLength);
    assert(stored.lookups > before, 'close() must use the saved env before pipe completion');
    clearXhttpSessions();
    assert.equal(evaluateUserStatus(runtime.users[0]).connections, 1, 'cleanup must not double-account');
  }
}

// 11. Abort without env retains accounting even when no pipePromise was started.
{
  clearXhttpSessions();
  const runtime = makeRuntime();
  runtime.users[0].id = 'v218-abort-fallback';
  const ctx = makeCtx();
  const stored = accountingEnv();
  const sid = 'env_abort_session_01';
  assert.equal((await sessionRequest(runtime, ctx, sid, 'GET', undefined, stored.env)).status, 200);
  const frame = buildVlessFrame(UUID, 'target.test', 443);
  frame[18] = 2; // Authenticated UDP to a non-DNS port aborts before dialing.
  const before = stored.lookups;
  assert.equal((await packet(runtime, ctx, sid, 0, frame)).status, 400);
  assert.equal(evaluateUserStatus(runtime.users[0]).connections, 1);
  assert.equal(evaluateUserStatus(runtime.users[0]).usedUpBytes, frame.byteLength);
  assert(stored.lookups > before, 'abort() must use the saved env');
  clearXhttpSessions();
  assert.equal(evaluateUserStatus(runtime.users[0]).connections, 1);
}

// 12. Explicit cleanup env takes precedence over the saved creation env.
{
  for (const cleanup of ['close', 'abort']) {
    clearXhttpSessions();
    const runtime = makeRuntime();
    runtime.users[0].id = `v218-explicit-${cleanup}`;
    const ctx = makeCtx();
    const stored = accountingEnv();
    const explicit = accountingEnv();
    const sid = `env_explicit_${cleanup}_session`;
    assert.equal((await sessionRequest(runtime, ctx, sid, 'GET', undefined, stored.env)).status, 200);
    const frame = buildVlessFrame(UUID, 'target.test', 443);
    const before = stored.lookups;
    if (cleanup === 'abort') {
      frame[18] = 2;
      assert.equal((await packet(runtime, ctx, sid, 0, frame, undefined, explicit.env)).status, 400);
    } else {
      assert.equal((await packet(runtime, ctx, sid, 0, frame)).status, 200);
      assert.equal((await sessionRequest(runtime, ctx, sid, 'DELETE', undefined, explicit.env)).status, 204);
    }
    assert.equal(evaluateUserStatus(runtime.users[0]).connections, 1);
    assert.equal(stored.lookups, before, 'saved env is only a fallback');
    assert(explicit.lookups > 0, 'explicit cleanup env must be used');
  }
}

// 13. Idle pruning keeps the 10s pre-auth TTL and restores a 300s authenticated TTL.
{
  clearXhttpSessions();
  const originalNow = Date.now;
  const start = originalNow();
  let now = start;
  Date.now = () => now;
  try {
    const runtime = makeRuntime();
    const ctx = makeCtx();
    const authSid = 'idle_auth_session_01';
    const preauthSid = 'idle_preauth_session_01';
    let closedSockets = 0;
    runtime.deps.connect = async () => ({ ...makeSocket(), close() { closedSockets++; } });
    assert.equal((await packet(runtime, ctx, authSid, 0, buildVlessFrame(UUID, 'target.test', 443))).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, authSid)).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, preauthSid)).status, 200);
    let probe = 0;
    const prune = () => sessionRequest(runtime, ctx, `idle_prune_probe_${++probe}`);

    now = start + 10_000;
    assert.equal((await prune()).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, preauthSid)).status, 409, 'pre-auth TTL boundary is inclusive');
    now++;
    assert.equal((await prune()).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, preauthSid)).status, 200, 'idle pre-auth session must expire after 10s');
    now = start + 60_001;
    assert.equal((await prune()).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, authSid)).status, 409, 'authenticated tunnel survives the old 60s TTL');
    now = start + 300_000;
    assert.equal((await prune()).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, authSid)).status, 409, 'authenticated TTL boundary is inclusive');
    assert.equal(closedSockets, 0);
    now++;
    assert.equal((await prune()).status, 200);
    assert.equal(closedSockets, 1, 'idle prune must close the authenticated upstream');
    assert.equal((await sessionRequest(runtime, ctx, authSid)).status, 200, 'expired authenticated session must release its slot');
  } finally {
    clearXhttpSessions();
    Date.now = originalNow;
  }
}

// 14. Accepted activity renews the authenticated idle TTL.
{
  clearXhttpSessions();
  const originalNow = Date.now;
  const start = originalNow();
  let now = start;
  Date.now = () => now;
  try {
    const runtime = makeRuntime();
    const ctx = makeCtx();
    const sid = 'active_auth_session_01';
    assert.equal((await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443))).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, sid)).status, 200);
    now = start + 250_000;
    assert.equal((await packet(runtime, ctx, sid, 1, ENC.encode('keep alive'))).status, 200);
    now = start + 300_001;
    assert.equal((await sessionRequest(runtime, ctx, 'active_prune_probe_01')).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, sid)).status, 409, 'TTL must use lastActivity, not creation time');
    now = start + 550_000;
    assert.equal((await sessionRequest(runtime, ctx, 'active_prune_probe_02')).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, sid)).status, 409);
    now++;
    assert.equal((await sessionRequest(runtime, ctx, 'active_prune_probe_03')).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, sid)).status, 200, 'renewed session expires after 300 idle seconds');
  } finally {
    clearXhttpSessions();
    Date.now = originalNow;
  }
}

// 15. Continuous downlink alone renews idle TTL beyond the original session lifetime.
{
  clearXhttpSessions();
  const originalNow = Date.now;
  const start = originalNow();
  let now = start;
  let downReader;
  Date.now = () => now;
  try {
    const runtime = makeRuntime();
    const ctx = makeCtx();
    const sid = 'downlink_active_session_01';
    let upstream;
    let closedSockets = 0;
    runtime.deps.connect = async () => ({
      ...makeSocket(),
      readable: new ReadableStream({ start(controller) { upstream = controller; } }),
      close() { closedSockets++; },
    });
    assert.equal((await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443))).status, 200);
    const response = await sessionRequest(runtime, ctx, sid);
    assert.equal(response.status, 200);
    downReader = response.body.getReader();
    assert.deepEqual((await downReader.read()).value, new Uint8Array([0, 0]));

    for (const elapsed of [250_000, 500_000, 750_000]) {
      now = start + elapsed;
      const payload = ENC.encode('download without POST');
      upstream.enqueue(payload);
      const received = await downReader.read();
      assert.equal(received.done, false);
      assert.deepEqual(received.value, payload);
      now += 60_001;
      assert.equal((await sessionRequest(runtime, ctx, `downlink_prune_${elapsed}`)).status, 200);
      assert.equal((await sessionRequest(runtime, ctx, sid)).status, 409, 'received downlink must renew lastActivity');
      assert.equal(closedSockets, 0, 'active download must not be pruned');
    }
    now = start + 1_050_000;
    assert.equal((await sessionRequest(runtime, ctx, 'downlink_boundary_probe')).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, sid)).status, 409);
    now++;
    assert.equal((await sessionRequest(runtime, ctx, 'downlink_expired_probe')).status, 200);
    assert.equal(closedSockets, 1, 'download session expires only after 300 idle seconds');
    assert.equal((await sessionRequest(runtime, ctx, sid)).status, 200);
  } finally {
    if (downReader) {
      try { await downReader.cancel(); } catch {}
      downReader.releaseLock();
    }
    clearXhttpSessions();
    Date.now = originalNow;
  }
}

// 16. A full authenticated map rejects new sessions, then recovers by idle pruning.
{
  clearXhttpSessions();
  const originalNow = Date.now;
  const start = originalNow();
  let now = start;
  Date.now = () => now;
  try {
    const runtime = makeRuntime();
    const ctx = makeCtx();
    let closedSockets = 0;
    runtime.deps.connect = async () => ({ ...makeSocket(), close() { closedSockets++; } });
    for (let i = 0; i < 64; i++) {
      const sid = `fullmap_session_${String(i).padStart(2, '0')}`;
      assert.equal((await packet(runtime, ctx, sid, 0, buildVlessFrame(UUID, 'target.test', 443))).status, 200);
    }
    assert.equal((await sessionRequest(runtime, ctx, 'fullmap_session_00')).status, 200);
    assert.equal((await sessionRequest(runtime, ctx, 'fullmap_rejected_get')).status, 503);
    assert.equal((await packet(runtime, ctx, 'fullmap_rejected_post', 0, buildVlessFrame(UUID, 'target.test', 443))).status, 503);
    assert.equal(closedSockets, 0, 'capacity eviction must never touch authenticated sessions');
    assert.equal((await sessionRequest(runtime, ctx, 'fullmap_session_00')).status, 409);
    assert.equal((await packet(runtime, ctx, 'fullmap_session_00', 1, ENC.encode('still alive'))).status, 200);
    now = start + 300_001;
    assert.equal((await sessionRequest(runtime, ctx, 'fullmap_recovered_get')).status, 200);
    assert.equal(closedSockets, 64, 'all abandoned authenticated sessions must release their slots');
  } finally {
    clearXhttpSessions();
    Date.now = originalNow;
  }
}

clearXhttpSessions();
console.log('PASS [16/16] NIGHTLINES v1.0.0 XHTTP hardening: XHTTP caps, IP binding, cleanup env, and idle pruning');

function makeWorkerKV() {
  const values = new Map();
  return {
    async get(key, type) {
      const value = values.get(key) ?? null;
      return value !== null && type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) { values.set(key, String(value)); },
    async delete(key) { values.delete(key); },
    async list() { return { keys: [...values.keys()].map(name => ({ name })), list_complete: true }; },
  };
}

// 17. Raw catch-all messages must not reach anonymous or forged-cookie clients.
await test('unauthenticated coordinator failures are generic and fully logged', async (t) => {
  resetStorageRuntimeCache();
  t.after(resetStorageRuntimeCache);
  const failure = Object.assign(new Error('DO readState internal shard=private-state-id'), { status: 503 });
  const logged = t.mock.method(console, 'error', () => {});
  const env = {
    KV: makeWorkerKV(),
    NL_COORDINATOR: {
      idFromName: name => name,
      get: () => ({ async readState() { throw failure; } }),
    },
  };
  for (const cookie of ['', 'nl_sess=forged-admin-session']) {
    const response = await worker.fetch(new Request('https://edge.example/api/bootstrap', { headers: { cookie } }), env, makeCtx());
    assert.equal(response.status, 503);
    const payload = await response.text();
    assert.equal(JSON.parse(payload).error, 'Internal error');
    assert(!payload.includes(failure.message), 'internal coordinator message must remain server-side');
    assert(!payload.includes(failure.stack), 'internal stack must remain server-side');
  }
  assert.equal(logged.mock.calls.length, 2, 'each unexpected failure must be logged');
  for (const call of logged.mock.calls) {
    assert(call.arguments.some(value => value === failure || (typeof value === 'string' && value.includes(failure.stack))), 'server log must retain the full original error');
  }
});

// 18. A coordinator outage before decoy dispatch must not expose stealth details.
await test('stealth coordinator outage does not leak before the decoy response', async (t) => {
  resetStorageRuntimeCache();
  t.after(resetStorageRuntimeCache);
  const failure = new Error('stealth DO runtime unavailable: private deployment path');
  const logged = t.mock.method(console, 'error', () => {});
  let unavailable = false;
  const env = {
    KV: makeWorkerKV(),
    NL_COORDINATOR: {
      idFromName: name => name,
      get: () => ({
        async readState() {
          if (unavailable) throw failure;
          return { document: { version: 3, auth: { secret: 'test-only-stealth-secret', ver: 1 }, settings: { ...DEFAULT_SETTINGS, stealthMode: true }, users: [] } };
        },
      }),
    },
  };
  const runtime = await loadRuntimeState(env, true);
  assert.equal(runtime.initialized, true);
  assert.equal(runtime.settings.stealthMode, true, 'outage must occur with stealth configured');
  unavailable = true;
  const response = await worker.fetch(new Request('https://edge.example/health'), env, makeCtx());
  assert.equal(response.status, 500);
  const payload = await response.text();
  assert.equal(JSON.parse(payload).error, 'Internal error');
  assert(!payload.includes(failure.message), 'stealth failures must not reveal internal details');
  assert(!payload.includes('private deployment path'));
  assert.equal(logged.mock.calls.length, 1);
  assert(logged.mock.calls[0].arguments.some(value => value === failure || (typeof value === 'string' && value.includes(failure.stack))), 'stealth exception must retain its full server-side detail');
});

// 19. Intended authentication and authenticated panel errors keep their detail.
await test('explicit authentication and panel validation errors stay specific', async (t) => {
  resetStorageRuntimeCache();
  t.after(resetStorageRuntimeCache);
  const env = { KV: makeWorkerKV() };
  const origin = 'https://edge.example';
  const headers = { origin, 'content-type': 'application/json' };
  const setup = await worker.fetch(new Request(`${origin}/api/setup`, {
    method: 'POST', headers, body: JSON.stringify({ password: 'V218-test-password!', preferredUuid: UUID }),
  }), env, makeCtx());
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  const login = await worker.fetch(new Request(`${origin}/api/login`, {
    method: 'POST', headers, body: JSON.stringify({ password: 'incorrect-password' }),
  }), env, makeCtx());
  assert.equal(login.status, 401);
  assert.equal((await login.json()).error, 'Kata sandi salah.');
  const anonymous = await worker.fetch(new Request(`${origin}/api/settings`), env, makeCtx());
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error, 'Sesi admin telah kedaluwarsa atau belum masuk.');
  const invalid = await worker.fetch(new Request(`${origin}/api/settings`, {
    method: 'PUT', headers: { ...headers, cookie }, body: JSON.stringify({ chainProxy: 'https://proxy.example:0' }),
  }), env, makeCtx());
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'Port 0 tidak valid');
});

// 20. A body that finishes after session teardown must not leak pending bytes.
await test('packet-up rejects deferred bodies after DELETE, eviction, or session replacement', async (t) => {
  t.after(clearXhttpSessions);
  for (const teardown of ['delete', 'evict', 'replace']) {
    clearXhttpSessions();
    const runtime = makeRuntime(), ctx = makeCtx(), sid = 'deferred_body_session';
    let bodyController;
    const pending = packet(runtime, ctx, sid, 1, new ReadableStream({
      start(controller) { bodyController = controller; },
    }));
    if (teardown === 'evict') {
      for (let i = 0; i < 16; i++) {
        assert.equal((await packet(runtime, ctx, `eviction_session_${i}`, 1, new Uint8Array(0))).status, 200);
      }
    } else {
      assert.equal((await sessionRequest(runtime, ctx, sid, 'DELETE')).status, 204);
      if (teardown === 'replace') {
        assert.equal((await packet(runtime, ctx, sid, 1, new Uint8Array(0))).status, 200);
      }
    }
    bodyController.enqueue(new Uint8Array(64 * 1024));
    bodyController.close();
    assert.equal((await pending).status, 410, `${teardown}: a closed session must not accept a late body`);
  }
});

// 21. Another POST may consume or queue the same sequence during body reads.
await test('packet-up rechecks duplicate sequences after deferred body reads', async (t) => {
  t.after(clearXhttpSessions);
  for (const sequence of [0, 1]) {
    clearXhttpSessions();
    const runtime = makeRuntime(), ctx = makeCtx(), sid = 'deferred_duplicate_session';
    let bodyController;
    const pending = packet(runtime, ctx, sid, sequence, new ReadableStream({
      start(controller) { bodyController = controller; },
    }));
    const first = sequence === 0 ? buildVlessFrame(UUID, 'target.test', 443) : new Uint8Array([1]);
    assert.equal((await packet(runtime, ctx, sid, sequence, first)).status, 200);
    bodyController.enqueue(new Uint8Array([2]));
    bodyController.close();
    assert.equal((await pending).status, 409, `sequence ${sequence}: late duplicates must match the existing duplicate response`);
  }
});

