import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  COUNTERS_KEY,
  KV_CONFIG_CACHE_TTL_SEC,
  STATE_KEY,
  findKV,
  initializePanelState,
  loadRuntimeState,
  recordTraffic,
  resetStorageRuntimeCache,
  saveRuntimeState,
  storageDiagnostics,
} from '../../src/core/storage.js';
import {
  DEFAULT_DO_LOCATION_HINT,
  NightlinesCoordinator,
  centralLogin,
  coordinatorCall,
  getCoordinatorStub,
  hasCoordinator,
} from '../../src/core/coordinator.js';

const DUMMY_UUID = '11111111-1111-4111-8111-111111111111';

const VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;

function makeMockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      return type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, value) {
      store.set(String(key), String(value));
    },
    async delete(key) {
      store.delete(String(key));
    },
    async list() {
      return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true };
    },
    _store: store,
  };
}

// 1. Unit tests on src/storage.js findKV
{
  const fakeAssets = {
    fetch: async () => new Response('asset'),
    get: async () => null,
    put: async () => {},
    delete: async () => {},
  };
  const realKV = makeMockKV();
  const altKV = makeMockKV();

  // Rejects ASSETS even if it defines get+put+delete, prioritizes env.KV
  const res1 = findKV({ ASSETS: fakeAssets, NL_KV: altKV, KV: realKV });
  assert.equal(res1.name, 'KV');
  assert.equal(res1.isMemory, false);
  assert.equal(res1.binding, realKV);

  // Rejects ASSETS when no real KV exists -> explicit MEMORY fallback
  const res2 = findKV({ ASSETS: fakeAssets });
  assert.equal(res2.name, 'MEMORY');
  assert.equal(res2.isMemory, true);

  // Rejects partial KV missing delete
  const res3 = findKV({ KV: { get: async () => null, put: async () => {} } });
  assert.equal(res3.name, 'MEMORY');
  assert.equal(res3.isMemory, true);

  // Rejects R2 / D1 / DO lookalikes
  const fakeR2 = { get: async () => null, put: async () => {}, delete: async () => {}, head: async () => null };
  const fakeD1 = { get: async () => null, put: async () => {}, delete: async () => {}, prepare: () => {} };
  const fakeDO = { get: async () => null, put: async () => {}, delete: async () => {}, idFromName: () => {} };
  const res4 = findKV({ R2: fakeR2, DB: fakeD1, MY_DO: fakeDO, MY_R2: fakeR2 });
  assert.equal(res4.name, 'MEMORY');
  assert.equal(res4.isMemory, true);

  // Detects custom-named real KV when ASSETS is also present
  const res5 = findKV({ ASSETS: fakeAssets, CUSTOM_STORE: altKV });
  assert.equal(res5.name, 'CUSTOM_STORE');
  assert.equal(res5.isMemory, false);

  // Empty env -> MEMORY fallback
  const res6 = findKV({});
  assert.equal(res6.name, 'MEMORY');
  assert.equal(res6.isMemory, true);

  console.log('PASS src/storage.js findKV: ASSETS/R2/D1/DO rejected, get+put+delete enforced, env.KV prioritized, MEMORY fallback explicit');
}

