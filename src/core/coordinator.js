import { ENC } from './crypto.js';
import { mergeCommit } from './state-commit.js';

export const DEFAULT_DO_LOCATION_HINT = 'apac';

let BaseDurableObject = class {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
};
try {
  const spec = ['cloudflare', 'workers'].join(':');
  const mod = await import(spec);
  if (mod && typeof mod.DurableObject === 'function') {
    BaseDurableObject = mod.DurableObject;
  }
} catch {
  /* Plain Node.js import fallback; Cloudflare Workers runtime provides cloudflare:workers */
}

function hasSyncKv(storage) {
  return Boolean(
    storage &&
    storage.kv &&
    typeof storage.kv.get === 'function' &&
    typeof storage.kv.put === 'function' &&
    typeof storage.kv.delete === 'function' &&
    typeof storage.transactionSync === 'function'
  );
}

function applyLoginSync(kv, body, now) {
  if (!/^[a-f0-9]{64}$/.test(body?.key || '')) {
    const e = Error('Invalid rate key');
    e.status = 400;
    throw e;
  }
  const key = 'login:' + body.key;
  let rec = kv.get(key) || { fails: 0, at: now, blockedUntil: 0 };
  if (body.action === 'clear') {
    kv.delete(key);
    return { result: { allowed: true }, alarmAt: 0 };
  }
  if (now - rec.at > 600000 && now >= rec.blockedUntil) {
    rec = { fails: 0, at: now, blockedUntil: 0 };
  }
  let alarmAt = 0;
  if (body.action === 'check' && now >= rec.blockedUntil) {
    rec.at = now;
    rec.attempts = (rec.attempts || 0) + 1;
    if (rec.attempts > 6) rec.blockedUntil = now + 600000;
    kv.put(key, rec);
    alarmAt = now + 660000;
  }
  if (body.action === 'fail') {
    rec.fails++;
    rec.at = now;
    if (rec.fails >= 6) rec.blockedUntil = now + 600000;
    kv.put(key, rec);
    alarmAt = now + 660000;
  }
  return {
    result: {
      allowed: now >= rec.blockedUntil,
      retrySec: Math.max(1, Math.ceil((rec.blockedUntil - now) / 1000)),
    },
    alarmAt,
  };
}

