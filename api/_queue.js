'use strict';
// Durable refund/payout queue (Isaac, 21 Dec 2026), backed by the optional
// Upstash store (api/_store.js). One record per idempotencyKey, so the
// delete-time refund attempt, the "Approve automatic refund" retry, owner
// proof approval and operator payout retries all converge on the same
// record and can never double-pay.
//
// Record: {id, type:'refund'|'payout', status:'pending'|'blocked'|'sent',
// attempts, amount, itemId, paymentId (original funding payment for a
// refund), payoutPaymentId, txid, network, code, kind, createdAt,
// updatedAt, lastAttemptAt, sentAt, uid}. The uid is SERVER-ONLY: it is
// needed to pay the right Pioneer on retry, and publicQueueRecord() is the
// only shape allowed to leave the server (client + admin). It must never
// reach logs, PI_ADMIN_ALERT payloads or any response.
//
// With no store configured every function degrades gracefully
// ({stored:false}) and behaviour is exactly the pre-queue logs-only flow.
const { createStore, uidIndexId, cleanId } = require('./_store');

const QUEUE_INDEX = 'queue';
const QUEUE_KIND = 'queue';

function nowIso(deps) {
  return new Date(deps && deps.now ? deps.now() : Date.now()).toISOString();
}
function storeOf(deps) {
  const d = deps || {};
  return d.store || createStore({ env: d.env, fetch: d.fetch, timeoutMs: d.storeTimeoutMs });
}
function publicQueueRecord(r) {
  if (!r) return null;
  return {
    id: r.id, type: r.type, status: r.status, attempts: r.attempts || 0,
    amount: r.amount, itemId: r.itemId, paymentId: r.paymentId || null,
    payoutPaymentId: r.payoutPaymentId || null, txid: r.txid || null,
    network: r.network || null, code: r.code || null, kind: r.kind || null,
    createdAt: r.createdAt, updatedAt: r.updatedAt,
    lastAttemptAt: r.lastAttemptAt || null, sentAt: r.sentAt || null,
  };
}

// Create-or-return the queue record for an idempotencyKey. A second call
// with the same key returns the existing record untouched (attempts and
// status preserved); a key reused for a different amount/item/recipient is
// a conflict and must not pay.
async function enqueue(deps, input) {
  const store = storeOf(deps);
  const id = cleanId(input.idempotencyKey);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null, created: false };
  const ts = nowIso(deps);
  const fresh = {
    id, type: input.type === 'refund' ? 'refund' : 'payout',
    status: 'pending', attempts: 0,
    amount: Number(input.amount), itemId: String(input.itemId || ''),
    paymentId: input.paymentId || null, payoutPaymentId: null, txid: null,
    network: input.network || store.network, code: null,
    kind: input.kind || null,
    uid: String(input.uid || ''),
    createdAt: ts, updatedAt: ts, lastAttemptAt: null, sentAt: null,
  };
  const put = await store.setJSONIfAbsent(QUEUE_KIND, id, fresh);
  if (!put.ok) return { stored: false, code: put.code, record: null, created: false };
  await store.addToIndex(QUEUE_INDEX, id);
  if (fresh.uid) await store.addToIndex(`queue-by-user-${uidIndexId(fresh.uid)}`, id);
  if (put.created) return { stored: true, code: null, record: fresh, created: true };
  const got = await store.getJSON(QUEUE_KIND, id);
  const existing = got.value;
  if (!existing) return { stored: false, code: 'store_unavailable', record: null, created: false };
  if (String(existing.uid) !== fresh.uid ||
      Math.abs(Number(existing.amount) - fresh.amount) > 1e-7 ||
      String(existing.itemId) !== fresh.itemId) {
    return { stored: true, code: 'idempotency_key_conflict', record: existing, created: false, conflict: true };
  }
  return { stored: true, code: null, record: existing, created: false };
}

async function updateRecord(deps, id, patch) {
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null };
  const got = await store.getJSON(QUEUE_KIND, cleanId(id));
  if (!got.ok || !got.value) return { stored: false, code: got.code || 'queue_record_missing', record: null };
  const next = Object.assign({}, got.value, patch, { updatedAt: nowIso(deps) });
  const put = await store.setJSON(QUEUE_KIND, cleanId(id), next);
  return { stored: put.stored, code: put.code, record: put.stored ? next : got.value };
}

// One payout attempt is about to run: attempts+1, status back to pending.
async function recordAttempt(deps, id) {
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null };
  const got = await store.getJSON(QUEUE_KIND, cleanId(id));
  if (!got.ok || !got.value) return { stored: false, code: got.code || 'queue_record_missing', record: null };
  if (got.value.status === 'sent') return { stored: true, code: null, record: got.value };
  return updateRecord(deps, id, {
    status: 'pending', code: null,
    attempts: (Number(got.value.attempts) || 0) + 1,
    lastAttemptAt: nowIso(deps),
  });
}
async function markSent(deps, id, extra) {
  const e = extra || {};
  const patch = { status: 'sent', code: e.code || null,
    payoutPaymentId: e.payoutPaymentId || null, txid: e.txid || null, sentAt: nowIso(deps) };
  if (e.network) patch.network = e.network;
  return updateRecord(deps, id, patch);
}
async function markBlocked(deps, id, extra) {
  const e = extra || {};
  const patch = { status: 'blocked', code: e.code || 'payout_blocked',
    payoutPaymentId: e.payoutPaymentId || null };
  if (e.network) patch.network = e.network;
  return updateRecord(deps, id, patch);
}

// Admin aggregate only — counts, never records or uids.
async function queueCounts(deps) {
  const store = storeOf(deps);
  if (!store.configured) {
    return { configured: false, counts: null, code: 'store_not_configured' };
  }
  const list = await store.listJSON(QUEUE_KIND, QUEUE_INDEX, 500);
  if (!list.ok) return { configured: true, counts: null, code: list.code };
  const counts = { total: 0, pending: 0, blocked: 0, sent: 0, refunds: 0, payouts: 0 };
  for (const r of list.values) {
    counts.total += 1;
    if (counts[r.status] !== undefined) counts[r.status] += 1;
    if (r.type === 'refund') counts.refunds += 1; else counts.payouts += 1;
  }
  return { configured: true, counts, code: null };
}

// A signed-in Pioneer's own queue records (refunds cross-device list).
// Filtered server-side by uid; returned shape has no uid.
async function queueForUser(deps, uid, type) {
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', records: [] };
  const list = await store.listJSON(QUEUE_KIND, `queue-by-user-${uidIndexId(uid)}`, 200);
  if (!list.ok) return { stored: false, code: list.code, records: [] };
  const records = list.values
    .filter(r => String(r.uid) === String(uid) && (!type || r.type === type))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(publicQueueRecord);
  return { stored: true, code: null, records };
}

module.exports = {
  enqueue, recordAttempt, markSent, markBlocked, queueCounts, queueForUser,
  publicQueueRecord, storeOf, QUEUE_INDEX, QUEUE_KIND,
};