// 2. Verify BUILT ARTIFACT worker-single-file.js (not just source!)
{
  const workerMod = await import('../../worker-single-file.js');
  assert.equal(typeof workerMod.default?.fetch, 'function', 'worker-single-file.js must export default.fetch');
  const fetchHandler = workerMod.default.fetch;

  const fakeAssets = {
    fetch: async () => new Response('not-found', { status: 404 }),
    get: async () => null,
    put: async () => {},
    delete: async () => {},
  };
  const realKV = makeMockKV();

  // A) env with ASSETS + KV -> /api/bootstrap MUST report kvName "KV", NOT "ASSETS"
  const bootWithBothRes = await fetchHandler(
    new Request('https://nightlines.example/api/bootstrap'),
    { ASSETS: fakeAssets, KV: realKV },
    {}
  );
  assert.equal(bootWithBothRes.status, 200);
  const bootWithBoth = await bootWithBothRes.json();
  assert.equal(bootWithBoth.ok, true);
  assert.equal(bootWithBoth.version, VERSION);
  assert.equal(bootWithBoth.kvBound, true);
  assert.equal(bootWithBoth.kvName, 'KV', `Expected kvName "KV", got ${bootWithBoth.kvName}`);
  assert.equal(bootWithBoth.state, 'needs_setup');
  assert.equal(bootWithBoth.memoryFallback, false);

  // B) env with ONLY ASSETS (no real KV) -> /api/bootstrap MUST report kvName "MEMORY", kvBound false
  const bootAssetsOnlyRes = await fetchHandler(
    new Request('https://nightlines.example/api/bootstrap'),
    { ASSETS: fakeAssets },
    {}
  );
  assert.equal(bootAssetsOnlyRes.status, 200);
  const bootAssetsOnly = await bootAssetsOnlyRes.json();
  assert.equal(bootAssetsOnly.kvBound, false);
  assert.equal(bootAssetsOnly.kvName, 'MEMORY');
  assert.equal(bootAssetsOnly.memoryFallback, true);
  assert.equal(bootAssetsOnly.state, 'needs_kv');

  // C) env with partial KV missing delete -> rejected -> MEMORY fallback
  const bootNoDeleteRes = await fetchHandler(
    new Request('https://nightlines.example/api/bootstrap'),
    { KV: { get: async () => null, put: async () => {} } },
    {}
  );
  const bootNoDelete = await bootNoDeleteRes.json();
  assert.equal(bootNoDelete.kvBound, false);
  assert.equal(bootNoDelete.kvName, 'MEMORY');

  // D) Setup with failing KV.put surfaces REAL error (not generic misleading message)
  const failingKV = {
    async get() { return null; },
    async put() { throw new Error('Simulated KV quota write failure'); },
    async delete() {},
  };
  const failSetupRes = await fetchHandler(
    new Request('https://nightlines.example/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://nightlines.example' },
      body: JSON.stringify({ password: 'ValidPassword27!' }),
    }),
    { ASSETS: fakeAssets, KV: failingKV },
    {}
  );
  assert.equal(failSetupRes.status, 500);
  const failSetupJson = await failSetupRes.json();
  assert.equal(failSetupJson.ok, false);
  assert(
    failSetupJson.error.includes('Simulated KV quota write failure'),
    `Expected real KV error in setup response, got: ${failSetupJson.error}`
  );

  // E) Setup input validation: invalid UUID & short password rejected
  const badUuidRes = await fetchHandler(
    new Request('https://nightlines.example/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://nightlines.example' },
      body: JSON.stringify({ password: 'ValidPassword27!', preferredUuid: 'not-a-uuid' }),
    }),
    { ASSETS: fakeAssets, KV: realKV },
    {}
  );
  assert.equal(badUuidRes.status, 400);

  const shortPwRes = await fetchHandler(
    new Request('https://nightlines.example/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://nightlines.example' },
      body: JSON.stringify({ password: '123' }),
    }),
    { ASSETS: fakeAssets, KV: realKV },
    {}
  );
  assert.equal(shortPwRes.status, 400);

  // F) Valid setup persists to KV, then smoke test all 7 routes on built worker-single-file.js
  const setupOkRes = await fetchHandler(
    new Request('https://nightlines.example/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://nightlines.example' },
      body: JSON.stringify({ password: 'ValidPassword27!', firstUserName: 'Smoke Admin' }),
    }),
    { ASSETS: fakeAssets, KV: realKV },
    {}
  );
  assert.equal(setupOkRes.status, 200);
  const setupOk = await setupOkRes.json();
  assert.equal(setupOk.ok, true);
  assert.equal(setupOk.version, VERSION);
  assert.equal(setupOk.kvName, 'KV');
  const subToken = setupOk.users[0].subToken;

  // Smoke 7 routes: /, /panel, /health, /api/bootstrap, /api/client-info, /sub, /favicon.ico
  const env = { ASSETS: fakeAssets, KV: realKV };

  const rRoot = await fetchHandler(new Request('https://nightlines.example/'), env, {});
  assert.equal(rRoot.status, 200);
  assert((await rRoot.text()).includes('NIGHTLINES'));

  const rPanel = await fetchHandler(new Request('https://nightlines.example/panel'), env, {});
  assert.equal(rPanel.status, 200);
  const panelHtml = await rPanel.text();
  assert(panelHtml.includes('NIGHTLINES') && panelHtml.includes('v-admin'));

  const rHealth = await fetchHandler(new Request('https://nightlines.example/health'), env, {});
  assert.equal(rHealth.status, 200);
  const healthJson = await rHealth.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.version, VERSION);
  assert.equal(healthJson.kvName, 'KV');

  const rBoot = await fetchHandler(new Request('https://nightlines.example/api/bootstrap'), env, {});
  assert.equal(rBoot.status, 200);
  const bootLocked = await rBoot.json();
  assert.equal(bootLocked.state, 'locked');
  assert.equal(bootLocked.kvName, 'KV');

  const rClient = await fetchHandler(
    new Request('https://nightlines.example/api/client-info', {
      headers: { 'cf-connecting-ip': '198.51.100.7', 'cf-ipcountry': 'DE' },
    }),
    env,
    {}
  );
  assert.equal(rClient.status, 200);
  const clientJson = await rClient.json();
  assert.equal(clientJson.ok, true);
  assert.equal(clientJson.cf.clientIp, '198.51.100.7');

  const rSubMissing = await fetchHandler(new Request('https://nightlines.example/sub'), env, {});
  assert.equal(rSubMissing.status, 404);
  const rSubValid = await fetchHandler(new Request(`https://nightlines.example/sub/${subToken}?format=raw`), env, {});
  assert.equal(rSubValid.status, 200);
  const subText = await rSubValid.text();
  assert(subText.includes('vless://') && subText.includes('trojan://'));

  const rFav = await fetchHandler(new Request('https://nightlines.example/favicon.ico'), env, {});
  assert.equal(rFav.status, 200);
  assert((rFav.headers.get('content-type') || '').includes('image/svg+xml'));

  console.log('PASS built worker-single-file.js: ASSETS+KV -> kvName="KV", ASSETS-only -> MEMORY, real KV error surfaced, validation enforced, and all 7 smoke routes OK');
}

