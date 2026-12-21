'use strict';
// Store + queue tests: fake Upstash REST only. No network, no real token,
// no payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore, storeConfigured } = require('../api/_store');
const queue = require('../api/_queue');
const L = require('../logic.js');

function fakeUpstash() {
  const kv = new Map(); const sets = new Map(); const calls = [];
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
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    assert.equal(opts.headers.Authorization, 'Bearer test-token');
    const body = JSON.parse(opts.body);
    if (String(url).endsWith('/pipeline')) {
      return { ok: true, status: 200, json: async () => body.map(c => ({ result: run(c) })) };
    }
    return { ok: true, status: 200, json: async () => ({ result: run(body) }) };
  };
  return { kv, sets, zsets, cmds, calls, fetchImpl };
}
const env = { UPSTASH_REDIS_REST_URL: 'https://fake-upstash.invalid',
  UPSTASH_REDIS_REST_TOKEN: 'test-token', VERCEL_ENV: 'production' };

test('store unconfigured/invalid -> graceful not-stored, never throws', async () => {
  assert.equal(storeConfigured({}), false);
  assert.equal(storeConfigured({ UPSTASH_REDIS_REST_URL: 'https://x.invalid' }), false);
  assert.equal(storeConfigured({ UPSTASH_REDIS_REST_URL: 'http://x.invalid', UPSTASH_REDIS_REST_TOKEN: 't' }), false);
  assert.equal(storeConfigured(env), true);
  const store = createStore({ env: {}, fetch: async () => { throw new Error('must not call'); } });
  assert.equal(store.configured, false);
  assert.deepEqual(await store.getJSON('mission', 'm-1'), { ok: false, code: 'store_not_configured', value: null });
  assert.equal((await store.setJSON('mission', 'm-1', {})).stored, false);
  assert.deepEqual((await queue.enqueue({ env: {} },
    { idempotencyKey: 'refund-p1', type: 'refund', amount: 1, itemId: 'm-1', uid: 'u1' })).stored, false);
  assert.deepEqual(await queue.queueCounts({ env: {} }),
    { configured: false, counts: null, code: 'store_not_configured' });
});

test('store timeout / HTTP error -> store_unavailable, not a throw', async () => {
  const hung = createStore({ env, timeoutMs: 20, fetch: (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }) });
  assert.equal((await hung.getJSON('mission', 'm-1')).code, 'store_timeout');
  const down = createStore({ env, fetch: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }) });
  assert.equal((await down.setJSON('mission', 'm-1', {})).stored, false);
});

test('JSON records + indexes round-trip, network-namespaced keys', async () => {
  const fake = fakeUpstash();
  const store = createStore({ env, fetch: fake.fetchImpl });
  assert.equal(store.network, 'mainnet');
  await store.setJSON('mission', 'm-1', { id: 'm-1', title: 'T' });
  await store.addToIndex('missions', 'm-1');
  assert.deepEqual((await store.getJSON('mission', 'm-1')).value, { id: 'm-1', title: 'T' });
  assert.deepEqual((await store.listJSON('mission', 'missions')).values, [{ id: 'm-1', title: 'T' }]);
  assert.ok([...fake.kv.keys()].every(k => k.startsWith('hm:v1:mainnet:')));
  const preview = createStore({ env: { ...env, VERCEL_ENV: 'preview' }, fetch: fake.fetchImpl });
  assert.equal(preview.network, 'testnet');
  assert.equal((await preview.getJSON('mission', 'm-1')).value, null);
});

test('queue enqueue idempotent, attempts/status/code/timestamps tracked, uid server-only', async () => {
  const fake = fakeUpstash();
  const store = createStore({ env, fetch: fake.fetchImpl });
  const deps = { store, now: () => Date.UTC(2026, 11, 21, 12, 0, 0) };
  const input = { idempotencyKey: 'refund-pay-1', type: 'refund', amount: 10.5,
    itemId: 'm-1', paymentId: 'pay-1', uid: 'uid-secret-1', kind: 'mission_reward_refund', network: 'mainnet' };
  const first = await queue.enqueue(deps, input);
  assert.equal(first.stored, true); assert.equal(first.created, true);
  assert.equal(first.record.status, 'pending'); assert.equal(first.record.attempts, 0);
  const again = await queue.enqueue(deps, input);
  assert.equal(again.created, false); assert.equal(again.record.createdAt, first.record.createdAt);
  const conflict = await queue.enqueue(deps, { ...input, amount: 999 });
  assert.equal(conflict.conflict, true);
  await queue.recordAttempt(deps, 'refund-pay-1');
  const blocked = await queue.markBlocked(deps, 'refund-pay-1', { code: 'outgoing_wallet_not_funded' });
  assert.equal(blocked.record.status, 'blocked');
  assert.equal(blocked.record.attempts, 1);
  assert.equal(blocked.record.code, 'outgoing_wallet_not_funded');
  assert.ok(blocked.record.lastAttemptAt);
  await queue.recordAttempt(deps, 'refund-pay-1');
  const sent = await queue.markSent(deps, 'refund-pay-1',
    { payoutPaymentId: 'refund-1', txid: 'tx-9', code: 'refund_sent_automatic' });
  assert.equal(sent.record.status, 'sent'); assert.equal(sent.record.attempts, 2);
  assert.ok(sent.record.sentAt);
  // public shape + counts never carry uid
  const pub = queue.publicQueueRecord(sent.record);
  assert.equal('uid' in pub, false);
  assert.doesNotMatch(JSON.stringify(pub), /uid-secret-1/);
  const counts = await queue.queueCounts(deps);
  assert.deepEqual(counts.counts, { total: 1, pending: 0, blocked: 0, sent: 1, manual_sent: 0, refunds: 1, payouts: 0 });
  const mine = await queue.queueForUser(deps, 'uid-secret-1', 'refund');
  assert.equal(mine.records.length, 1);
  assert.doesNotMatch(JSON.stringify(mine.records), /uid-secret-1/);
  assert.equal((await queue.queueForUser(deps, 'someone-else', 'refund')).records.length, 0);
  // uid never embedded in a Redis key either (hashed user index)
  assert.ok([...fake.kv.keys(), ...fake.sets.keys()].every(k => !k.includes('uid-secret-1')));
});

