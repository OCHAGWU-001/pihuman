'use strict';
// Cross-device missions/refunds + queue integration tests: fake Pi +
// fake Upstash only. No network, no real payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../api/_store');
const { makeMissionsHandler, makeRefundsHandler } = require('../api/_missions');
const { makeRefundHandler } = require('../api/_refund');
const { makeAdminStatusHandler } = require('../api/_admin');

function fakeUpstash() {
  const kv = new Map(); const sets = new Map();
  const zsets = new Map(); const cmds = [];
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
      const entries = [...(zsets.get(key) || new Map()).entries()]
        .sort((a, b) => b[1] - a[1]);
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
  return { kv, sets, zsets, cmds, fetchImpl: async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (String(url).endsWith('/pipeline')) {
      return { ok: true, status: 200, json: async () => body.map(c => ({ result: run(c) })) };
    }
    return { ok: true, status: 200, json: async () => ({ result: run(body) }) };
  } };
}
const env = { UPSTASH_REDIS_REST_URL: 'https://fake-upstash.invalid',
  UPSTASH_REDIS_REST_TOKEN: 'test-token', VERCEL_ENV: 'production', ADMIN_SECRET: 'adm' };
const json = (res, c, b) => { res.statusCode = c; res.body = b; };
function mockRes() { return { statusCode: null, body: null }; }

const USERS = { 'tok-owner': { uid: 'uid-owner', username: 'owner1' },
  'tok-worker': { uid: 'uid-worker', username: 'worker1' },
  'tok-other': { uid: 'uid-other', username: 'other1' } };
const funding = { identifier: 'pay-1', user_uid: 'uid-owner', amount: 10.5,
  direction: 'user_to_app', network: 'Pi Mainnet',
  metadata: { kind: 'mission_funding', missionId: 'm-100' },
  status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-fund-1' } };
function piImpl(payment) {
  return async (path, opts) => {
    if (path === '/me') {
      const me = USERS[opts && opts.token];
      if (!me) throw Object.assign(new Error('bad token'), { status: 401 });
      return me;
    }
    if (path.startsWith('/payments/')) return payment || funding;
    throw new Error('unexpected pi path ' + path);
  };
}
const missionInput = { id: 'm-100', title: 'Verify a pharmacy is open',
  description: 'Visit the pharmacy and photograph the entrance and opening hours sign.',
  category: 'Verify a place', country: 'Nigeria', city: 'Lagos', language: 'English',
  reward: 10, deadline: '2027-01-10', funding: { paymentId: 'pay-1', amount: 10.5 } };
function setup(executePayout) {
  const fake = fakeUpstash();
  const store = createStore({ env, fetch: fake.fetchImpl });
  const alerts = [];
  const deps = { piJson: { pi: piImpl(), json }, store, env,
    executePayout: executePayout || (async () => { throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' }); }),
    payoutDeps: {}, alertDeps: { env: {}, logger: { log: s => alerts.push(JSON.parse(s.slice(15))) } } };
  return { fake, store, deps, alerts, handler: makeMissionsHandler({ app: 'HumanMissions' }, deps) };
}
const post = (handler, token, body) => {
  const res = mockRes();
  return handler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body }, res).then(() => res);
};

test('no store: GET empty stored:false, POST 202 local fallback', async () => {
  const handler = makeMissionsHandler({ app: 'HumanMissions' },
    { piJson: { pi: piImpl(), json }, env: {} });
  let res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200); assert.equal(res.body.stored, false);
  assert.deepEqual(res.body.missions, []);
  res = await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  assert.equal(res.statusCode, 202); assert.equal(res.body.stored, false);
});

test('funded create verifies payment; unfunded/wrong payer rejected; uid never returned', async () => {
  const { handler } = setup();
  let res = await post(handler, 'tok-owner', { action: 'create', mission: { ...missionInput, funding: {} } });
  assert.equal(res.statusCode, 400);
  res = await post(handler, 'tok-worker', { action: 'create', mission: missionInput });
  assert.equal(res.statusCode, 403); // funding belongs to owner
  res = await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.mission.status, 'open');
  assert.equal(res.body.mission.funding.verified, true);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner|uid-worker/);
  res = await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  assert.equal(res.body.alreadyStored, true); // idempotent
  res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.body.missions.length, 1);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-/);
});

