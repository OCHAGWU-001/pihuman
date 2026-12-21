'use strict';
// Optional durable store (Isaac, 21 Dec 2026): Upstash Redis over its REST
// API, configured by UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
// (or the Vercel Marketplace aliases KV_REST_API_URL + KV_REST_API_TOKEN)
// (server env, never client, never committed). Production and Preview must
// use SEPARATE Upstash databases (Mainnet records must never mix with
// Testnet); keys are also namespaced by network as a second guard.
//
// Graceful fallback: with either env var missing/invalid, or Redis
// unreachable/timing out, every method resolves to a "not stored" result
// instead of throwing — the app keeps working exactly as before
// (device-local records + PI_ADMIN_ALERT logs only). No uid, token or
// record content is ever written to logs here.
const crypto = require('crypto');

const STORE_TIMEOUT_MS = 3000;
const KEY_PREFIX = 'hm:v1';

// Env names: UPSTASH_REDIS_REST_URL/TOKEN, or the Vercel Marketplace
// aliases KV_REST_API_URL/KV_REST_API_TOKEN (injected by the Upstash
// integration). UPSTASH_* wins when both are set; a mixed pair also works.
function storeEnv(env) {
  const e = env || {};
  return {
    url: String(e.UPSTASH_REDIS_REST_URL || e.KV_REST_API_URL || '').trim(),
    token: String(e.UPSTASH_REDIS_REST_TOKEN || e.KV_REST_API_TOKEN || '').trim(),
  };
}
function storeConfigured(env) {
  const { url, token } = storeEnv(env);
  if (!url || !token) return false;
  try {
    const parsed = new URL(url);
    const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    return parsed.protocol === 'https:' || (local && parsed.protocol === 'http:');
  } catch (err) { return false; }
}
function networkNamespace(env) {
  const e = env || {};
  const raw = String(e.PI_NETWORK || (e.VERCEL_ENV === 'preview' ? 'testnet' : 'mainnet')).toLowerCase();
  return raw === 'testnet' ? 'testnet' : 'mainnet';
}
// Index keys for a user never embed the raw uid (server-only value).
function uidIndexId(uid) {
  return crypto.createHash('sha256').update(String(uid || '')).digest('hex').slice(0, 32);
}
function cleanId(id) {
  return String(id || '').replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 128);
}

