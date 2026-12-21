'use strict';
// Durable refund/payout queue (Isaac, 21 Dec 2026), backed by the optional
// Upstash store (api/_store.js). One record per idempotencyKey, so the
// delete-time refund attempt, the "Approve automatic refund" retry, owner
// proof approval and operator payout retries all converge on the same
// record and can never double-pay.
//
// Record: {id, type:'refund'|'payout',
// status:'pending'|'blocked'|'sent'|'manual_sent', attempts, amount,
// itemId, paymentId (original funding payment for a refund),
// payoutPaymentId, txid, network, code, kind, createdAt, updatedAt,
// lastAttemptAt, sentAt, manualSentAt, uid, payoutAddress}. The uid and
// the recipient's voluntary PUBLIC payoutAddress are SERVER-ONLY:
// publicQueueRecord() (own-user shape, masked address only) is the only
// shape allowed to leave the server, except the dedicated ADMIN_SECRET
// manual-pay queue endpoint which returns the full address so Isaac can
// pay manually from the receiving (WRP) wallet while Pi outgoing-wallet
// approval is blocked. Neither uid nor address may ever reach logs,
// PI_ADMIN_ALERT payloads, public lists or admin-status summaries.
// 'sent' and 'manual_sent' are both terminal/immutable: automatic
// payout/refund retries treat manual_sent exactly like sent and never
// execute again, so a manual payment can never be double-paid.
//
// With no store configured every function degrades gracefully
// ({stored:false}) and behaviour is exactly the pre-queue logs-only flow.
const { createStore, uidIndexId, cleanId } = require('./_store');
const L = require('../logic');

const TERMINAL_STATUSES = ['sent', 'manual_sent'];
function isTerminalStatus(status) { return TERMINAL_STATUSES.includes(status); }
function validPayoutAddress(value) {
  const v = L.validatePublicPiAddress(value);
  return v.ok ? v.address : null;
}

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
    manualSentAt: r.manualSentAt || null,
    paidManual: r.status === 'manual_sent',
    // Own-record shape only: masked, never the full address.
    payoutAddressMasked: L.maskPayoutAddress(r.payoutAddress),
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
    // Voluntary public address, re-validated here (checksum) even though
    // callers validate first; an invalid value is dropped, never stored.
    payoutAddress: validPayoutAddress(input.payoutAddress),
    createdAt: ts, updatedAt: ts, lastAttemptAt: null, sentAt: null,
    manualSentAt: null,
  };
  const put = await store.setJSONIfAbsent(QUEUE_KIND, id, fresh);
  if (!put.ok) return { stored: false, code: put.code, record: null, created: false };
  // Index writes pipelined (heals a creator that crashed between SET NX
  // and indexing, so retries re-assert them).
  const indexCmds = [['SADD', store.indexKey(QUEUE_INDEX), id]];
  if (fresh.uid) indexCmds.push(['SADD', store.indexKey(`queue-by-user-${uidIndexId(fresh.uid)}`), id]);
  await store.pipelineRaw(indexCmds);
  if (put.created) return { stored: true, code: null, record: fresh, created: true };
  const got = await store.getJSON(QUEUE_KIND, id);
  const existing = got.value;
  if (!existing) return { stored: false, code: 'store_unavailable', record: null, created: false };
  if (String(existing.uid) !== fresh.uid ||
      Math.abs(Number(existing.amount) - fresh.amount) > 1e-7 ||
      String(existing.itemId) !== fresh.itemId) {
    return { stored: true, code: 'idempotency_key_conflict', record: existing, created: false, conflict: true };
  }
  // Recipient (re)supplied their voluntary public address on a retry:
  // update the private field atomically, but never on a terminal record
  // (a sent/manual_sent record is immutable) and never for another uid.
  if (fresh.payoutAddress && fresh.payoutAddress !== existing.payoutAddress &&
      !isTerminalStatus(existing.status)) {
    const upd = await setPayoutAddress(deps, id, fresh.uid, fresh.payoutAddress);
    if (upd.record) return { stored: true, code: null, record: upd.record, created: false };
  }
  return { stored: true, code: null, record: existing, created: false };
}

