'use strict';
// Traffic-robustness audit tests (21 Dec 2026): fake Pi + fake Upstash
// only. No network, no real payment is ever made. Command counts below
// are Redis commands (each pipeline entry counts against the shared
// free Upstash quota), not HTTP round-trips.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../api/_store');
const queue = require('../api/_queue');
const { makeMissionsHandler } = require('../api/_missions');
const { makeRefundHandler } = require('../api/_refund');
const { createRateLimiter } = require('../api/_ratelimit');
const { json: realJson, pi: realPi } = require('../api/_pi');

function fakeUpstash() {
  const kv = new Map(); const sets = new Map(); const zsets = new Map(); const cmds = [];
  function run(cmd) {
    cmds.push(cmd);
    const [op, key, ...rest] = cmd;
    if (op === 'GET') return kv.has(key) ? kv.get(key) : null;
    if (op === 'SET') {
      if (rest.includes('NX') && kv.has(key)) return null;
      kv.set(key, rest[0]); return 'OK';
    }
    if (op === 'DEL') { const had = kv.delete(key); return had ? 1 : 0; }
    if (op === 'EXPIRE') return kv.has(key) ? 1 : 0;
    if (op === 'SADD') {
      if (!sets.has(key)) sets.set(key, new Set());
      const before = sets.get(key).size; sets.get(key).add(rest[0]);
      return sets.get(key).size - before;
    }
    if (op === 'SREM') { if (sets.has(key)) sets.get(key).delete(rest[0]); return 1; }
    if (op === 'SMEMBERS') return [...(sets.get(key) || [])];
    if (op === 'ZADD') {
      if (!zsets.has(key)) zsets.set(key, new Map());
      const isNew = !zsets.get(key).has(rest[1]);
      zsets.get(key).set(rest[1], Number(rest[0]));
      return isNew ? 1 : 0;
    }
    if (op === 'ZREM') { if (zsets.has(key)) zsets.get(key).delete(rest[0]); return 1; }
    if (op === 'ZREVRANGE') {
      const entries = [...(zsets.get(key) || new Map()).entries()].sort((a, b) => b[1] - a[1]);
      const stop = Number(rest[1]);
      return entries.slice(Number(rest[0]), stop < 0 ? undefined : stop + 1).map(e => e[0]);
    }
    if (op === 'EVAL') {
      const script = key; const numKeys = Number(rest[0]);
      const ekey = rest[1]; const args = rest.slice(1 + numKeys);
      if (script.includes('hm-lock-release-v1')) {
        if (kv.get(ekey) === args[0]) { kv.delete(ekey); return 1; }
        return 0;
      }
      if (script.includes('hm-queue-patch-v1')) {
        if (!kv.has(ekey)) return null;
        const rec = JSON.parse(kv.get(ekey)); const patch = JSON.parse(args[0]);
        if (rec.status === 'sent' || rec.status === 'manual_sent') return kv.get(ekey);
        Object.assign(rec, patch, { updatedAt: args[1] });
        kv.set(ekey, JSON.stringify(rec)); return kv.get(ekey);
      }
      if (script.includes('hm-queue-attempt-v1')) {
        if (!kv.has(ekey)) return null;
        const rec = JSON.parse(kv.get(ekey));
        if (rec.status === 'sent' || rec.status === 'manual_sent') return kv.get(ekey);
        rec.attempts = (Number(rec.attempts) || 0) + 1;
        rec.status = 'pending'; rec.code = null;
        rec.lastAttemptAt = args[0]; rec.updatedAt = args[0];
        kv.set(ekey, JSON.stringify(rec)); return kv.get(ekey);
      }
      if (script.includes('hm-queue-address-v1')) {
        if (!kv.has(ekey)) return JSON.stringify({ ok: false, code: 'queue_record_missing' });
        const rec = JSON.parse(kv.get(ekey));
        if (String(rec.uid || '') !== args[1]) return JSON.stringify({ ok: false, code: 'payout_address_uid_mismatch', record: rec });
        if (rec.status === 'sent' || rec.status === 'manual_sent') {
          if (rec.payoutAddress === args[0]) return JSON.stringify({ ok: true, changed: false, record: rec });
          return JSON.stringify({ ok: false, code: 'queue_already_paid', record: rec });
        }
        const changed = rec.payoutAddress !== args[0];
        rec.payoutAddress = args[0]; rec.payoutAddressUpdatedAt = args[2]; rec.updatedAt = args[2];
        kv.set(ekey, JSON.stringify(rec));
        return JSON.stringify({ ok: true, changed, record: rec });
      }
      if (script.includes('hm-queue-manual-v1')) {
        if (!kv.has(ekey)) return JSON.stringify({ ok: false, code: 'queue_record_missing' });
        const rec = JSON.parse(kv.get(ekey));
        const want = Number(args[1]);
        const have = Math.floor((Number(rec.amount) || 0) * 10000000 + 0.5);
        if (rec.status === 'sent' || rec.status === 'manual_sent') {
          if (rec.txid === args[0] && have === want) return JSON.stringify({ ok: true, changed: false, record: rec });
          return JSON.stringify({ ok: false, code: 'manual_mark_conflict', record: rec });
        }
        if (rec.status !== 'pending' && rec.status !== 'blocked') return JSON.stringify({ ok: false, code: 'manual_mark_conflict', record: rec });
        if (have !== want) return JSON.stringify({ ok: false, code: 'manual_amount_mismatch', record: rec });
        if (args[3] !== '' && rec.payoutAddress !== args[3]) return JSON.stringify({ ok: false, code: 'manual_address_mismatch', record: rec });
        rec.status = 'manual_sent'; rec.txid = args[0]; rec.code = 'manual_payout_sent';
        rec.sentAt = args[2]; rec.manualSentAt = args[2]; rec.updatedAt = args[2];
        kv.set(ekey, JSON.stringify(rec));
        return JSON.stringify({ ok: true, changed: true, record: rec });
      }
      throw new Error('unknown EVAL script');
    }
    throw new Error('unknown command ' + op);
  }
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (String(url).endsWith('/pipeline')) {
      return { ok: true, status: 200, json: async () => body.map(c => ({ result: run(c) })) };
    }
    return { ok: true, status: 200, json: async () => ({ result: run(body) }) };
  };
  return { kv, sets, zsets, cmds, fetchImpl };
}
const env = { UPSTASH_REDIS_REST_URL: 'https://fake-upstash.invalid', UPSTASH_REDIS_REST_TOKEN: 'test-token' };
function mockRes() {
  return { statusCode: null, headers: {}, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    getHeader(k) { return this.headers[k]; },
    end(b) { this.body = JSON.parse(b); } };
}
const USERS = { 'tok-owner': { uid: 'uid-owner', username: 'owner1' },
  'tok-worker': { uid: 'uid-worker', username: 'worker1' },
  'tok-other': { uid: 'uid-other', username: 'other1' } };
