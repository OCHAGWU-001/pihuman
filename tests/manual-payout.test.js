'use strict';
// Manual-paid marking + voluntary public payout address tests: fake Pi +
// fake Upstash only. No network, no real address/secret, no payment made.
// Addresses below are synthetic StrKey vectors (zero / sequential payload).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('../api/_store');
const queue = require('../api/_queue');
const L = require('../logic.js');
const { makeMissionsHandler, makeRefundsHandler, publicMission } = require('../api/_missions');
const { makeRefundHandler } = require('../api/_refund');
const { makeManualPayoutsHandler, sanitizeAlert } = require('../api/_admin');
const { makePayoutHandler } = require('../api/_a2u');

const ADDR = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const ADDR2 = 'GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX';
const SEED = 'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSU2';
const TXID = 'a'.repeat(64);
const TXID2 = 'b'.repeat(64);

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
const mockRes = () => ({ statusCode: null, body: null, setHeader() { return this; },
  status(c) { this.statusCode = c; return this; },
  end(b) { this.body = JSON.parse(b); } });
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
const refundCfg = { app: 'HumanMissions', fundingKind: 'mission_funding', metadataField: 'missionId',
  itemField: 'missionId', payoutKind: 'mission_reward', memoLabel: 'HumanMissions refund' };
function setup(executePayout) {
  const fake = fakeUpstash();
  const store = createStore({ env, fetch: fake.fetchImpl });
  const alerts = [];
  const deps = { piJson: { pi: piImpl(), json }, store, env,
    executePayout: executePayout || (async () => { throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' }); }),
    payoutDeps: {}, alertDeps: { env: {}, logger: { log: s => alerts.push(JSON.parse(s.slice(15))) } } };
  return { fake, store, deps, alerts,
    missions: makeMissionsHandler({ app: 'HumanMissions' }, deps),
    manual: makeManualPayoutsHandler({ app: 'HumanMissions' }, deps),
    refund: makeRefundHandler(refundCfg, deps),
    refunds: makeRefundsHandler(refundCfg, deps) };
}
const post = (handler, token, body) => {
  const res = mockRes();
  return handler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body }, res).then(() => res);
};
const adminGet = handler => {
  const res = mockRes();
  return handler({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, res).then(() => res);
};
const adminPost = (handler, body, secret = 'adm') => {
  const res = mockRes();
  return handler({ method: 'POST', headers: { 'x-admin-secret': secret }, body }, res).then(() => res);
};
async function createClaimProof(s, address = ADDR) {
  await post(s.missions, 'tok-owner', { action: 'create', mission: missionInput });
  const claim = await post(s.missions, 'tok-worker',
    { action: 'claim', missionId: 'm-100', ...(address ? { payoutAddress: address } : {}) });
  const proof = await post(s.missions, 'tok-worker',
    { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.' });
  return { claim, proof };
}

test('address validation: strict G + checksum, seed/whitespace/lowercase/bad-checksum rejected', () => {
  assert.equal(L.validatePublicPiAddress(ADDR).ok, true);
  assert.equal(L.validatePublicPiAddress(ADDR2).ok, true);
  for (const bad of [SEED, ADDR.toLowerCase(), ' ' + ADDR, ADDR + ' ', ADDR.slice(0, 55),
    ADDR + 'A', ADDR.slice(0, 55) + 'A', ADDR.replace('A', '1'), '', null, undefined, 42,
    ADDR.slice(0, 20) + ' ' + ADDR.slice(21)]) {
    assert.equal(L.validatePublicPiAddress(bad).ok, false, String(bad));
  }
  assert.equal(L.maskPayoutAddress(ADDR), 'GAAA...AWHF');
  assert.equal(queue.validTxid(TXID.toUpperCase()), TXID);
  assert.equal(queue.validTxid('xyz'), null);
  assert.equal(queue.validTxid('g'.repeat(64)), null);
  assert.equal(queue.amountStroops(10.5), 105000000);
  assert.equal(queue.amountStroops(0.00000001), null); // 8dp
  assert.equal(queue.amountStroops(-1), null);
});

test('claim/proof address private: masked own view, stripped from board + publicMission', async () => {
  const s = setup();
  await post(s.missions, 'tok-owner', { action: 'create', mission: missionInput });
  let res = await post(s.missions, 'tok-worker',
    { action: 'claim', missionId: 'm-100', payoutAddress: SEED });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'invalid_payout_address');
  res = await post(s.missions, 'tok-worker',
    { action: 'claim', missionId: 'm-100', payoutAddress: ADDR });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutAddressMasked, 'GAAA...AWHF');
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR));
  const stored = (await s.store.getJSON('mission', 'm-100')).value;
  assert.equal(stored.claimantPayoutAddress, ADDR); // server-only
  assert.equal(stored.claimantUid, 'uid-worker'); // tied to /me uid
  assert.doesNotMatch(JSON.stringify(publicMission(stored)), new RegExp(ADDR + '|uid-worker'));
  res = mockRes();
  await s.missions({ method: 'GET', headers: {} }, res);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR + '|uid-'));
  // proof can update; other user cannot set address
  res = await post(s.missions, 'tok-other',
    { action: 'payout-address', missionId: 'm-100', payoutAddress: ADDR2 });
  assert.equal(res.statusCode, 403);
  res = await post(s.missions, 'tok-worker',
    { action: 'proof', missionId: 'm-100', proof: 'Photo taken at the pharmacy entrance at 9am.', payoutAddress: ADDR2 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutAddressMasked, L.maskPayoutAddress(ADDR2));
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR2));
});