const PATCH_SCRIPT = `-- hm-queue-patch-v1
local cur = redis.call('GET', KEYS[1])
if not cur then return false end
local rec = cjson.decode(cur)
local patch = cjson.decode(ARGV[1])
if rec.status == 'sent' or rec.status == 'manual_sent' then return cur end
for k, v in pairs(patch) do rec[k] = v end
rec.updatedAt = ARGV[2]
local out = cjson.encode(rec)
redis.call('SET', KEYS[1], out)
return out`;
const ATTEMPT_SCRIPT = `-- hm-queue-attempt-v1
local cur = redis.call('GET', KEYS[1])
if not cur then return false end
local rec = cjson.decode(cur)
if rec.status == 'sent' or rec.status == 'manual_sent' then return cur end
rec.attempts = (tonumber(rec.attempts) or 0) + 1
rec.status = 'pending'
rec.code = cjson.null
rec.lastAttemptAt = ARGV[1]
rec.updatedAt = ARGV[1]
local out = cjson.encode(rec)
redis.call('SET', KEYS[1], out)
return out`;

function parseRecord(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch (e) { return null; }
}
async function updateRecord(deps, id, patch) {
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null };
  const r = await store.evalRaw(PATCH_SCRIPT, [store.key(QUEUE_KIND, cleanId(id))],
    [JSON.stringify(patch), nowIso(deps)]);
  if (!r.ok) return { stored: false, code: r.code, record: null };
  const record = parseRecord(r.result);
  if (!record) return { stored: false, code: 'queue_record_missing', record: null };
  return { stored: true, code: null, record };
}

// One payout attempt is about to run: attempts+1, status back to pending
// (single atomic EVAL; a sent record is returned untouched).
async function recordAttempt(deps, id) {
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null };
  const r = await store.evalRaw(ATTEMPT_SCRIPT, [store.key(QUEUE_KIND, cleanId(id))], [nowIso(deps)]);
  if (!r.ok) return { stored: false, code: r.code, record: null };
  const record = parseRecord(r.result);
  if (!record) return { stored: false, code: 'queue_record_missing', record: null };
  return { stored: true, code: null, record };
}

// Recipient updates their voluntary public payout address (single atomic
// EVAL): only the record's own uid, only while pending/blocked. A
// terminal record keeps the address it was paid to, forever.
const ADDRESS_SCRIPT = `-- hm-queue-address-v1
local cur = redis.call('GET', KEYS[1])
if not cur then return cjson.encode({ok=false, code='queue_record_missing'}) end
local rec = cjson.decode(cur)
if tostring(rec.uid or '') ~= ARGV[2] then return cjson.encode({ok=false, code='payout_address_uid_mismatch', record=rec}) end
if rec.status == 'sent' or rec.status == 'manual_sent' then
  if rec.payoutAddress == ARGV[1] then return cjson.encode({ok=true, changed=false, record=rec}) end
  return cjson.encode({ok=false, code='queue_already_paid', record=rec})
end
local changed = rec.payoutAddress ~= ARGV[1]
rec.payoutAddress = ARGV[1]
rec.payoutAddressUpdatedAt = ARGV[3]
rec.updatedAt = ARGV[3]
redis.call('SET', KEYS[1], cjson.encode(rec))
return cjson.encode({ok=true, changed=changed, record=rec})`;
async function setPayoutAddress(deps, id, uid, address) {
  const valid = validPayoutAddress(address);
  if (!valid) return { stored: false, code: 'invalid_payout_address', record: null };
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null };
  const r = await store.evalRaw(ADDRESS_SCRIPT, [store.key(QUEUE_KIND, cleanId(id))],
    [valid, String(uid || ''), nowIso(deps)]);
  if (!r.ok) return { stored: false, code: r.code, record: null };
  const out = parseRecord(r.result);
  if (!out) return { stored: false, code: 'store_unavailable', record: null };
  return { stored: Boolean(out.ok), code: out.code || null,
    changed: Boolean(out.changed), record: out.record || null };
}

