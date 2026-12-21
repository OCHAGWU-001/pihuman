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
    // -> {ok, code, stored}
    async setJSON(kind, id, value) {
      const r = await command(['SET', key(kind, id), JSON.stringify(value)]);
      return { ok: r.ok, code: r.code, stored: r.ok && r.result === 'OK' };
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
    // Read an index set and fetch every JSON record in one pipeline.
    // -> {ok, code, values:[record,...]} (missing/corrupt records skipped)
    async listJSON(kind, indexName, cap) {
      const limit = Math.max(1, Math.min(Number(cap) || 200, 500));
      const members = await command(['SMEMBERS', indexKey(indexName)]);
      if (!members.ok) return { ok: false, code: members.code, values: [] };
      const ids = (Array.isArray(members.result) ? members.result : []).slice(0, limit);
      if (!ids.length) return { ok: true, code: null, values: [] };
      const got = await pipeline(ids.map(id => ['GET', key(kind, id)]));
      if (!got.ok) return { ok: false, code: got.code, values: [] };
      return { ok: true, code: null, values: got.results.map(parseJson).filter(Boolean) };
    },
  };
}

module.exports = { createStore, storeConfigured, storeEnv, networkNamespace, uidIndexId, cleanId, STORE_TIMEOUT_MS };