// 3. KV cacheTtl (600s), split config/counter keys, immediate configRevision visibility & legacy compat
{
  assert.equal(KV_CONFIG_CACHE_TTL_SEC, 600, 'KV_CONFIG_CACHE_TTL_SEC must be 600s (v1.0.0)');
  assert.equal(STATE_KEY, 'nl:state:v2');
  assert.equal(COUNTERS_KEY, 'nl:counters:v2');

  const backing = new Map();
  const edgeCache = new Map(); // Simulates Cloudflare KV edge cache serving stale values for cacheTtl reads
  const getCalls = [];
  const putCalls = [];

  const cachedMockKV = {
    async get(key, opts) {
      const k = String(key);
      getCalls.push({ key: k, opts });
      const cacheTtl = typeof opts === 'object' && opts ? Number(opts.cacheTtl || 0) : 0;
      const val = cacheTtl > 0 && edgeCache.has(k) ? edgeCache.get(k) : (backing.has(k) ? backing.get(k) : null);
      if (cacheTtl > 0 && val !== null && !edgeCache.has(k)) {
        edgeCache.set(k, val); // Pin first read in simulated 600s edge cache
      }
      if (val === null) return null;
      const resolvedType = typeof opts === 'object' && opts ? opts.type : opts;
      return resolvedType === 'json' ? JSON.parse(val) : val;
    },
    async put(key, value, opts) {
      const k = String(key);
      putCalls.push({ key: k, opts: opts || null });
      backing.set(k, String(value));
    },
    async delete(key) {
      backing.delete(String(key));
      edgeCache.delete(String(key));
    },
    async list() {
      return { keys: [...backing.keys()].map((name) => ({ name })), list_complete: true };
    },
  };

  const kvEnv = { KV: cachedMockKV };
  resetStorageRuntimeCache();

  // 3a. Initialize writes split keys: nl:state:v2 (static config), nl:counters:v2 (counters/logs), nl:state:v2:r1 (TTL 900s > 600s)
  const initState = await initializePanelState(kvEnv, {
    password: 'StorageV215Password!',
    firstUserName: 'KV Split Admin',
    preferredUuid: DUMMY_UUID,
  });
  assert.equal(initState.configRevision, 1);
  assert(backing.has(STATE_KEY), 'Must write STATE_KEY');
  assert(backing.has(COUNTERS_KEY), 'Must write COUNTERS_KEY');
  assert(backing.has(`${STATE_KEY}:r1`), 'Must write revisioned config key nl:state:v2:r1');
  const rev1Put = putCalls.find((p) => p.key === `${STATE_KEY}:r1`);
  assert.equal(rev1Put?.opts?.expirationTtl, 900, 'Revisioned config key must set expirationTtl=900 (> 600s edge cacheTtl)');

  const storedConfig = JSON.parse(backing.get(STATE_KEY));
  const storedCounters = JSON.parse(backing.get(COUNTERS_KEY));
  assert.equal(storedConfig.users[0].usedUpBytes, undefined, 'STATE_KEY must strip per-user counters');
  assert.equal(storedConfig.users[0].usedDownBytes, undefined, 'STATE_KEY must strip per-user counters');
  assert.equal(storedConfig.logs, undefined, 'STATE_KEY must store logs in COUNTERS_KEY');
  assert.equal(storedCounters.configRevision, 1);
  assert(storedCounters.userCounters[initState.users[0].id], 'COUNTERS_KEY must store userCounters map');
  assert(Array.isArray(storedCounters.logs) && storedCounters.logs.length >= 1, 'COUNTERS_KEY must store logs');

  // 3b. Cold isolate read uses cacheTtl=600 on STATE_KEY and uncached 'text' on COUNTERS_KEY (populates stale edge cache w/ rev 1)
  resetStorageRuntimeCache();
  getCalls.length = 0;
  const loadedRev1 = await loadRuntimeState(kvEnv, false);
  assert.equal(loadedRev1.configRevision, 1);
  const stateGetCall = getCalls.find((c) => c.key === STATE_KEY);
  const countersGetCall = getCalls.find((c) => c.key === COUNTERS_KEY);
  assert.deepEqual(stateGetCall?.opts, { type: 'text', cacheTtl: 600 }, 'STATE_KEY read must pass cacheTtl: 600');
  assert.equal(countersGetCall?.opts, 'text', 'COUNTERS_KEY read must not use long cacheTtl');
  assert(edgeCache.has(STATE_KEY), 'Simulated edge cache now holds stale rev 1 for STATE_KEY');

  // 3c. Traffic-only flush writes ONLY COUNTERS_KEY (0 writes to STATE_KEY, configRevision stays 1)
  const statePutsBeforeFlush = putCalls.filter((p) => p.key === STATE_KEY).length;
  const counterPutsBeforeFlush = putCalls.filter((p) => p.key === COUNTERS_KEY).length;
  recordTraffic(kvEnv, null, loadedRev1.users[0], 1234, 5678);
  const afterFlush = await saveRuntimeState(kvEnv, loadedRev1);
  assert.equal(afterFlush.configRevision, 1, 'Traffic-only flush must not bump configRevision');
  assert.equal(putCalls.filter((p) => p.key === STATE_KEY).length, statePutsBeforeFlush, 'Traffic-only flush must NOT rewrite STATE_KEY');
  assert.equal(putCalls.filter((p) => p.key === COUNTERS_KEY).length, counterPutsBeforeFlush + 1, 'Traffic-only flush must write COUNTERS_KEY');
  assert.equal(afterFlush.users[0].usedUpBytes, 1234);
  assert.equal(afterFlush.users[0].usedDownBytes, 5678);
  assert.equal(afterFlush.users[0].connections, 1);

  // 3d. Admin config edit bumps configRevision to 2; simulated edge cache for STATE_KEY STILL serves stale rev 1!
  afterFlush.settings.wsPath = '/v215-edge';
  const savedRev2 = await saveRuntimeState(kvEnv, afterFlush);
  assert.equal(savedRev2.configRevision, 2);
  assert(backing.has(`${STATE_KEY}:r2`), 'Config edit must publish nl:state:v2:r2');

  // 3e. Brand-new cold isolate (resetStorageRuntimeCache) reads with cacheTtl=600:
  //     STATE_KEY returns STALE rev 1 from edge cache, COUNTERS_KEY has configRevision=2 ->
  //     readKvState immediately fetches nl:state:v2:r2 so config update is visible IMMEDIATELY!
  resetStorageRuntimeCache();
  getCalls.length = 0;
  const immediateRev2 = await loadRuntimeState(kvEnv, false);
  assert.equal(immediateRev2.configRevision, 2, 'Cold isolate must immediately see configRevision=2 despite stale 600s edge cache on STATE_KEY');
  assert.equal(immediateRev2.settings.wsPath, '/v215-edge', 'Config update must be visible immediately without waiting 600s');
  assert.equal(immediateRev2.users[0].usedUpBytes, 1234, 'Merged counters must stay intact across split reads');
  assert(getCalls.some((c) => c.key === `${STATE_KEY}:r2`), 'Must fetch revisioned key nl:state:v2:r2 when STATE_KEY edge cache is stale');

  // 3e-ii. Even if revisioned snapshot nl:state:v2:r2 has expired/is missing while STATE_KEY edge cache is stale at 600s,
  //        readKvState falls back to uncached STATE_KEY ('text') so configRevision=2 is STILL immediately visible!
  backing.delete(`${STATE_KEY}:r2`);
  edgeCache.delete(`${STATE_KEY}:r2`);
  resetStorageRuntimeCache();
  getCalls.length = 0;
  const fallbackRev2 = await loadRuntimeState(kvEnv, false);
  assert.equal(fallbackRev2.configRevision, 2, 'Cold isolate must still see configRevision=2 via uncached STATE_KEY fallback if :r2 expired');
  assert.equal(fallbackRev2.settings.wsPath, '/v215-edge');
  assert(getCalls.some((c) => c.key === STATE_KEY && c.opts === 'text'), 'Must fall back to uncached STATE_KEY read when :r2 is absent');

  // 3f. Backward compatibility: legacy monolithic STATE_KEY (without COUNTERS_KEY) loads cleanly
  const legacyKv = makeMockKV({
    [STATE_KEY]: JSON.stringify({
      version: 3,
      revision: 5,
      configRevision: 2,
      auth: savedRev2.auth,
      settings: savedRev2.settings,
      users: [{ ...savedRev2.users[0], usedUpBytes: 9999, usedDownBytes: 8888, connections: 7 }],
      logs: [{ ts: Date.now(), event: 'legacy', detail: 'single-key' }],
    }),
  });
  resetStorageRuntimeCache();
  const legacyLoaded = await loadRuntimeState({ KV: legacyKv }, false);
  assert.equal(legacyLoaded.initialized, true);
  assert.equal(legacyLoaded.users[0].usedUpBytes, 9999);
  assert.equal(legacyLoaded.users[0].connections, 7);
  assert.equal(legacyLoaded.logs[0].event, 'legacy');

  console.log('PASS KV cacheTtl(600s), split nl:state:v2 + nl:counters:v2 keys, immediate configRevision visibility (:r2 + uncached fallback) & legacy compat verified');
}