// Manual-paid marking (single atomic EVAL, caller also holds the
// distributed payout lock): only pending/blocked -> manual_sent, amount
// must match the queue amount exactly (compared in stroops, 1e-7 Pi),
// txid is stored normalized. Re-marking with the SAME txid+amount is
// idempotent (changed:false); a different txid/amount on a terminal
// record is a conflict and changes nothing. If the admin confirms the
// address actually paid to (ARGV[4], may be empty), it must equal the
// stored voluntary address — guarding against the address changing
// between reading the manual queue and sending the manual payment.
const MANUAL_SCRIPT = `-- hm-queue-manual-v1
local cur = redis.call('GET', KEYS[1])
if not cur then return cjson.encode({ok=false, code='queue_record_missing'}) end
local rec = cjson.decode(cur)
local wantStroops = tonumber(ARGV[2])
local haveStroops = math.floor((tonumber(rec.amount) or 0) * 10000000 + 0.5)
if rec.status == 'sent' or rec.status == 'manual_sent' then
  if rec.txid == ARGV[1] and haveStroops == wantStroops then
    return cjson.encode({ok=true, changed=false, record=rec})
  end
  return cjson.encode({ok=false, code='manual_mark_conflict', record=rec})
end
if rec.status ~= 'pending' and rec.status ~= 'blocked' then
  return cjson.encode({ok=false, code='manual_mark_conflict', record=rec})
end
if haveStroops ~= wantStroops then
  return cjson.encode({ok=false, code='manual_amount_mismatch', record=rec})
end
if ARGV[4] ~= '' and rec.payoutAddress ~= ARGV[4] then
  return cjson.encode({ok=false, code='manual_address_mismatch', record=rec})
end
rec.status = 'manual_sent'
rec.txid = ARGV[1]
rec.code = 'manual_payout_sent'
rec.sentAt = ARGV[3]
rec.manualSentAt = ARGV[3]
rec.updatedAt = ARGV[3]
redis.call('SET', KEYS[1], cjson.encode(rec))
return cjson.encode({ok=true, changed=true, record=rec})`;
function validTxid(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value)
    ? value.toLowerCase() : null;
}
function amountStroops(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  const stroops = Math.round(n * 1e7);
  if (Math.abs(n * 1e7 - stroops) > 1e-6) return null; // max 7dp
  return stroops;
}
async function markManualSent(deps, id, input) {
  const inp = input || {};
  const txid = validTxid(inp.txid);
  if (!txid) return { stored: false, code: 'invalid_txid', record: null };
  const stroops = amountStroops(inp.amount);
  if (stroops === null) return { stored: false, code: 'invalid_amount', record: null };
  let confirmAddress = '';
  if (inp.payoutAddress !== undefined && inp.payoutAddress !== null && inp.payoutAddress !== '') {
    confirmAddress = validPayoutAddress(inp.payoutAddress);
    if (!confirmAddress) return { stored: false, code: 'invalid_payout_address', record: null };
  }
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', record: null };
  const r = await store.evalRaw(MANUAL_SCRIPT, [store.key(QUEUE_KIND, cleanId(id))],
    [txid, String(stroops), nowIso(deps), confirmAddress]);
  if (!r.ok) return { stored: false, code: r.code, record: null };
  const out = parseRecord(r.result);
  if (!out) return { stored: false, code: 'store_unavailable', record: null };
  return { stored: Boolean(out.ok), code: out.code || null,
    changed: Boolean(out.changed), record: out.record || null };
}