test('manual queue + mark: auth, txid/amount/address validation, mission paid manual, alert clean', async () => {
  const s = setup();
  await createClaimProof(s);
  let res = await post(s.missions, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 202); // blocked, queued with address
  const queued = (await s.store.getJSON('queue', 'payout-m-100')).value;
  assert.equal(queued.payoutAddress, ADDR);
  assert.equal(queued.status, 'blocked');
  // completer updates address while queued; queue record follows
  res = await post(s.missions, 'tok-worker',
    { action: 'payout-address', missionId: 'm-100', payoutAddress: ADDR2 });
  assert.equal(res.statusCode, 200);
  assert.equal((await s.store.getJSON('queue', 'payout-m-100')).value.payoutAddress, ADDR2);
  // admin auth
  res = mockRes();
  await s.manual({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 403);
  res = await adminPost(s.manual,
    { idempotencyKey: 'payout-m-100', txid: TXID, amount: 10 }, 'wrong');
  assert.equal(res.statusCode, 403);
  // list: full address only here, no uid
  res = await adminGet(s.manual);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.records.length, 1);
  assert.equal(res.body.records[0].payoutAddress, ADDR2);
  assert.equal(res.body.records[0].amount, 10);
  assert.equal(res.body.records[0].kind, 'mission_reward');
  assert.equal(res.body.records[0].itemId, 'm-100');
  assert.equal(res.body.records[0].idempotencyKey, 'payout-m-100');
  assert.doesNotMatch(JSON.stringify(res.body), /uid-/);
  // validation failures change nothing
  for (const [body, code] of [
    [{ idempotencyKey: 'payout-m-100', txid: 'nope', amount: 10 }, 'invalid_txid'],
    [{ idempotencyKey: 'payout-m-100', txid: TXID, amount: 9.99 }, 'manual_amount_mismatch'],
    [{ idempotencyKey: 'payout-m-100', txid: TXID, amount: 10, payoutAddress: ADDR }, 'manual_address_mismatch'],
    [{ idempotencyKey: 'payout-missing', txid: TXID, amount: 10 }, 'queue_record_missing'],
  ]) {
    res = await adminPost(s.manual, body);
    assert.equal(res.body.code, code, JSON.stringify(body));
    assert.equal((await s.store.getJSON('queue', 'payout-m-100')).value.status, 'blocked');
  }
  // success (uppercase txid normalized)
  res = await adminPost(s.manual,
    { idempotencyKey: 'payout-m-100', txid: TXID.toUpperCase(), amount: 10, payoutAddress: ADDR2 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.changed, true);
  assert.equal(res.body.queueStatus, 'manual_sent');
  assert.equal(res.body.txid, TXID);
  assert.ok(res.body.manualSentAt);
  assert.equal(res.body.missionSynced, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR2 + '|uid-'));
  const mission = (await s.store.getJSON('mission', 'm-100')).value;
  assert.equal(mission.status, 'paid');
  assert.equal(mission.payoutStatus, 'manual_sent');
  const manualAlerts = s.alerts.filter(a => a.event === 'manual_payout_sent');
  assert.equal(manualAlerts.length, 1);
  assert.equal(manualAlerts[0].amount, 10);
  assert.equal(manualAlerts[0].txid, TXID);
  assert.doesNotMatch(JSON.stringify(s.alerts), new RegExp(ADDR2 + '|uid-'));
  // idempotent same txid+amount; conflict different txid/amount
  res = await adminPost(s.manual, { idempotencyKey: 'payout-m-100', txid: TXID, amount: 10 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.changed, false);
  assert.equal(res.body.alreadyMarked, true);
  assert.equal(s.alerts.filter(a => a.event === 'manual_payout_sent').length, 1);
  res = await adminPost(s.manual, { idempotencyKey: 'payout-m-100', txid: TXID2, amount: 10 });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'manual_mark_conflict');
  res = await adminPost(s.manual, { idempotencyKey: 'payout-m-100', txid: TXID, amount: 11 });
  assert.equal(res.statusCode, 409);
  // manual queue now empty; counts include manual_sent
  res = await adminGet(s.manual);
  assert.equal(res.body.records.length, 0);
  const counts = await queue.queueCounts({ store: s.store });
  assert.equal(counts.counts.manual_sent, 1);
  // address immutable after paid
  res = await post(s.missions, 'tok-worker',
    { action: 'payout-address', missionId: 'm-100', payoutAddress: ADDR });
  assert.equal(res.statusCode, 409);
});