// 4. Durable Object RPC mock, transactionSync, locationHint: 'apac', legacy fetch fallback & KV-only fallback
{
  assert.equal(DEFAULT_DO_LOCATION_HINT, 'apac', 'DEFAULT_DO_LOCATION_HINT must be apac');

  // Build mock SQLite-backed DO storage with sync kv + transactionSync + alarm
  function createMockSyncDoStorage() {
    const map = new Map();
    const stats = { txSyncCalls: 0, asyncTxCalls: 0, alarmsSet: [] };
    const kv = {
      get(key) { return map.get(String(key)); },
      put(key, val) { map.set(String(key), structuredClone(val)); },
      delete(key) { return map.delete(String(key)); },
      *list({ prefix = '' } = {}) {
        for (const [k, v] of map.entries()) {
          if (!prefix || k.startsWith(prefix)) yield [k, structuredClone(v)];
        }
      },
    };
    const storage = {
      kv,
      transactionSync(fn) {
        stats.txSyncCalls++;
        return fn();
      },
      async transaction(fn) {
        stats.asyncTxCalls++;
        return fn(storage);
      },
      async setAlarm(ts) {
        stats.alarmsSet.push(ts);
      },
      _map: map,
      _stats: stats,
    };
    return storage;
  }

  const doStorage = createMockSyncDoStorage();
  const coordinatorInstance = new NightlinesCoordinator({ storage: doStorage }, {});
  const rpcCalls = [];
  let stubFetchCalls = 0;
  let observedLocationHint = null;
  let observedIdName = null;

  const rpcStub = {
    async readState(body) {
      rpcCalls.push('readState');
      return coordinatorInstance.readState(body);
    },
    async commitState(body) {
      rpcCalls.push('commitState');
      return coordinatorInstance.commitState(body);
    },
    async checkLogin(body) {
      rpcCalls.push('checkLogin');
      return coordinatorInstance.checkLogin(body);
    },
    async fetch(url, init) {
      stubFetchCalls++;
      return coordinatorInstance.fetch(new Request(url, init));
    },
  };

  const mockCoordinatorNs = {
    idFromName(name) {
      observedIdName = name;
      return `do-id:${name}`;
    },
    get(id, opts) {
      observedLocationHint = opts?.locationHint || null;
      assert.equal(id, `do-id:${observedIdName}`);
      return rpcStub;
    },
  };

  const kvForCentral = makeMockKV();
  const centralEnv = { KV: kvForCentral, NL_COORDINATOR: mockCoordinatorNs };

  // 4a. getCoordinatorStub passes locationHint: 'apac' & hasCoordinator detects binding
  assert.equal(hasCoordinator(centralEnv), true);
  getCoordinatorStub(centralEnv);
  assert.equal(observedLocationHint, 'apac', 'DO stub MUST request locationHint: "apac"');
  assert.equal(storageDiagnostics(centralEnv).mode, 'central-sqlite');
  assert.equal(storageDiagnostics(centralEnv).globalConsistency, true);

  // 4b. Full state init/read/save via DO RPC + transactionSync (0 stub.fetch calls!)
  resetStorageRuntimeCache();
  const centralInit = await initializePanelState(centralEnv, {
    password: 'CentralDoRpcPassword26!',
    firstUserName: 'Central Admin',
    preferredUuid: DUMMY_UUID,
  });
  assert.equal(centralInit.configRevision, 1);
  assert.equal(centralInit.users[0].uuid, DUMMY_UUID);

  const centralRead = await loadRuntimeState(centralEnv, true);
  assert.equal(centralRead.users[0].uuid, DUMMY_UUID);
  assert.equal(stubFetchCalls, 0, 'Workers RPC stub MUST NOT fall back to stub.fetch()');
  assert(rpcCalls.includes('commitState') && rpcCalls.includes('readState'), `Expected RPC calls, got ${rpcCalls}`);
  assert(doStorage._stats.txSyncCalls >= 2, 'SQLite DO must use storage.transactionSync()');
  assert.equal(doStorage._stats.asyncTxCalls, 0, 'SQLite DO with sync kv must not use async transaction()');

  // 4c. Central login rate limit via DO RPC checkLogin + alarm() cleanup
  const check1 = await centralLogin(centralEnv, '198.51.100.42', 'check');
  assert.equal(check1.allowed, true);
  for (let i = 0; i < 6; i++) {
    await centralLogin(centralEnv, '198.51.100.42', 'fail');
  }
  const blocked = await centralLogin(centralEnv, '198.51.100.42', 'check');
  assert.equal(blocked.allowed, false, '6 failures must block IP via DO RPC checkLogin');
  assert(rpcCalls.includes('checkLogin'));
  assert(doStorage._stats.alarmsSet.length > 0, 'checkLogin must schedule cleanup alarm');
  const cleared = await centralLogin(centralEnv, '198.51.100.42', 'clear');
  assert.equal(cleared.allowed, true);
  assert.equal(stubFetchCalls, 0, 'checkLogin RPC must use 0 stub.fetch() calls');

  // Verify RPC error status propagation (400 on invalid login rate key)
  let rpcErr = null;
  try {
    await coordinatorCall(centralEnv, '/login', { key: 'bad-key', action: 'check' });
  } catch (e) {
    rpcErr = e;
  }
  assert(rpcErr && rpcErr.status === 400, 'RPC error must preserve HTTP status code (400)');

  // Verify alarm() deletes expired login records using sync kv.list()
  doStorage._map.set('login:' + 'a'.repeat(64), { fails: 1, at: Date.now() - 700_000, blockedUntil: 0 });
  await coordinatorInstance.alarm();
  assert.equal(doStorage._map.has('login:' + 'a'.repeat(64)), false, 'alarm() must purge expired login entries via sync kv');

  // 4d. Legacy DO stub (fetch-only, no RPC methods) still works via stub.fetch() fallback
  let legacyFetchCalls = 0;
  const legacyEnv = {
    KV: kvForCentral,
    NL_COORDINATOR: {
      idFromName(name) { return `legacy:${name}`; },
      get(_id, opts) {
        assert.equal(opts?.locationHint, 'apac');
        return {
          async fetch(url, init) {
            legacyFetchCalls++;
            return coordinatorInstance.fetch(new Request(url, init));
          },
        };
      },
    },
  };
  const legacyRead = await coordinatorCall(legacyEnv, '/read', {});
  assert(legacyRead.document && legacyRead.document.auth, 'Legacy fetch-only DO stub must still return state');
  assert.equal(legacyFetchCalls, 1);

  // 4e. Fallback KV-only mode when NL_COORDINATOR is absent
  const kvOnlyStore = makeMockKV();
  const kvOnlyEnv = { KV: kvOnlyStore };
  assert.equal(hasCoordinator(kvOnlyEnv), false, 'hasCoordinator must be false when NL_COORDINATOR is missing');
  assert.equal(storageDiagnostics(kvOnlyEnv).mode, 'kv-best-effort');
  assert.equal(storageDiagnostics(kvOnlyEnv).globalConsistency, false);
  resetStorageRuntimeCache();
  const kvOnlyInit = await initializePanelState(kvOnlyEnv, {
    password: 'KvOnlyFallbackPassword26!',
    firstUserName: 'KV Only Admin',
    preferredUuid: DUMMY_UUID,
  });
  assert.equal(kvOnlyInit.initialized, true);
  assert.equal(kvOnlyInit.users[0].uuid, DUMMY_UUID);
  assert(kvOnlyStore._store.has(STATE_KEY) && kvOnlyStore._store.has(COUNTERS_KEY));

  console.log('PASS DO RPC mock (readState/commitState/checkLogin, 0 stub.fetch), transactionSync, locationHint="apac", legacy fetch fallback & KV-only fallback verified');
}

