'use strict';
// Best-effort per-instance rate limiting + request guards (traffic audit,
// 21 Dec 2026). Deliberately in-memory: a Redis-backed limiter would burn
// the shared free Upstash command budget (500K/mo across 3 apps x
// prod/preview) on every request. Per-instance limits still blunt
// single-source abuse (public board scraping, Pi API quota burn, refund /
// payout hammering); CDN cache headers + the Redis board cache handle
// distributed read traffic. Limits reset when the instance recycles.
const MAX_BODY_BYTES = 16384;

function clientIp(req) {
  const h = (req && req.headers) || {};
  const real = String(h['x-real-ip'] || '').trim();
  if (real) return real.slice(0, 64);
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return (fwd || 'unknown').slice(0, 64);
}

function createRateLimiter(opts) {
  const o = opts || {};
  const limit = Math.max(1, Number(o.limit) || 60);
  const windowMs = Math.max(1000, Number(o.windowMs) || 60000);
  const maxKeys = Math.max(100, Number(o.maxKeys) || 10000);
  const now = o.now || (() => Date.now());
  const buckets = new Map(); // key -> {count, resetAt}
  return {
    limit, windowMs,
    check(key) {
      const t = now();
      if (buckets.size > maxKeys) { // bound memory under IP churn
        for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
        if (buckets.size > maxKeys) buckets.clear(); // fail open briefly
      }
      let b = buckets.get(key);
      if (!b || b.resetAt <= t) { b = { count: 0, resetAt: t + windowMs }; buckets.set(key, b); }
      b.count += 1;
      const ok = b.count <= limit;
      return { ok, retryAfterSec: ok ? 0 : Math.max(1, Math.ceil((b.resetAt - t) / 1000)) };
    },
    _size: () => buckets.size,
  };
}

const limiters = new Map();
function limiterFor(name, limit, windowMs) {
  const key = `${name}:${limit}:${windowMs || 60000}`;
  if (!limiters.has(key)) limiters.set(key, createRateLimiter({ limit, windowMs }));
  return limiters.get(key);
}

// Returns true when the request may proceed; otherwise writes 429 itself.
// depsOverride.rateLimit = {limit, windowMs} overrides (tests), or false
// disables. Returns false after responding.
function rateLimit(req, res, json, name, defaultLimit, depsOverride) {
  const cfg = depsOverride && depsOverride.rateLimit;
  if (cfg === false) return true;
  const limit = (cfg && cfg.limit) || defaultLimit;
  const windowMs = (cfg && cfg.windowMs) || 60000;
  const r = limiterFor(name, limit, windowMs).check(clientIp(req));
  if (r.ok) return true;
  if (res && typeof res.setHeader === 'function') res.setHeader('Retry-After', String(r.retryAfterSec));
  json(res, 429, { error: 'Too many requests — please retry shortly.', code: 'rate_limited', retryAfterSec: r.retryAfterSec });
  return false;
}

// Platform already parsed the body by the time a handler runs, so this
// cannot save parse memory; it rejects oversized payloads before any Pi /
// Redis work and caps what downstream code must handle.
function bodyTooLarge(req, maxBytes) {
  const len = Number(((req && req.headers) || {})['content-length']);
  return Number.isFinite(len) && len > (maxBytes || MAX_BODY_BYTES);
}
function isPlainBody(body) {
  return Boolean(body) && typeof body === 'object' && !Array.isArray(body);
}
// Unknown 5xx detail (upstream bodies, stack-ish messages) never leaves
// the server; known blocker codes / 4xx messages are intentional UX.
function safeError(e) {
  const status = (e && e.status) || 500;
  if (status < 500 || (e && e.code)) return { status, error: String((e && e.message) || 'Request failed').slice(0, 300) };
  return { status, error: 'Internal server error' };
}

module.exports = { createRateLimiter, rateLimit, clientIp, bodyTooLarge, isPlainBody, safeError, MAX_BODY_BYTES };