function createStore(deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const fetchImpl = d.fetch || global.fetch;
  const timeoutMs = d.timeoutMs || STORE_TIMEOUT_MS;
  const configured = storeConfigured(env) && typeof fetchImpl === 'function';
  const resolved = storeEnv(env);
  const base = resolved.url.replace(/\/+$/, '');
  const token = resolved.token;
  const ns = `${KEY_PREFIX}:${networkNamespace(env)}`;
  const key = (kind, id) => `${ns}:${kind}:${cleanId(id)}`;
  const indexKey = (name) => `${ns}:index:${cleanId(name)}`;

  // One REST round-trip: POST [command, ...args] -> {result} / {error}.
  // Any failure (network, timeout, HTTP, Redis error) returns {ok:false};
  // callers treat that as "not stored", never as a payment blocker.
  async function command(args) {
    if (!configured) return { ok: false, code: 'store_not_configured', result: null };
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const r = await fetchImpl(base, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: ctrl ? ctrl.signal : undefined,
      });
      const data = r && typeof r.json === 'function' ? await r.json().catch(() => null) : null;
      if (!r || !r.ok || !data || data.error) {
        return { ok: false, code: 'store_unavailable', result: null };
      }
      return { ok: true, code: null, result: data.result === undefined ? null : data.result };
    } catch (e) {
      return { ok: false, code: e && e.name === 'AbortError' ? 'store_timeout' : 'store_unavailable', result: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function pipeline(commands) {
    if (!configured) return { ok: false, code: 'store_not_configured', results: [] };
    if (!commands.length) return { ok: true, code: null, results: [] };
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const r = await fetchImpl(`${base}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commands),
        signal: ctrl ? ctrl.signal : undefined,
      });
      const data = r && typeof r.json === 'function' ? await r.json().catch(() => null) : null;
      if (!r || !r.ok || !Array.isArray(data)) {
        return { ok: false, code: 'store_unavailable', results: [] };
      }
      return { ok: true, code: null, results: data.map(x => (x && !x.error ? x.result : null)) };
    } catch (e) {
      return { ok: false, code: e && e.name === 'AbortError' ? 'store_timeout' : 'store_unavailable', results: [] };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function parseJson(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(String(raw)); } catch (e) { return null; }
  }

  return {
    configured,
    network: networkNamespace(env),
    key, indexKey,
    // -> {ok, code, value|null}; ok:false means store absent/unreachable.
    async getJSON(kind, id) {
      const r = await command(['GET', key(kind, id)]);
      return { ok: r.ok, code: r.code, value: r.ok ? parseJson(r.result) : null };
    },
    // -> {ok, code, stored}; opts.ttlSec adds EX (cache/tombstone expiry).
    async setJSON(kind, id, value, opts) {
      const args = ['SET', key(kind, id), JSON.stringify(value)];
      if (opts && opts.ttlSec) args.push('EX', String(Math.max(1, Math.floor(opts.ttlSec))));
      const r = await command(args);
      return { ok: r.ok, code: r.code, stored: r.ok && r.result === 'OK' };
    },
    async del(kind, id) {
      const r = await command(['DEL', key(kind, id)]);
      return { ok: r.ok, code: r.code, stored: r.ok };
    },
    async expire(kind, id, ttlSec) {
      const r = await command(['EXPIRE', key(kind, id), String(Math.max(1, Math.floor(ttlSec)))]);
      return { ok: r.ok, code: r.code, stored: r.ok };
    },
    // Raw pipeline (each command still counts against the Upstash quota;
    // this only saves round-trips). -> {ok, code, results}
    pipelineRaw: pipeline,
    // Atomic Lua (EVAL): one command, no check-then-set race.
    async evalRaw(script, keys, args) {
      const r = await command(['EVAL', script, String(keys.length), ...keys, ...(args || [])]);
      return { ok: r.ok, code: r.code, result: r.result };
    },
    // Distributed lock: SET NX PX with a random token; release only via
    // compare-and-delete Lua so an expired-then-reacquired lock is never
    // deleted by its previous holder. -> {ok, code, acquired, token}
    async acquireLock(name, ttlMs) {
      const token = crypto.randomBytes(16).toString('hex');
      const r = await command(['SET', `${ns}:lock:${cleanId(name)}`, token,
        'NX', 'PX', String(Math.max(1000, Math.floor(ttlMs || 15000)))]);
      return { ok: r.ok, code: r.code, acquired: r.ok && r.result === 'OK', token };
    },
    async releaseLock(name, token) {
      if (!token) return { ok: true, code: null, stored: false };
      const r = await command(['EVAL',
        "-- hm-lock-release-v1\nif redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        '1', `${ns}:lock:${cleanId(name)}`, String(token)]);
      return { ok: r.ok, code: r.code, stored: r.ok };
    },
    // Atomic create-if-absent (idempotent queue/mission creation).
    // -> {ok, code, stored, created}
    async setJSONIfAbsent(kind, id, value) {
      const r = await command(['SET', key(kind, id), JSON.stringify(value), 'NX']);
      return { ok: r.ok, code: r.code, stored: r.ok, created: r.ok && r.result === 'OK' };
    },
    async addToIndex(name, id) {
      const r = await command(['SADD', indexKey(name), cleanId(id)]);
      return { ok: r.ok, code: r.code, stored: r.ok };
    },
    async removeFromIndex(name, id) {
      const r = await command(['SREM', indexKey(name), cleanId(id)]);
      return { ok: r.ok, code: r.code, stored: r.ok };
    },
    // Read an index set and fetch records in one pipeline. SMEMBERS
    // returns the WHOLE set (unbounded as the index grows) and slice()
    // picks an arbitrary subset — prefer listJSONSorted for hot paths;
    // this remains for legacy backfill + admin counts. `total` is the
    // full index size so callers can flag truncation.
    // -> {ok, code, values:[record,...], total}
    async listJSON(kind, indexName, cap) {
      const limit = Math.max(1, Math.min(Number(cap) || 200, 500));
      const members = await command(['SMEMBERS', indexKey(indexName)]);
      if (!members.ok) return { ok: false, code: members.code, values: [], total: 0 };
      const all = Array.isArray(members.result) ? members.result : [];
      const ids = all.slice(0, limit);
      if (!ids.length) return { ok: true, code: null, values: [], total: 0 };
      const got = await pipeline(ids.map(id => ['GET', key(kind, id)]));
      if (!got.ok) return { ok: false, code: got.code, values: [], total: all.length };
      return { ok: true, code: null, values: got.results.map(parseJson).filter(Boolean), total: all.length };
    },
    // Sorted index (score = createdAt ms): ZREVRANGE reads only the
    // newest `cap` ids, so list cost stays bounded as records grow.
    async addToSortedIndex(name, id, score) {
      const r = await command(['ZADD', indexKey(name), String(Number(score) || 0), cleanId(id)]);
      return { ok: r.ok, code: r.code, stored: r.ok };
    },
    async listJSONSorted(kind, indexName, cap) {
      const limit = Math.max(1, Math.min(Number(cap) || 50, 500));
      const range = await command(['ZREVRANGE', indexKey(indexName), '0', String(limit - 1)]);
      if (!range.ok) return { ok: false, code: range.code, values: [], ids: [] };
      const ids = Array.isArray(range.result) ? range.result : [];
      if (!ids.length) return { ok: true, code: null, values: [], ids: [] };
      const got = await pipeline(ids.map(id => ['GET', key(kind, id)]));
      if (!got.ok) return { ok: false, code: got.code, values: [], ids };
      return { ok: true, code: null, values: got.results.map(parseJson).filter(Boolean), ids };
    },
  };
}

module.exports = { createStore, storeConfigured, storeEnv, networkNamespace, uidIndexId, cleanId, STORE_TIMEOUT_MS };