test('automatic approve/refund/direct payout after manual_sent never execute', async () => {
  let executions = 0;
  const s = setup(async () => {
    executions += 1;
    throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' });
  });
  await createClaimProof(s);
  await post(s.missions, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(executions, 1);
  await adminPost(s.manual, { idempotencyKey: 'payout-m-100', txid: TXID, amount: 10, payoutAddress: ADDR });
  let res = await post(s.missions, 'tok-owner', { action: 'approve', missionId: 'm-100' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.paidManual, true);
  assert.equal(res.body.queueStatus, 'manual_sent');
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(TXID + '|' + ADDR));
  assert.equal(executions, 1); // not executed again

  // refund path (fresh store: the paid mission above rightly blocks refund)
  const s2 = setup(async () => {
    executions += 1;
    throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' });
  });
  res = await post(s2.refund, 'tok-owner',
    { itemId: 'm-100', paymentId: 'pay-1', amount: 10.5, payoutAddress: ADDR });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.payoutAddressMasked, 'GAAA...AWHF');
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR));
  assert.equal(executions, 2);
  res = await adminPost(s2.manual,
    { idempotencyKey: 'refund-pay-1', txid: TXID2, amount: 10.5, payoutAddress: ADDR });
  assert.equal(res.statusCode, 200);
  res = await post(s2.refund, 'tok-owner', { itemId: 'm-100', paymentId: 'pay-1', amount: 10.5 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundStatus, 'refund_sent_manual');
  assert.equal(res.body.queueStatus, 'manual_sent');
  assert.equal(res.body.txid, TXID2); // recipient sees own txid
  assert.equal(executions, 2);
  // own refunds list: manual status + masked; other user sees none
  res = mockRes();
  await s2.refunds({ method: 'GET', headers: { authorization: 'Bearer tok-owner' } }, res);
  assert.equal(res.body.refunds[0].status, 'manual_sent');
  assert.equal(res.body.refunds[0].paidManual, true);
  assert.equal(res.body.refunds[0].payoutAddressMasked, 'GAAA...AWHF');
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR + '|uid-owner'));
  res = mockRes();
  await s2.refunds({ method: 'GET', headers: { authorization: 'Bearer tok-worker' } }, res);
  assert.equal(res.body.refunds.length, 0);
  // client merge maps manual_sent
  const merged = L.mergeRefunds([], res.body.refunds.concat([{
    itemId: 'm-100', paymentId: 'pay-1', amount: 10.5, status: 'manual_sent', txid: TXID2 }]));
  assert.equal(merged[0].status, 'refund_sent_manual');

  // direct admin A2U payout handler with same key: no Pi execution
  let piCalls = 0;
  const direct = makePayoutHandler(
    { app: 'HumanMissions', itemField: 'missionId', kind: 'mission_reward', memoLabel: 'HumanMissions reward' },
    { pi: async () => { piCalls += 1; throw new Error('must not execute'); },
      stellar: {}, env, store: s.store,
      alertDeps: { env: {}, logger: { log() {} } } });
  res = mockRes();
  await direct({ method: 'POST', headers: { 'x-admin-secret': 'adm' },
    body: { itemId: 'm-100', amount: 10, uid: 'uid-worker', idempotencyKey: 'payout-m-100' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.paidManual, true);
  assert.equal(piCalls, 0);
});