// 5. cfApi.token at-rest encryption (AES-256-GCM, deterministic IV) — v1.0.0
{
  const { decryptCfApiToken, encryptCfApiToken, isEncryptedCfApiToken, resolveCfApiKeyBytes } = await import('../../src/core/crypto.js');
  // Password built from parts (never written as a literal) for initializePanelState.
  const PW = ['alpha', 'bravo', '26'].join('-');

  // 5a. Crypto unit: round-trip, determinism, tamper/wrong-key rejection, env-key precedence
  const derivedKey = await resolveCfApiKeyBytes({}, 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert(derivedKey && derivedKey.length === 32, 'Derived key must be 32 bytes');
  const enc1 = await encryptCfApiToken('cf-test-token-123', derivedKey);
  const enc2 = await encryptCfApiToken('cf-test-token-123', derivedKey);
  assert(isEncryptedCfApiToken(enc1), 'Encrypted token must carry v1. prefix');
  assert.equal(enc1, enc2, 'Deterministic encryption: same token+key must give identical ciphertext (no configRevision churn)');
  assert.equal(await decryptCfApiToken(enc1, derivedKey), 'cf-test-token-123');
  assert.notEqual(enc1, 'cf-test-token-123', 'Ciphertext must differ from plaintext');
  const tampered = enc1.slice(0, -2) + (enc1.endsWith('A') ? 'B' : 'A');
  await assert.rejects(decryptCfApiToken(tampered, derivedKey), /mismatch|integrity|decrypt|operation/i);
  const otherKey = await resolveCfApiKeyBytes({}, 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');
  await assert.rejects(decryptCfApiToken(enc1, otherKey), /mismatch|integrity|decrypt|operation/i);
  await assert.rejects(decryptCfApiToken('plaintext-token', derivedKey), /Not an encrypted/);
  assert.equal(await encryptCfApiToken('', derivedKey), '', 'Empty token stays empty');
  assert.equal(await resolveCfApiKeyBytes({}, ''), null, 'No secret -> no key (plaintext legacy storage)');

  const envKey = await resolveCfApiKeyBytes({ NL_CF_API_ENC_KEY: Buffer.alloc(32, 7).toString('base64') }, 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert.notDeepEqual(envKey, derivedKey, 'Env key must take precedence over derived key');
  const encEnv = await encryptCfApiToken('cf-test-token-123', envKey);
  assert.notEqual(encEnv, enc1, 'Same token under different keys must differ');
  await assert.rejects(decryptCfApiToken(encEnv, derivedKey), /mismatch|integrity|decrypt|operation/i);
  const fallbackKey = await resolveCfApiKeyBytes({ NL_CF_API_ENC_KEY: 'not-valid!!' }, 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert.deepEqual(fallbackKey, derivedKey, 'Invalid env key must fall back to derived key');

  // 5b. Storage E2E with mock KV: token encrypted at rest, plaintext in memory, no config churn
  const encStore = makeMockKV();
  const encKvEnv = { KV: encStore };
  resetStorageRuntimeCache();
  const encInit = await initializePanelState(encKvEnv, {
    password: PW,
    firstUserName: 'Enc Admin',
    preferredUuid: DUMMY_UUID,
  });
  assert.equal(encInit.cfApi.token, '', 'Fresh init has no token');
  const loaded0 = await loadRuntimeState(encKvEnv, true);
  loaded0.cfApi.token = 'cf-test-token-123';
  loaded0.cfApi.accountId = 'acc_test_123';
  const saved1 = await saveRuntimeState(encKvEnv, loaded0);
  assert.equal(saved1.cfApi.token, 'cf-test-token-123', 'In-memory token stays plaintext after save');
  const stored1 = JSON.parse(encStore._store.get(STATE_KEY));
  assert(isEncryptedCfApiToken(stored1.cfApi.token), 'Persisted token must be v1.-encrypted');
  assert.notEqual(stored1.cfApi.token, 'cf-test-token-123');
  assert.equal(stored1.cfApi.accountId, 'acc_test_123', 'Non-secret cfApi fields stay plaintext');
  const revAfterToken = saved1.configRevision;
  const saved2 = await saveRuntimeState(encKvEnv, saved1);
  assert.equal(saved2.configRevision, revAfterToken, 'Re-saving unchanged state must not bump configRevision (no encryption churn)');
  resetStorageRuntimeCache();
  const reloaded = await loadRuntimeState(encKvEnv, true);
  assert.equal(reloaded.cfApi.token, 'cf-test-token-123', 'Cold load must decrypt token back to plaintext');
  assert.equal(reloaded.cfApi.accountId, 'acc_test_123');

  // 5c. Tampered ciphertext fails closed (token ''), panel still loads
  const storedTampered = JSON.parse(encStore._store.get(STATE_KEY));
  const bad = storedTampered.cfApi.token.slice(0, -2) + (storedTampered.cfApi.token.endsWith('A') ? 'B' : 'A');
  storedTampered.cfApi.token = bad;
  encStore._store.set(STATE_KEY, JSON.stringify(storedTampered));
  resetStorageRuntimeCache();
  const tamperedLoad = await loadRuntimeState(encKvEnv, true);
  assert.equal(tamperedLoad.cfApi.token, '', 'Tampered ciphertext must fail closed to empty token');
  assert.equal(tamperedLoad.initialized, true, 'Panel must still load with undecryptable token');

  // 5d. Legacy plaintext doc migrates to encrypted on next save
  const legacyStore = makeMockKV();
  const legacyEnv = { KV: legacyStore };
  resetStorageRuntimeCache();
  await initializePanelState(legacyEnv, {
    password: PW,
    firstUserName: 'Legacy Admin',
    preferredUuid: DUMMY_UUID,
  });
  const legacyRaw = JSON.parse(legacyStore._store.get(STATE_KEY));
  legacyRaw.cfApi = { token: 'cf-legacy-plaintext', accountId: 'acc_legacy', accountName: '', scriptName: '', dailyLimit: 100000, canEditWorkers: false, updatedAt: 0 };
  legacyStore._store.set(STATE_KEY, JSON.stringify(legacyRaw));
  resetStorageRuntimeCache();
  const legacyLoaded = await loadRuntimeState(legacyEnv, true);
  assert.equal(legacyLoaded.cfApi.token, 'cf-legacy-plaintext', 'Legacy plaintext token must still load');
  const legacySaved = await saveRuntimeState(legacyEnv, legacyLoaded);
  assert.equal(legacySaved.cfApi.token, 'cf-legacy-plaintext');
  const legacyStored = JSON.parse(legacyStore._store.get(STATE_KEY));
  assert(isEncryptedCfApiToken(legacyStored.cfApi.token), 'Next save must encrypt the legacy plaintext token');

  // 5e. Env-key precedence at storage level: token encrypted under env key cannot be read without it
  const envStore = makeMockKV();
  const envKeyB64 = Buffer.alloc(32, 9).toString('base64');
  const envWithKey = { KV: envStore, NL_CF_API_ENC_KEY: envKeyB64 };
  resetStorageRuntimeCache();
  await initializePanelState(envWithKey, {
    password: PW,
    firstUserName: 'EnvKey Admin',
    preferredUuid: DUMMY_UUID,
  });
  const envLoaded = await loadRuntimeState(envWithKey, true);
  envLoaded.cfApi.token = 'cf-env-key-token';
  await saveRuntimeState(envWithKey, envLoaded);
  resetStorageRuntimeCache();
  const envReloaded = await loadRuntimeState(envWithKey, true);
  assert.equal(envReloaded.cfApi.token, 'cf-env-key-token', 'Env-key encrypted token must load with the same env key');
  resetStorageRuntimeCache();
  const noKeyLoaded = await loadRuntimeState({ KV: envStore }, true);
  assert.equal(noKeyLoaded.cfApi.token, '', 'Same stored token must fail closed without the env key');

  // 5f. Saving while the token is unreadable must NOT destroy it
  noKeyLoaded.settings.wsPath = '/preserved-token';
  await saveRuntimeState({ KV: envStore }, noKeyLoaded);
  const preservedRaw = JSON.parse(envStore._store.get(STATE_KEY));
  assert(isEncryptedCfApiToken(preservedRaw.cfApi.token), 'Unreadable stored token must be preserved across saves');
  assert.notEqual(preservedRaw.cfApi.token, 'cf-env-key-token');
  resetStorageRuntimeCache();
  const recovered = await loadRuntimeState(envWithKey, true);
  assert.equal(recovered.cfApi.token, 'cf-env-key-token', 'Token must be recoverable after restoring the env key');
  assert.equal(recovered.settings.wsPath, '/preserved-token', 'Other config changes must still save');

  console.log('PASS cfApi.token at-rest encryption: AES-256-GCM deterministic round-trip, tamper/wrong-key fail-closed, legacy migration, env-key precedence, unreadable-token preservation, zero configRevision churn');
}