test('client merge helpers: server wins by id, local-only kept, refunds mapped', () => {
  const local = [{ id: 'demo-1', demo: true }, { id: 'm-1', status: 'open' }, { id: 'm-local', status: 'open' }];
  const merged = L.mergeMissions(local, [{ id: 'm-1', status: 'claimed', server: true }]);
  assert.equal(merged.find(m => m.id === 'm-1').status, 'claimed');
  assert.ok(merged.some(m => m.id === 'demo-1'));
  assert.ok(merged.some(m => m.id === 'm-local'));
  assert.equal(L.mergeMissions(local, []), local);
  const refunds = L.mergeRefunds(
    [{ id: 'r1', itemId: 'm-1', title: 'My mission', paymentId: 'pay-1', amount: 10.5, status: 'requested_pending_operator_payout' }],
    [{ itemId: 'm-1', paymentId: 'pay-1', amount: 10.5, status: 'sent', attempts: 2 },
     { itemId: 'm-2', paymentId: 'pay-2', amount: 2.1, status: 'blocked', attempts: 1 }]);
  assert.equal(refunds.length, 2);
  assert.equal(refunds.find(r => r.paymentId === 'pay-1').status, 'refund_sent_automatic');
  assert.equal(refunds.find(r => r.paymentId === 'pay-1').title, 'My mission');
  assert.equal(refunds.find(r => r.paymentId === 'pay-2').status, 'requested_pending_operator_payout');
});

test('docs + env example name Upstash vars and separate Prod/Preview databases', () => {
  const root = path.join(__dirname, '..');
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /UPSTASH_REDIS_REST_URL/);
  assert.match(envExample, /UPSTASH_REDIS_REST_TOKEN/);
  assert.match(envExample, /KV_REST_API_URL/);
  assert.match(envExample, /KV_REST_API_TOKEN/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /UPSTASH_REDIS_REST_URL/);
    assert.match(s, /KV_REST_API_URL/);
    assert.match(s, /KV_REST_API_TOKEN/);
    assert.match(s, /separate/i);
    assert.match(s, /Preview/);
    assert.match(s, /\/api\/missions/);
  }
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /mergeServerMissions/);
  assert.match(app, /mergeServerRefunds/);
  assert.doesNotMatch(app, /fetch\('\/api\/payments\/payout'/);
});

test('store accepts KV_REST_API_* aliases (Vercel Marketplace), UPSTASH_* wins, mixed pair works', async () => {
  const kvEnv = { KV_REST_API_URL: 'https://fake-kv.invalid', KV_REST_API_TOKEN: 'test-token' };
  assert.equal(storeConfigured(kvEnv), true);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'https://fake-kv.invalid' }), false);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'http://fake-kv.invalid', KV_REST_API_TOKEN: 't' }), false);
  assert.equal(storeConfigured({ UPSTASH_REDIS_REST_URL: 'https://x.invalid', KV_REST_API_TOKEN: 't' }), true);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'https://x.invalid', UPSTASH_REDIS_REST_TOKEN: 't' }), true);
  const fake = fakeUpstash();
  const store = createStore({ env: kvEnv, fetch: fake.fetchImpl });
  assert.equal(store.configured, true);
  assert.equal((await store.setJSON('mission', 'm-kv', { id: 'm-kv' })).stored, true);
  assert.ok(fake.calls.length > 0);
  assert.ok(fake.calls.every(c => String(c.url).startsWith('https://fake-kv.invalid')));
  // UPSTASH_* takes precedence over KV_* when both are set.
  const fake2 = fakeUpstash();
  const both = createStore({ env: { ...env, ...kvEnv }, fetch: fake2.fetchImpl });
  await both.setJSON('mission', 'm-both', { id: 'm-both' });
  assert.ok(fake2.calls.every(c => String(c.url).startsWith('https://fake-upstash.invalid')));
});