// Admin manual-pay queue (ADMIN_SECRET endpoint only): pending/blocked
// records WITH the full voluntary payout address Isaac needs to pay
// manually, but still never the uid. Capped; counts stay in queueCounts.
async function manualPayQueue(deps, cap) {
  const store = storeOf(deps);
  if (!store.configured) return { configured: false, code: 'store_not_configured', records: [] };
  const list = await store.listJSON(QUEUE_KIND, QUEUE_INDEX, 200);
  if (!list.ok) return { configured: true, code: list.code, records: [] };
  const limit = Math.max(1, Math.min(Number(cap) || 100, 100));
  const records = list.values
    .filter(r => r.status === 'pending' || r.status === 'blocked')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .slice(0, limit)
    .map(r => ({
      idempotencyKey: r.id, type: r.type, kind: r.kind || null,
      status: r.status, amount: r.amount, itemId: r.itemId,
      paymentId: r.paymentId || null, payoutPaymentId: r.payoutPaymentId || null,
      network: r.network || null, code: r.code || null,
      attempts: r.attempts || 0,
      payoutAddress: validPayoutAddress(r.payoutAddress),
      payoutAddressMasked: L.maskPayoutAddress(r.payoutAddress),
      createdAt: r.createdAt, updatedAt: r.updatedAt,
    }));
  return { configured: true, code: null, records,
    truncated: (list.total || 0) > 200 };
}

// Distributed payout lock (traffic audit): the in-process serializer in
// _a2u only covers one serverless instance, so two instances could both
// pass the incomplete-payments check and create two A2U payments for the
// same idempotencyKey. When the store is configured, callers hold this
// Redis lock across enqueue -> attempt -> execute -> mark. Fail-fast
// (no polling commands burned): a contender gets payout_in_progress and
// retries the same idempotent flow. Store configured but unreachable =
// fail closed (payout_lock_unavailable) rather than pay unguarded.
// No store = previous per-instance behaviour, lock is a no-op.
// TTL 120s covers the worst-case payout chain (Pi 10s x4 + Horizon 9s x3
// + fee 3s); a crashed holder blocks payouts for at most that long.
const PAYOUT_LOCK_TTL_MS = 120000;
async function acquirePayoutLock(deps) {
  const store = storeOf(deps);
  if (!store.configured) return { acquired: true, configured: false, code: null, lock: null };
  const r = await store.acquireLock('payout', PAYOUT_LOCK_TTL_MS);
  if (!r.ok) return { acquired: false, configured: true, code: 'payout_lock_unavailable', lock: null };
  if (!r.acquired) return { acquired: false, configured: true, code: 'payout_in_progress', lock: null };
  return { acquired: true, configured: true, code: null, lock: { store, token: r.token } };
}
async function releasePayoutLock(held) {
  if (held && held.lock) await held.lock.store.releaseLock('payout', held.lock.token).catch(() => {});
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
  const list = await store.listJSON(QUEUE_KIND, QUEUE_INDEX, 200);
  if (!list.ok) return { configured: true, counts: null, code: list.code };
  const counts = { total: 0, pending: 0, blocked: 0, sent: 0, manual_sent: 0, refunds: 0, payouts: 0 };
  for (const r of list.values) {
    counts.total += 1;
    if (counts[r.status] !== undefined) counts[r.status] += 1;
    if (r.type === 'refund') counts.refunds += 1; else counts.payouts += 1;
  }
  return { configured: true, counts, code: null, truncated: (list.total || 0) > 200 };
}

// A signed-in Pioneer's own queue records (refunds cross-device list).
// Filtered server-side by uid; returned shape has no uid.
async function queueForUser(deps, uid, type) {
  const store = storeOf(deps);
  if (!store.configured) return { stored: false, code: 'store_not_configured', records: [] };
  const list = await store.listJSON(QUEUE_KIND, `queue-by-user-${uidIndexId(uid)}`, 50);
  if (!list.ok) return { stored: false, code: list.code, records: [] };
  const records = list.values
    .filter(r => String(r.uid) === String(uid) && (!type || r.type === type))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(publicQueueRecord);
  return { stored: true, code: null, records };
}

module.exports = {
  enqueue, recordAttempt, markSent, markBlocked, queueCounts, queueForUser,
  setPayoutAddress, markManualSent, manualPayQueue,
  isTerminalStatus, validPayoutAddress, validTxid, amountStroops,
  acquirePayoutLock, releasePayoutLock, PAYOUT_LOCK_TTL_MS,
  publicQueueRecord, storeOf, QUEUE_INDEX, QUEUE_KIND,
};