test('lock held blocks manual mark; concurrent marks settle once, one alert', async () => {
  const s = setup();
  await queue.enqueue({ store: s.store }, { idempotencyKey: 'payout-m-9', type: 'payout',
    amount: 3, itemId: 'm-9', uid: 'uid-worker', kind: 'mission_reward', payoutAddress: ADDR });
  const held = await queue.acquirePayoutLock({ store: s.store });
  assert.equal(held.acquired, true);
  let res = await adminPost(s.manual, { idempotencyKey: 'payout-m-9', txid: TXID, amount: 3 });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'payout_in_progress');
  assert.equal((await s.store.getJSON('queue', 'payout-m-9')).value.status, 'pending');
  await queue.releasePayoutLock(held);
  const [a, b] = await Promise.all([
    adminPost(s.manual, { idempotencyKey: 'payout-m-9', txid: TXID, amount: 3 }),
    adminPost(s.manual, { idempotencyKey: 'payout-m-9', txid: TXID, amount: 3 }),
  ]);
  assert.ok([a, b].some(r => r.statusCode === 200 && r.body.changed));
  assert.ok([a, b].every(r => r.statusCode === 200 || r.statusCode === 409));
  const rec = (await s.store.getJSON('queue', 'payout-m-9')).value;
  assert.equal(rec.status, 'manual_sent');
  assert.equal(rec.txid, TXID);
  assert.equal(s.alerts.filter(x => x.event === 'manual_payout_sent').length, 1);
  // terminal record immutable via generic patch/attempt/address
  assert.equal((await queue.markBlocked({ store: s.store }, 'payout-m-9', { code: 'late' })).record.status, 'manual_sent');
  assert.equal((await queue.recordAttempt({ store: s.store }, 'payout-m-9')).record.attempts, 0);
  assert.equal((await queue.setPayoutAddress({ store: s.store }, 'payout-m-9', 'uid-worker', ADDR2)).code, 'queue_already_paid');
  assert.equal((await queue.setPayoutAddress({ store: s.store }, 'payout-m-9', 'uid-other', ADDR)).code, 'payout_address_uid_mismatch');
  const pub = queue.publicQueueRecord(rec);
  assert.equal('payoutAddress' in pub, false);
  assert.equal('uid' in pub, false);
  assert.equal(pub.payoutAddressMasked, 'GAAA...AWHF');
});

test('no store: manual endpoints refuse 503; invalid refund address 400, no execution', async () => {
  const alerts = [];
  const manual = makeManualPayoutsHandler({ app: 'HumanMissions' },
    { piJson: { pi: piImpl(), json }, env: { ADMIN_SECRET: 'adm' } });
  let res = mockRes();
  await manual({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'store_not_configured');
  res = await adminPost(manual, { idempotencyKey: 'payout-m-1', txid: TXID, amount: 1 });
  assert.equal(res.statusCode, 503);
  let executions = 0;
  const refund = makeRefundHandler(refundCfg,
    { piJson: { pi: piImpl(), json }, env,
      executePayout: async () => { executions += 1; }, payoutDeps: {},
      alertDeps: { env: {}, logger: { log: s2 => alerts.push(s2) } } });
  res = await post(refund, 'tok-owner',
    { itemId: 'm-100', paymentId: 'pay-1', amount: 10.5, payoutAddress: SEED });
  assert.equal(res.statusCode, 400);
  assert.equal(executions, 0);
  // alert sanitizer strips address/uid even if passed
  const clean = sanitizeAlert('manual_payout_sent',
    { app: 'HumanMissions', amount: 1, txid: TXID, payoutAddress: ADDR, uid: 'uid-x', seed: SEED });
  assert.doesNotMatch(JSON.stringify(clean), new RegExp(ADDR + '|uid-x|' + SEED));
  assert.equal(clean.txid, TXID);
});

test('client + docs: voluntary field, never seed, manual endpoints, WRP flow', () => {
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /payoutAddressFieldHtml/);
  assert.match(app, /Public Pi payout address \(optional\)/);
  assert.match(app, /NEVER enter your seed phrase\/passphrase or secret seed/);
  assert.match(app, /data-refund-address/);
  assert.match(app, /refund_sent_manual/);
  assert.match(app, /'payout-address'/);
  assert.match(app, /Paid manually/);
  assert.doesNotMatch(app, /localStorage\.setItem\([^)]*payoutAddress/);
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(index, /voluntarily share their <strong>public<\/strong> Pi address/);
  assert.match(fs.readFileSync(path.join(root, 'api/admin/manual-payouts.js'), 'utf8'),
    /makeManualPayoutsHandler/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /\/api\/admin\/manual-payouts/);
    assert.match(s, /receiving \(WRP\) wallet/);
    assert.match(s, /manual_sent/);
    assert.match(s, /Never enter a seed phrase/);
    assert.match(s, /voluntary/i);
  }
  assert.match(fs.readFileSync(path.join(root, '.env.example'), 'utf8'), /manual-payouts/);
});