/* Optional SQLite-backed Durable Object with Workers RPC & sync storage; internal binding only, never a public API. */
export class NightlinesCoordinator extends BaseDurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (!this.ctx) this.ctx = ctx;
    if (!this.env) this.env = env;
  }

  async readState(body = {}) {
    try {
      const storage = this.ctx.storage;
      if (hasSyncKv(storage)) {
        return storage.transactionSync(() => {
          let doc = storage.kv.get('state');
          if (!doc && body?.seed?.auth) {
            doc = body.seed;
            storage.kv.put('state', doc);
          }
          return { document: doc || null };
        });
      }
      return await storage.transaction(async (tx) => {
        let doc = await tx.get('state');
        if (!doc && body?.seed?.auth) {
          doc = body.seed;
          await tx.put('state', doc);
        }
        return { document: doc || null };
      });
    } catch (e) {
      return { __rpcError: true, error: String(e?.message || e), status: e?.status || 500 };
    }
  }

  async commitState(body = {}) {
    try {
      const storage = this.ctx.storage;
      if (hasSyncKv(storage)) {
        return storage.transactionSync(() => {
          const current = storage.kv.get('state');
          const next = mergeCommit(current, body?.base, body?.wanted, body?.events);
          storage.kv.put('state', next);
          return { document: next };
        });
      }
      return await storage.transaction(async (tx) => {
        const current = await tx.get('state');
        const next = mergeCommit(current, body?.base, body?.wanted, body?.events);
        await tx.put('state', next);
        return { document: next };
      });
    } catch (e) {
      return { __rpcError: true, error: String(e?.message || e), status: e?.status || 500 };
    }
  }

  async checkLogin(body = {}) {
    try {
      const storage = this.ctx.storage;
      const now = Date.now();
      if (hasSyncKv(storage)) {
        const { result, alarmAt } = storage.transactionSync(() => applyLoginSync(storage.kv, body, now));
        if (alarmAt && typeof storage.setAlarm === 'function') {
          await storage.setAlarm(alarmAt);
        }
        return result;
      }
      return await storage.transaction(async (tx) => {
        if (!/^[a-f0-9]{64}$/.test(body?.key || '')) {
          const e = Error('Invalid rate key');
          e.status = 400;
          throw e;
        }
        const key = 'login:' + body.key;
        let rec = (await tx.get(key)) || { fails: 0, at: now, blockedUntil: 0 };
        if (body.action === 'clear') {
          await tx.delete(key);
          return { allowed: true };
        }
        if (now - rec.at > 600000 && now >= rec.blockedUntil) {
          rec = { fails: 0, at: now, blockedUntil: 0 };
        }
        if (body.action === 'check' && now >= rec.blockedUntil) {
          rec.at = now;
          rec.attempts = (rec.attempts || 0) + 1;
          if (rec.attempts > 6) rec.blockedUntil = now + 600000;
          await tx.put(key, rec);
          await tx.setAlarm(now + 660000);
        }
        if (body.action === 'fail') {
          rec.fails++;
          rec.at = now;
          if (rec.fails >= 6) rec.blockedUntil = now + 600000;
          await tx.put(key, rec);
          await tx.setAlarm(now + 660000);
        }
        return {
          allowed: now >= rec.blockedUntil,
          retrySec: Math.max(1, Math.ceil((rec.blockedUntil - now) / 1000)),
        };
      });
    } catch (e) {
      return { __rpcError: true, error: String(e?.message || e), status: e?.status || 500 };
    }
  }

  async getStatus() {
    return {
      ok: true,
      rpc: true,
      syncKv: hasSyncKv(this.ctx?.storage),
      locationHint: DEFAULT_DO_LOCATION_HINT,
    };
  }

  async fetch(request) {
    try {
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const body = await request.json();
      const path = new URL(request.url).pathname;
      let result;
      if (path === '/read') result = await this.readState(body);
      else if (path === '/commit') result = await this.commitState(body);
      else if (path === '/login') result = await this.checkLogin(body);
      else if (path === '/status') result = await this.getStatus();
      else return Response.json({ error: 'Unknown internal operation' }, { status: 500 });
      if (result && result.__rpcError) {
        return Response.json({ error: result.error }, { status: result.status || 500 });
      }
      return Response.json(result);
    } catch (e) {
      return Response.json({ error: String(e?.message || e) }, { status: e?.status || 500 });
    }
  }

  async alarm() {
    const now = Date.now();
    const storage = this.ctx.storage;
    if (hasSyncKv(storage) && typeof storage.kv.list === 'function') {
      const live = storage.transactionSync(() => {
        let hasLive = false;
        for (const [key, r] of storage.kv.list({ prefix: 'login:' })) {
          if (now - r.at > 600000 && now >= r.blockedUntil) storage.kv.delete(key);
          else hasLive = true;
        }
        return hasLive;
      });
      if (live && typeof storage.setAlarm === 'function') await storage.setAlarm(now + 660000);
      return;
    }
    const rows = await storage.list({ prefix: 'login:' });
    let live = false;
    for (const [key, r] of rows) {
      if (now - r.at > 600000 && now >= r.blockedUntil) await storage.delete(key);
      else live = true;
    }
    if (live) await storage.setAlarm(now + 660000);
  }
}

const RPC_METHOD_MAP = {
  '/read': 'readState',
  '/commit': 'commitState',
  '/login': 'checkLogin',
  '/status': 'getStatus',
};

export function hasCoordinator(env) {
  return !!env?.NL_COORDINATOR?.idFromName;
}

export function getCoordinatorStub(env) {
  const ns = env.NL_COORDINATOR;
  const id = ns.idFromName(env.NL_STATE_ID || 'nightlines-state-v1');
  return ns.get(id, { locationHint: DEFAULT_DO_LOCATION_HINT });
}

export async function coordinatorCall(env, path, body = {}) {
  const stub = getCoordinatorStub(env);
  const method = RPC_METHOD_MAP[path];
  if (method && typeof stub?.[method] === 'function') {
    const data = await stub[method](body);
    if (data && data.__rpcError) {
      const e = Error(data.error || 'Central storage unavailable');
      e.status = data.status || 500;
      throw e;
    }
    return data;
  }
  const r = await stub.fetch('https://internal' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) {
    const e = Error(data.error || 'Central storage unavailable');
    e.status = r.status;
    throw e;
  }
  return data;
}

export async function centralLogin(env, ip, action) {
  const bytes = ENC.encode('nightlines-login:' + ip);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const key = Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join('');
  return coordinatorCall(env, '/login', { key, action });
}