const funding = { identifier: 'pay-1', user_uid: 'uid-owner', amount: 10.5,
  direction: 'user_to_app', network: 'Pi Mainnet',
  metadata: { kind: 'mission_funding', missionId: 'm-100' },
  status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-fund-1' } };
function piImpl() {
  return async (p, opts) => {
    if (p === '/me') {
      const me = USERS[opts && opts.token];
      if (!me) throw Object.assign(new Error('bad token'), { status: 401 });
      return me;
    }
    if (p.startsWith('/payments/')) return funding;
    throw new Error('unexpected pi path ' + p);
  };
}
const missionInput = { id: 'm-100', title: 'Verify a pharmacy is open',
  description: 'Visit the pharmacy and photograph the entrance and opening hours sign.',
  category: 'Verify a place', country: 'Nigeria', city: 'Lagos', language: 'English',
  reward: 10, deadline: '2027-01-10', funding: { paymentId: 'pay-1', amount: 10.5 } };
function setup(executePayout, extraDeps) {
  const fake = fakeUpstash();
  const store = createStore({ env, fetch: fake.fetchImpl });
  const deps = { piJson: { pi: piImpl(), json: realJson }, store, env,
    executePayout: executePayout || (async () => ({ paymentId: 'payout-1', txid: 'tx-pay-1', network: 'mainnet' })),
    payoutDeps: {}, alertDeps: { env: {}, logger: { log() {} } }, ...(extraDeps || {}) };
  return { fake, store, deps, handler: makeMissionsHandler({ app: 'HumanMissions' }, deps) };
}
const post = (handler, token, body, headers) => {
  const res = mockRes();
  return handler({ method: 'POST', headers: { authorization: `Bearer ${token}`, ...(headers || {}) }, body }, res).then(() => res);
};
const get = (handler) => {
  const res = mockRes();
  return handler({ method: 'GET', headers: {} }, res).then(() => res);
};
async function createClaimProof(handler) {
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  await post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' });
  await post(handler, 'tok-worker', { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.' });
}

test('board GET: capped newest-50, cached rebuild, then 1 command per hit', async () => {
  const { fake, store, handler } = setup();
  for (let i = 0; i < 60; i++) {
    const m = { id: `m-${i}`, title: `Mission ${i}`, description: 'd'.repeat(30),
      category: 'Verify a place', country: 'Nigeria', city: 'Lagos', language: 'English',
      reward: 1, status: 'open', poster: '@owner1', ownerUid: 'uid-owner',
      createdAt: new Date(Date.UTC(2026, 11, 21, 0, i)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 11, 21, 0, i)).toISOString() };
    await store.setJSON('mission', m.id, m);
    await store.addToSortedIndex('missions-z', m.id, Date.parse(m.createdAt));
  }
  await store.setJSON('cache', 'missions-z-backfilled', { at: 'x' });
  fake.cmds.length = 0;
  let res = await get(handler);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.missions.length, 50);
  assert.equal(res.body.missions[0].id, 'm-59'); // newest first, not arbitrary subset
  assert.match(res.headers['Cache-Control'], /s-maxage=15/);
  // cache-miss rebuild: cache GET + ZREVRANGE + 50 GET + flag GET + cache SET
  assert.ok(fake.cmds.length <= 54, `rebuild used ${fake.cmds.length} commands`);
  assert.ok(!fake.cmds.some(c => c[0] === 'SMEMBERS'));
  fake.cmds.length = 0;
  res = await get(handler);
  assert.equal(res.body.missions.length, 50);
  assert.equal(fake.cmds.length, 1); // board cache hit
});

test('legacy set-index missions backfill into sorted index once', async () => {
  const { fake, store, handler } = setup();
  for (let i = 0; i < 3; i++) {
    const m = { id: `m-old-${i}`, title: `Old ${i}`, description: 'd'.repeat(30),
      category: 'Verify a place', country: 'Nigeria', city: 'Lagos', language: 'English',
      reward: 1, status: 'open', poster: '@owner1', ownerUid: 'uid-owner',
      createdAt: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(), updatedAt: 'x' };
    await store.setJSON('mission', m.id, m);
    await store.addToIndex('missions', m.id);
  }
  let res = await get(handler);
  assert.equal(res.body.missions.length, 3);
  const zkey = [...fake.zsets.keys()].find(k => k.endsWith('missions-z'));
  assert.equal(fake.zsets.get(zkey).size, 3);
  await store.del('cache', 'missions-board-v1');
  fake.cmds.length = 0;
  res = await get(handler);
  assert.equal(res.body.missions.length, 3);
  assert.ok(!fake.cmds.some(c => c[0] === 'SMEMBERS')); // no repeat full scan
});

test('concurrent claims: exactly one winner', async () => {
  const { store, handler } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  const [a, b] = await Promise.all([
    post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' }),
    post(handler, 'tok-other', { action: 'claim', missionId: 'm-100' }),
  ]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  const stored = (await store.getJSON('mission', 'm-100')).value;
  assert.equal(stored.status, 'claimed');
  assert.ok(['uid-worker', 'uid-other'].includes(stored.claimantUid));
});

test('claim vs delete race: exactly one wins, state consistent', async () => {
  const { store, handler } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  const [del, claim] = await Promise.all([
    post(handler, 'tok-owner', { action: 'delete', missionId: 'm-100' }),
    post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' }),
  ]);
  assert.equal([del, claim].filter(r => r.statusCode === 200).length, 1);
  const stored = (await store.getJSON('mission', 'm-100')).value;
  assert.ok(['claimed', 'deleted'].includes(stored.status));
  if (del.statusCode === 200) assert.equal(stored.status, 'deleted');
  if (claim.statusCode === 200) assert.equal(stored.status, 'claimed');
});

test('deleted mission leaves both indexes and gets a tombstone TTL', async () => {
  const { fake, handler } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  fake.cmds.length = 0;
  const res = await post(handler, 'tok-owner', { action: 'delete', missionId: 'm-100' });
  assert.equal(res.statusCode, 200);
  assert.ok(fake.cmds.some(c => c[0] === 'SREM'));
  assert.ok(fake.cmds.some(c => c[0] === 'ZREM'));
  assert.ok(fake.cmds.some(c => c[0] === 'EXPIRE'));
  const board = await get(handler);
  assert.equal(board.body.missions.length, 0);
});

test('claim refused when funding already refunded (sent)', async () => {
  const { store, handler } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  await queue.enqueue({ store }, { idempotencyKey: 'refund-pay-1', type: 'refund',
    amount: 10.5, itemId: 'm-100', paymentId: 'pay-1', uid: 'uid-owner', kind: 'mission_reward_refund' });
  await queue.markSent({ store }, 'refund-pay-1', { payoutPaymentId: 'r-1', txid: 'tx-r' });
  const res = await post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'mission_refunded');
});

test('payout lock held: approve queues nothing, pays nothing, retry works', async () => {
  let executions = 0;
  const { store, handler } = setup(async () => {
    executions += 1;
    return { paymentId: 'payout-1', txid: 'tx-pay-1', network: 'mainnet' };
  });
  await createClaimProof(handler);
  const held = await queue.acquirePayoutLock({ store });
  assert.equal(held.acquired, true);
  let res = await post(handler, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.code, 'payout_in_progress');
  assert.equal(res.body.payoutSent, false);
  assert.equal(executions, 0);
  assert.equal((await store.getJSON('queue', 'payout-m-100')).value, null);
  await queue.releasePayoutLock(held);
  res = await post(handler, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutSent, true);
  assert.equal(executions, 1);
});

test('queue updates atomic: sent never overwritten, attempts count exactly, 1 command each', async () => {
  const { fake, store } = setup();
  const deps = { store };
  fake.cmds.length = 0;
  await queue.enqueue(deps, { idempotencyKey: 'refund-pay-2', type: 'refund',
    amount: 1, itemId: 'm-1', paymentId: 'pay-2', uid: 'uid-owner', kind: 'k' });
  assert.equal(fake.cmds.length, 3); // SET NX + 2 pipelined SADD
  await Promise.all([1, 2, 3, 4, 5].map(() => queue.recordAttempt(deps, 'refund-pay-2')));
  let rec = (await store.getJSON('queue', 'refund-pay-2')).value;
  assert.equal(rec.attempts, 5);
  fake.cmds.length = 0;
  await queue.markSent(deps, 'refund-pay-2', { payoutPaymentId: 'r-2', txid: 'tx-2' });
  assert.equal(fake.cmds.length, 1); // single EVAL, was GET+SET
  const blocked = await queue.markBlocked(deps, 'refund-pay-2', { code: 'late_failure' });
  assert.equal(blocked.record.status, 'sent'); // never sent -> blocked
  const attempt = await queue.recordAttempt(deps, 'refund-pay-2');
  assert.equal(attempt.record.attempts, 5);
  rec = (await store.getJSON('queue', 'refund-pay-2')).value;
  assert.equal(rec.status, 'sent');
});

test('refund refused for claimed mission; paymentId path injection rejected', async () => {
  let executions = 0;
  const { deps, handler } = setup(async () => { executions += 1; return { paymentId: 'x', txid: 'y' }; });
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  await post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' });
  const refund = makeRefundHandler(
    { app: 'HumanMissions', fundingKind: 'mission_funding', metadataField: 'missionId',
      itemField: 'missionId', payoutKind: 'mission_reward', memoLabel: 'HumanMissions refund' }, deps);
  let res = mockRes();
  await refund({ method: 'POST', headers: { authorization: 'Bearer tok-owner' },
    body: { itemId: 'm-100', paymentId: 'pay-1', amount: 10.5 } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'refund_not_allowed_mission_active');
  assert.equal(executions, 0);
  res = mockRes();
  await refund({ method: 'POST', headers: { authorization: 'Bearer tok-owner' },
    body: { itemId: 'm-100', paymentId: '../incomplete_server_payments', amount: 10.5 } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(executions, 0);
});

test('rate limiter: unit window + handler 429', async () => {
  let t = 1000000;
  const limiter = createRateLimiter({ limit: 2, windowMs: 60000, now: () => t });
  assert.equal(limiter.check('1.2.3.4').ok, true);
  assert.equal(limiter.check('1.2.3.4').ok, true);
  const third = limiter.check('1.2.3.4');
  assert.equal(third.ok, false);
  assert.ok(third.retryAfterSec >= 1);
  assert.equal(limiter.check('5.6.7.8').ok, true); // per-IP
  t += 61000;
  assert.equal(limiter.check('1.2.3.4').ok, true); // window reset

  const { handler } = setup(null, { rateLimit: { limit: 2, windowMs: 60000 } });
  const ip = { 'x-real-ip': '203.0.113.9' };
  const body = { action: 'create', mission: { ...missionInput, funding: {} } };
  assert.equal((await post(handler, 'tok-owner', body, ip)).statusCode, 400);
  assert.equal((await post(handler, 'tok-owner', body, ip)).statusCode, 400);
  const limited = await post(handler, 'tok-owner', body, ip);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.body.code, 'rate_limited');
});

test('body guards: oversized 413, non-object 400', async () => {
  const { handler } = setup();
  let res = await post(handler, 'tok-owner', { action: 'create' }, { 'content-length': '99999' });
  assert.equal(res.statusCode, 413);
  res = mockRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer tok-owner' }, body: ['x'] }, res);
  assert.equal(res.statusCode, 400);
});

test('json defaults to no-store, preserves preset public cache; Pi 5xx body never leaks', async () => {
  let res = mockRes();
  realJson(res, 200, { ok: true });
  assert.equal(res.headers['Cache-Control'], 'no-store');
  res = mockRes();
  res.setHeader('Cache-Control', 'public, s-maxage=15');
  realJson(res, 200, { ok: true });
  assert.equal(res.headers['Cache-Control'], 'public, s-maxage=15');

  const prevFetch = global.fetch; const prevKey = process.env.PI_API_KEY;
  process.env.PI_API_KEY = 'test-key';
  global.fetch = async () => ({ ok: false, status: 500,
    json: async () => ({ error: 'internal db host secret-detail' }) });
  try {
    await assert.rejects(() => realPi('/payments/x', { method: 'GET' }),
      e => e.status === 500 && !/secret-detail/.test(e.message));
  } finally {
    global.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.PI_API_KEY; else process.env.PI_API_KEY = prevKey;
  }
});

test('vercel cache/function config + client approve timeout and storage guards', () => {
  const root = path.join(__dirname, '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.equal(cfg.functions['api/missions.js'].maxDuration, 60);
  assert.equal(cfg.functions['api/payments/payout.js'].maxDuration, 60);
  const sources = cfg.headers.map(h => h.source).join(' ');
  assert.match(sources, /app/);
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /action==='approve'\?65000/);
  assert.match(app, /try\{localStorage\.setItem\('hm_missions'/);
});