test('claim captures claimant uid from /me; proof only from claimant; self-claim refused', async () => {
  const { handler, fake } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  let res = await post(handler, 'tok-owner', { action: 'claim', missionId: 'm-100' });
  assert.equal(res.statusCode, 400);
  // body uid spoof attempt is ignored; /me identity wins
  res = await post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100', uid: 'uid-spoof' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mission.claimantUsername, 'worker1');
  assert.doesNotMatch(JSON.stringify(res.body), /uid-/);
  const stored = [...fake.kv.values()].map(v => JSON.parse(v)).find(v => v.id === 'm-100');
  assert.equal(stored.claimantUid, 'uid-worker');
  res = await post(handler, 'tok-other', { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.' });
  assert.equal(res.statusCode, 403);
  res = await post(handler, 'tok-worker', { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mission.status, 'submitted');
});

test('owner approve blocked: queued pending, not paid, attempts counted, retry idempotent', async () => {
  const { handler, alerts } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  await post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' });
  await post(handler, 'tok-worker', { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.' });
  let res = await post(handler, 'tok-worker', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 403); // only poster approves
  res = await post(handler, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.payoutSent, false);
  assert.equal(res.body.code, 'outgoing_wallet_not_funded');
  assert.equal(res.body.mission.status, 'approved_pending_payout');
  res = await post(handler, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 202); // same queue record retried
  assert.deepEqual(alerts.map(a => a.event), ['payout_pending', 'payout_pending']);
  assert.doesNotMatch(JSON.stringify(alerts), /uid-/);
});

test('owner approve pays captured claimant uid once; second approve alreadyPaid', async () => {
  const seen = [];
  const { handler } = setup(async args => {
    seen.push(args);
    return { paymentId: 'payout-1', txid: 'tx-pay-1', network: 'mainnet' };
  });
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  await post(handler, 'tok-worker', { action: 'claim', missionId: 'm-100' });
  await post(handler, 'tok-worker', { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.' });
  let res = await post(handler, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutSent, true);
  assert.equal(res.body.mission.status, 'paid');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].input.uid, 'uid-worker');
  assert.equal(seen[0].input.amount, 10);
  assert.equal(seen[0].input.idempotencyKey, 'payout-m-100');
  res = await post(handler, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.body.alreadyPaid, true);
  assert.equal(seen.length, 1); // never double-pays
});

test('refund writes queue record; GET /api/refunds returns own sanitized records', async () => {
  const fake = fakeUpstash();
  const store = createStore({ env, fetch: fake.fetchImpl });
  const alerts = [];
  const deps = { piJson: { pi: piImpl(), json }, store, env,
    executePayout: async () => { throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' }); },
    payoutDeps: {}, alertDeps: { env: {}, logger: { log: s => alerts.push(JSON.parse(s.slice(15))) } } };
  const cfg = { app: 'HumanMissions', fundingKind: 'mission_funding', metadataField: 'missionId',
    itemField: 'missionId', payoutKind: 'mission_reward', memoLabel: 'HumanMissions refund' };
  const refund = makeRefundHandler(cfg, deps);
  let res = mockRes();
  await refund({ method: 'POST', headers: { authorization: 'Bearer tok-owner' },
    body: { itemId: 'm-100', paymentId: 'pay-1', amount: 10.5 } }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.queueStatus, 'blocked');
  assert.equal(res.body.attempts, 1);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner/);
  assert.doesNotMatch(JSON.stringify(alerts), /uid-owner/);
  const refunds = makeRefundsHandler(cfg, deps);
  res = mockRes();
  await refunds({ method: 'GET', headers: { authorization: 'Bearer tok-owner' } }, res);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.refunds.length, 1);
  assert.equal(res.body.refunds[0].status, 'blocked');
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner/);
  res = mockRes();
  await refunds({ method: 'GET', headers: { authorization: 'Bearer tok-worker' } }, res);
  assert.equal(res.body.refunds.length, 0);
});

test('admin status includes store configured + queue counts, no uid/records', async () => {
  const { deps, handler } = setup();
  await post(handler, 'tok-owner', { action: 'create', mission: missionInput });
  const queue = require('../api/_queue');
  await queue.enqueue({ store: deps.store }, { idempotencyKey: 'refund-pay-9', type: 'refund',
    amount: 1, itemId: 'm-100', paymentId: 'pay-9', uid: 'uid-owner', kind: 'mission_reward_refund' });
  const status = makeAdminStatusHandler({ app: 'HumanMissions' }, {
    piJson: { pi: async () => ({ incomplete_server_payments: [] }), json },
    env, store: deps.store,
    stellar: { Keypair: { fromSecret: () => { throw new Error('no seed'); } },
      Horizon: { Server: class {} } },
  });
  const res = mockRes();
  await status({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.store.configured, true);
  assert.equal(res.body.config.storeConfigured, true);
  assert.deepEqual(res.body.queue.counts,
    { total: 1, pending: 1, blocked: 0, sent: 0, manual_sent: 0, refunds: 1, payouts: 0 });
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner|refund-pay-9/);
});
