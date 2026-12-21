'use strict';
// Cross-device missions + refunds (Isaac, 21 Dec 2026), backed by the
// optional Upstash store. Without a store configured every endpoint
// answers {stored:false} and the client keeps its device-local records
// (the pre-existing behaviour) — nothing breaks, nothing is faked.
//
// Identity: every write is authenticated with the Pi access token and the
// uid/username come from Pi GET /v2/me, never from the request body.
// ownerUid/claimantUid are stored server-side only (needed to pay the
// claimant) and stripped from every response by publicMission().
//
// Funded missions: creating a server mission requires the original
// User-to-App funding payment, verified against Pi (direction, payer,
// kind, missionId, verified on-chain tx, amount = reward + 5% fee).
// Claim captures claimantUid; proof must come from that claimant; owner
// approval triggers the automatic A2U payout to the captured uid through
// the durable queue (idempotencyKey payout-<missionId>), staying
// approved_pending_payout/blocked — never marked paid — until the chain
// tx + Pi completion succeed.
const L = require('../logic');
const { createStore, cleanId } = require('./_store');
const queue = require('./_queue');
const { rateLimit, bodyTooLarge, isPlainBody, safeError } = require('./_ratelimit');

const MISSION_KIND = 'mission';
const MISSION_INDEX = 'missions';
const MISSION_SORTED_INDEX = 'missions-z'; // score = createdAt ms
const BOARD_CAP = 50;
const BOARD_CACHE_ID = 'missions-board-v1';
const BOARD_CACHE_TTL_SEC = 60;
const DELETED_TTL_SEC = 30 * 24 * 3600;

function storeOf(deps) {
  const d = deps || {};
  return d.store || createStore({ env: d.env, fetch: d.fetch, timeoutMs: d.storeTimeoutMs });
}
function queueDeps(deps, store) {
  const d = deps || {};
  return { store, env: d.env, fetch: d.fetch, now: d.now };
}
function nowIso(deps) {
  return new Date(deps && deps.now ? deps.now() : Date.now()).toISOString();
}
function publicMission(m) {
  if (!m) return null;
  return {
    id: m.id, title: m.title, description: m.description, category: m.category,
    country: m.country, city: m.city, language: m.language,
    reward: m.reward, status: m.status, poster: m.poster,
    deadline: m.deadline || '', demo: false, server: true,
    proof: m.proof || null,
    claimantUsername: m.claimantUsername || null,
    funding: m.funding ? {
      paymentId: m.funding.paymentId, txid: m.funding.txid || null,
      amount: m.funding.amount, network: m.funding.network || null,
      verified: Boolean(m.funding.verified),
    } : null,
    payoutStatus: m.payoutStatus || null,
    createdAt: m.createdAt, updatedAt: m.updatedAt,
  };
}
// SET + board-cache invalidation in one pipeline (2 commands, same as
// the old SET+SADD; index membership only changes on create/delete).
async function saveMission(store, mission, deps) {
  mission.updatedAt = nowIso(deps);
  const r = await store.pipelineRaw([
    ['SET', store.key(MISSION_KIND, mission.id), JSON.stringify(mission)],
    ['DEL', store.key('cache', BOARD_CACHE_ID)],
  ]);
  return { ok: r.ok, code: r.code, stored: r.ok && r.results[0] === 'OK' };
}
// Optional voluntary PUBLIC payout address from the completer (claim /
// proof / payout-address): absent/blank = keep whatever is saved; a
// supplied value must pass strict G... checksum validation or the whole
// request is rejected — a seed ('S...') is never stored. Stored only as
// mission.claimantPayoutAddress (server-only; publicMission is an
// allowlist and never returns it) and copied into the payout queue
// record at approval. The claimant sees only their own masked address.
function optionalPayoutAddress(body) {
  const raw = body ? body.payoutAddress : undefined;
  if (raw === undefined || raw === null || raw === '') return { address: null };
  const v = L.validatePublicPiAddress(raw);
  if (!v.ok) {
    return { error: 'payoutAddress must be a valid public Pi address (starts with G). Never enter a seed phrase or secret seed.' };
  }
  return { address: v.address };
}
function boardCacheHeaders(res) {
  // Public board only: CDN absorbs repeat traffic; origin rebuilds are
  // additionally shielded by the 60s Redis board cache below. Claim /
  // approve always re-read the mission server-side, so <=15s board
  // staleness cannot double-claim or double-pay.
  if (res && typeof res.setHeader === 'function') {
    res.setHeader('Cache-Control', 'public, s-maxage=15, stale-while-revalidate=60');
  }
}

function makeMissionsHandler(config, depsOverride) {
  const cfg = config || {};
  return async (req, res) => {
    const deps = depsOverride || {};
    const { pi, json } = deps.piJson || require('./_pi');
    const store = storeOf(deps);
    const env = deps.env || process.env;

    if (req.method === 'GET') {
      if (!rateLimit(req, res, json, 'missions-get', 120, deps)) return;
      if (!store.configured) {
        return json(res, 200, { ok: true, stored: false, code: 'store_not_configured', missions: [] });
      }
      // Hot path: 1 Redis command (board cache) instead of SMEMBERS +
      // up to 200 GETs per page load. Mutations DEL the cache, so a
      // rebuild happens at most once per change / TTL window.
      const cached = await store.getJSON('cache', BOARD_CACHE_ID);
      if (!cached.ok) return json(res, 200, { ok: true, stored: false, code: cached.code, missions: [] });
      if (cached.value && Array.isArray(cached.value.missions)) {
        boardCacheHeaders(res);
        return json(res, 200, { ok: true, stored: true, missions: cached.value.missions });
      }
      const sorted = await store.listJSONSorted(MISSION_KIND, MISSION_SORTED_INDEX, BOARD_CAP);
      if (!sorted.ok) return json(res, 200, { ok: true, stored: false, code: sorted.code, missions: [] });
      let values = sorted.values;
      // One-time migration: missions created before the sorted index
      // live only in the legacy set. Backfill once (flag-guarded), then
      // never SMEMBERS on this path again.
      const flag = await store.getJSON('cache', 'missions-z-backfilled');
      if (flag.ok && !flag.value) {
        const legacy = await store.listJSON(MISSION_KIND, MISSION_INDEX, 200);
        if (legacy.ok && legacy.values.length) {
          await store.pipelineRaw(legacy.values.filter(m => m.status !== 'deleted').map(m =>
            ['ZADD', store.indexKey(MISSION_SORTED_INDEX),
             String(Date.parse(m.createdAt) || 0), cleanId(m.id)]));
          const seen = new Set(values.map(m => String(m.id)));
          values = values.concat(legacy.values.filter(m => !seen.has(String(m.id))));
        }
        if (legacy.ok) await store.setJSON('cache', 'missions-z-backfilled', { at: nowIso(deps) });
      }
      const missions = values
        .filter(m => m.status !== 'deleted')
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, BOARD_CAP)
        .map(publicMission);
      await store.setJSON('cache', BOARD_CACHE_ID,
        { missions, builtAt: nowIso(deps) }, { ttlSec: BOARD_CACHE_TTL_SEC });
      boardCacheHeaders(res);
      return json(res, 200, { ok: true, stored: true, missions });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST only' });

    if (!rateLimit(req, res, json, 'missions-post', 60, deps)) return;
    if (bodyTooLarge(req)) return json(res, 413, { error: 'Request body too large' });
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token || token.length > 4096) return json(res, 401, { error: 'Missing Pi access token' });
    const body = req.body || {};
    if (!isPlainBody(body)) return json(res, 400, { error: 'JSON object body required' });
    const action = String(body.action || 'create');
    try {
      const me = await pi('/me', { method: 'GET', token });
      if (!me || !me.uid) return json(res, 401, { error: 'Pi identity could not be verified' });
      if (!store.configured) {
        return json(res, 202, { ok: true, stored: false, code: 'store_not_configured',
          note: 'Server store not configured; mission stays on this device only.' });
      }

      if (action === 'create') {
        const input = body.mission || {};
        const mission = {
          title: String(input.title || '').trim().slice(0, 160),
          description: String(input.description || '').trim().slice(0, 2000),
          category: String(input.category || '').slice(0, 80), country: String(input.country || '').trim().slice(0, 80),
          city: String(input.city || '').trim().slice(0, 80),
          language: String(input.language || '').trim().slice(0, 80),
          reward: Number(input.reward), deadline: String(input.deadline || '').slice(0, 32),
        };
        const v = L.validateMission(mission);
        if (!v.ok) return json(res, 400, { error: v.errors.join(' ') });
        const id = cleanId(input.id);
        if (!/^m-[A-Za-z0-9:_-]{1,80}$/.test(id)) return json(res, 400, { error: 'valid mission id required' });
        const existing = (await store.getJSON(MISSION_KIND, id)).value;
        if (existing) {
          if (String(existing.ownerUid) !== String(me.uid)) {
            return json(res, 409, { error: 'Mission id already exists for another poster' });
          }
          return json(res, 200, { ok: true, stored: true, alreadyStored: true, mission: publicMission(existing) });
        }
        // Funded item: verify the original U2A payment with Pi before the
        // mission can appear on other devices.
        const paymentId = String((input.funding && input.funding.paymentId) || body.paymentId || '');
        if (!paymentId) {
          return json(res, 400, { error: 'A funded mission needs its Pi funding paymentId to be stored cross-device.' });
        }
        const payment = await pi(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
        const expected = L.fundingAmount(mission.reward);
        if (payment.direction !== 'user_to_app') return json(res, 400, { error: 'Not a user-to-app payment' });
        if (String(payment.user_uid) !== String(me.uid)) return json(res, 403, { error: 'Funding payment belongs to a different user' });
        if (!payment.metadata || payment.metadata.kind !== 'mission_funding' ||
            String(payment.metadata.missionId || '') !== id) {
          return json(res, 400, { error: 'Funding payment does not match this mission' });
        }
        if (payment.status && (payment.status.cancelled || payment.status.user_cancelled)) {
          return json(res, 400, { error: 'Funding payment was cancelled' });
        }
        if (!(payment.status && payment.status.transaction_verified &&
              payment.transaction && payment.transaction.txid)) {
          return json(res, 400, { error: 'Funding payment is not verified on-chain yet' });
        }
        if (Math.abs(Number(payment.amount) - expected) > 0.0001) {
          return json(res, 400, { error: 'Funding amount must equal reward + 5% fee' });
        }
        const record = Object.assign({}, mission, {
          id, status: 'open',
          poster: '@' + (me.username || 'Pioneer'),
          ownerUid: String(me.uid), claimantUid: null, claimantUsername: null,
          proof: null, payoutStatus: null,
          funding: { paymentId, txid: payment.transaction.txid,
            amount: Number(payment.amount), network: payment.network || null, verified: true },
          createdAt: nowIso(deps), updatedAt: nowIso(deps),
        });
        const put = await store.setJSONIfAbsent(MISSION_KIND, id, record);
        if (!put.ok) return json(res, 202, { ok: true, stored: false, code: put.code, mission: publicMission(record) });
        await store.pipelineRaw([
          ['SADD', store.indexKey(MISSION_INDEX), id],
          ['ZADD', store.indexKey(MISSION_SORTED_INDEX),
           String(Date.parse(record.createdAt) || Date.now()), id],
          ['DEL', store.key('cache', BOARD_CACHE_ID)],
        ]);
        if (!put.created) {
          const raced = (await store.getJSON(MISSION_KIND, id)).value;
          if (raced && String(raced.ownerUid) === String(me.uid)) {
            return json(res, 200, { ok: true, stored: true, alreadyStored: true, mission: publicMission(raced) });
          }
          return json(res, 409, { error: 'Mission id already exists for another poster' });
        }
        return json(res, 201, { ok: true, stored: true, mission: publicMission(record) });
      }

      // All remaining actions operate on an existing stored mission.
      const id = cleanId(body.missionId || body.id);
      const got = await store.getJSON(MISSION_KIND, id);
      const mission = got.value;
      if (!mission || mission.status === 'deleted') return json(res, 404, { error: 'Mission not found on server' });

      if (action === 'claim') {
        const addr = optionalPayoutAddress(body);
        if (addr.error) return json(res, 400, { error: addr.error, code: 'invalid_payout_address' });
        if (String(mission.ownerUid) === String(me.uid)) {
          return json(res, 400, { error: 'You cannot claim your own mission' });
        }
        const alreadyMine = mission.status === 'claimed' &&
          String(mission.claimantUid) === String(me.uid);
        if (alreadyMine && (!addr.address || addr.address === mission.claimantPayoutAddress)) {
          return json(res, 200, { ok: true, stored: true, alreadyClaimed: true,
            payoutAddressMasked: L.maskPayoutAddress(mission.claimantPayoutAddress),
            mission: publicMission(mission) });
        }
        // alreadyMine + a new address falls through to the locked section
        // below, which re-reads fresh state before saving (no stale save).
        if (mission.status !== 'open' && !alreadyMine) return json(res, 409, { error: `Mission is ${mission.status}, not open` });
        // Per-mission mutex + re-read inside it: two concurrent claims
        // (or claim vs delete) can no longer both pass the open check
        // and overwrite each other last-write-wins.
        const lock = await store.acquireLock(`mission-${id}`, 15000);
        if (!lock.ok) return json(res, 503, { error: 'Mission store unavailable; retry shortly', code: lock.code });
        if (!lock.acquired) return json(res, 409, { error: 'Mission is being updated; retry shortly', code: 'mission_busy' });
        try {
          const fresh = (await store.getJSON(MISSION_KIND, id)).value;
          if (!fresh || fresh.status === 'deleted') return json(res, 404, { error: 'Mission not found on server' });
          if (String(fresh.ownerUid) === String(me.uid)) {
            return json(res, 400, { error: 'You cannot claim your own mission' });
          }
          if (fresh.status === 'claimed' && String(fresh.claimantUid) === String(me.uid)) {
            if (addr.address && addr.address !== fresh.claimantPayoutAddress) {
              fresh.claimantPayoutAddress = addr.address;
              await saveMission(store, fresh, deps);
            }
            return json(res, 200, { ok: true, stored: true, alreadyClaimed: true,
              payoutAddressMasked: L.maskPayoutAddress(fresh.claimantPayoutAddress),
              mission: publicMission(fresh) });
          }
          if (fresh.status !== 'open') return json(res, 409, { error: `Mission is ${fresh.status}, not open` });
          // Funding already refunded to the poster: claiming would let
          // approval pay the reward a second time from the float.
          if (fresh.funding && fresh.funding.paymentId) {
            const refundKey = ('refund-' + String(fresh.funding.paymentId))
              .replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
            const refund = await store.getJSON(queue.QUEUE_KIND, refundKey);
            if (refund.value && queue.isTerminalStatus(refund.value.status)) {
              return json(res, 409, { error: 'Mission funding was already refunded; it cannot be claimed', code: 'mission_refunded' });
            }
          }
          fresh.status = 'claimed';
          fresh.claimantUid = String(me.uid); // captured server-side from /me
          fresh.claimantUsername = me.username || null;
          // Voluntary public address tied to the /me uid, server-only.
          fresh.claimantPayoutAddress = addr.address || null;
          fresh.claimedAt = nowIso(deps);
          await saveMission(store, fresh, deps);
          return json(res, 200, { ok: true, stored: true,
            payoutAddressMasked: L.maskPayoutAddress(fresh.claimantPayoutAddress),
            mission: publicMission(fresh) });
        } finally { await store.releaseLock(`mission-${id}`, lock.token).catch(() => {}); }
      }

      if (action === 'proof') {
        const addr = optionalPayoutAddress(body);
        if (addr.error) return json(res, 400, { error: addr.error, code: 'invalid_payout_address' });
        if (String(mission.claimantUid || '') !== String(me.uid)) {
          return json(res, 403, { error: 'Only the Pioneer who claimed this mission can submit proof' });
        }
        if (!['claimed', 'submitted'].includes(mission.status)) {
          return json(res, 409, { error: `Mission is ${mission.status}; proof needs a claimed mission` });
        }
        const proof = String(body.proof || '').trim().slice(0, 2000);
        if (proof.length < 10) return json(res, 400, { error: 'Proof text needs at least 10 characters' });
        mission.proof = proof;
        mission.status = 'submitted';
        mission.claimantUid = String(me.uid); // re-capture from /me
        mission.claimantUsername = me.username || mission.claimantUsername;
        if (addr.address) mission.claimantPayoutAddress = addr.address;
        mission.submittedAt = nowIso(deps);
        await saveMission(store, mission, deps);
        return json(res, 200, { ok: true, stored: true,
          payoutAddressMasked: L.maskPayoutAddress(mission.claimantPayoutAddress),
          mission: publicMission(mission) });
      }

      // Completer adds/updates their voluntary public payout address
      // after proof (e.g. payout queued/blocked, manual pay pending).
      // Holds the distributed payout lock so the address cannot change
      // while an automatic payout or manual mark is in flight; a paid
      // (sent/manual_sent) record's address is immutable.
      if (action === 'payout-address') {
        const addr = optionalPayoutAddress(body);
        if (addr.error || !addr.address) {
          return json(res, 400, { error: addr.error ||
            'payoutAddress must be a valid public Pi address (starts with G). Never enter a seed phrase or secret seed.',
            code: 'invalid_payout_address' });
        }
        if (String(mission.claimantUid || '') !== String(me.uid)) {
          return json(res, 403, { error: 'Only the Pioneer who claimed this mission can set its payout address' });
        }
        if (!['claimed', 'submitted', 'approved_pending_payout'].includes(mission.status)) {
          return json(res, 409, { error: `Mission is ${mission.status}; payout address can no longer be changed`,
            code: 'queue_already_paid' });
        }
        const qd = queueDeps(deps, store);
        const held = await queue.acquirePayoutLock(qd);
        if (!held.acquired) {
          return json(res, 409, { error: 'A payout is in progress; retry setting the payout address in a moment.',
            code: held.code });
        }
        try {
          const fresh = (await store.getJSON(MISSION_KIND, id)).value;
          if (!fresh || fresh.status === 'deleted') return json(res, 404, { error: 'Mission not found on server' });
          if (String(fresh.claimantUid || '') !== String(me.uid)) {
            return json(res, 403, { error: 'Only the Pioneer who claimed this mission can set its payout address' });
          }
          if (!['claimed', 'submitted', 'approved_pending_payout'].includes(fresh.status)) {
            return json(res, 409, { error: `Mission is ${fresh.status}; payout address can no longer be changed`,
              code: 'queue_already_paid' });
          }
          const idempotencyKey = ('payout-' + fresh.id).replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
          const existing = await store.getJSON(queue.QUEUE_KIND, idempotencyKey);
          if (existing.value && queue.isTerminalStatus(existing.value.status)) {
            return json(res, 409, { error: 'This payout is already paid; its address can no longer be changed',
              code: 'queue_already_paid' });
          }
          fresh.claimantPayoutAddress = addr.address;
          await saveMission(store, fresh, deps);
          if (existing.value) {
            const upd = await queue.setPayoutAddress(qd, idempotencyKey, String(me.uid), addr.address);
            if (!upd.stored && upd.code !== 'queue_record_missing') {
              return json(res, 409, { error: 'Payout address could not be updated on the queued payout; retry.',
                code: upd.code });
            }
          }
          return json(res, 200, { ok: true, stored: true,
            payoutAddressMasked: L.maskPayoutAddress(addr.address),
            mission: publicMission(fresh) });
        } finally { await queue.releasePayoutLock(held); }
      }

      if (action === 'approve') {
        if (String(mission.ownerUid) !== String(me.uid)) {
          return json(res, 403, { error: 'Only the poster can approve proof and release Pi' });
        }
        if (mission.status === 'paid') {
          return json(res, 200, { ok: true, stored: true, payoutSent: true, alreadyPaid: true,
            paidManual: mission.payoutStatus === 'manual_sent',
            queueStatus: mission.payoutStatus || null, mission: publicMission(mission) });
        }
        if (!['submitted', 'approved_pending_payout'].includes(mission.status)) {
          return json(res, 409, { error: `Mission is ${mission.status}; approval needs submitted proof` });
        }
        if (!mission.claimantUid) {
          return json(res, 409, { error: 'No claimant captured for this mission yet; payout cannot be sent' });
        }
        const amount = Number(mission.reward);
        const idempotencyKey = ('payout-' + mission.id).replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
        const qd = queueDeps(deps, store);
        const held = await queue.acquirePayoutLock(qd);
        if (!held.acquired) {
          return json(res, 202, { ok: true, stored: true, payoutSent: false,
            payoutStatus: 'approved_pending_payout', code: held.code,
            note: held.code === 'payout_in_progress'
              ? 'Proof approved. Another payout is in progress; approving again in a moment retries the same queued payout and can never double-pay.'
              : 'Proof approved. Payout lock unavailable; approving again retries the same queued payout and can never double-pay.',
            mission: publicMission(mission) });
        }
        try {
        const enq = await queue.enqueue(qd, {
          idempotencyKey, type: 'payout', amount, itemId: mission.id,
          paymentId: mission.funding ? mission.funding.paymentId : null,
          uid: String(mission.claimantUid), kind: 'mission_reward',
          network: store.network,
          payoutAddress: mission.claimantPayoutAddress || null,
        });
        if (enq.conflict) return json(res, 409, { error: 'Payout idempotency key conflict; refusing to pay twice' });
        if (enq.record && queue.isTerminalStatus(enq.record.status)) {
          // Already paid automatically OR manually: never execute again.
          // Poster sees paid/manual status only — no txid, no address.
          mission.status = 'paid'; mission.payoutStatus = enq.record.status;
          await saveMission(store, mission, deps);
          return json(res, 200, { ok: true, stored: true, payoutSent: true, alreadyPaid: true,
            paidManual: enq.record.status === 'manual_sent',
            queueStatus: enq.record.status, mission: publicMission(mission) });
        }
        await queue.recordAttempt(qd, idempotencyKey);
        const alert = (event, extra) => require('./_admin').emitAdminAlert(event, Object.assign({
          app: cfg.app || 'HumanMissions', amount, kind: 'mission_reward', network: store.network,
        }, extra || {}), deps.alertDeps || { env }).catch(() => {});
        try {
          const execute = deps.executePayout || require('./_a2u').executePayoutSerialized;
          const payoutDeps = deps.payoutDeps || { pi, stellar: require('@stellar/stellar-sdk'), env };
          const result = await execute({
            config: { itemField: 'missionId', kind: 'mission_reward', memoLabel: 'HumanMissions reward' },
            deps: payoutDeps,
            input: { itemId: mission.id, amount, uid: String(mission.claimantUid), idempotencyKey, kind: 'mission_reward' },
          });
          await queue.markSent(qd, idempotencyKey, {
            payoutPaymentId: result.paymentId, txid: result.txid,
            network: result.network || store.network, code: 'payout_sent',
          });
          mission.status = 'paid'; mission.payoutStatus = 'sent';
          await saveMission(store, mission, deps);
          await alert('payout_sent', { paymentId: result.paymentId, code: 'payout_sent', network: result.network || store.network });
          return json(res, 200, { ok: true, stored: true, payoutSent: true,
            payoutPaymentId: result.paymentId, txid: result.txid, mission: publicMission(mission) });
        } catch (e) {
          const code = e.code || 'payout_blocked';
          await queue.markBlocked(qd, idempotencyKey, {
            code, payoutPaymentId: (e.extra && e.extra.paymentId) || null,
            network: (e.extra && e.extra.network) || store.network,
          });
          mission.status = 'approved_pending_payout'; mission.payoutStatus = 'blocked';
          await saveMission(store, mission, deps);
          await alert('payout_pending', { paymentId: (e.extra && e.extra.paymentId) || null, code });
          return json(res, 202, { ok: true, stored: true, payoutSent: false,
            payoutStatus: 'approved_pending_payout', code,
            note: `Proof approved. Payout is queued but not sent yet: ${e.message} Approving again retries the same queued payout and can never double-pay.`,
            mission: publicMission(mission) });
        }
        } finally { await queue.releasePayoutLock(held); }
      }

      if (action === 'delete') {
        if (String(mission.ownerUid) !== String(me.uid)) {
          return json(res, 403, { error: 'Only the poster can delete this mission' });
        }
        const lock = await store.acquireLock(`mission-${id}`, 15000);
        if (!lock.ok) return json(res, 503, { error: 'Mission store unavailable; retry shortly', code: lock.code });
        if (!lock.acquired) return json(res, 409, { error: 'Mission is being updated; retry shortly', code: 'mission_busy' });
        try {
          const fresh = (await store.getJSON(MISSION_KIND, id)).value;
          if (!fresh || fresh.status === 'deleted') return json(res, 404, { error: 'Mission not found on server' });
          if (String(fresh.ownerUid) !== String(me.uid)) {
            return json(res, 403, { error: 'Only the poster can delete this mission' });
          }
          if (!['open', 'cancelled'].includes(fresh.status)) {
            return json(res, 409, { error: `Mission is ${fresh.status}; only an unclaimed mission can be deleted` });
          }
          fresh.status = 'deleted'; fresh.deletedAt = nowIso(deps); fresh.updatedAt = nowIso(deps);
          // Tombstone kept 30d (id-reuse guard), removed from both
          // indexes immediately so lists stop paying for it forever.
          await store.pipelineRaw([
            ['SET', store.key(MISSION_KIND, id), JSON.stringify(fresh)],
            ['SREM', store.indexKey(MISSION_INDEX), id],
            ['ZREM', store.indexKey(MISSION_SORTED_INDEX), id],
            ['EXPIRE', store.key(MISSION_KIND, id), String(DELETED_TTL_SEC)],
            ['DEL', store.key('cache', BOARD_CACHE_ID)],
          ]);
          return json(res, 200, { ok: true, stored: true, deleted: true, missionId: fresh.id });
        } finally { await store.releaseLock(`mission-${id}`, lock.token).catch(() => {}); }
      }

      return json(res, 400, { error: 'Unknown action (create, claim, proof, payout-address, approve, delete)' });
    } catch (e) { const se = safeError(e); return json(res, se.status, { error: se.error }); }
  };
}

// GET /api/refunds — the signed-in Pioneer's own refund queue records for
// cross-device merge (sanitized, no uid). POST is the existing verified
// refund-request flow (see api/_refund.js).
function makeRefundsHandler(config, depsOverride) {
  return async (req, res) => {
    const deps = depsOverride || {};
    const { pi, json } = deps.piJson || require('./_pi');
    if (req.method === 'POST') {
      const { makeRefundHandler } = require('./_refund');
      return makeRefundHandler(config, depsOverride)(req, res);
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'GET or POST only' });
    if (!rateLimit(req, res, json, 'refunds-get', 60, deps)) return;
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token || token.length > 4096) return json(res, 401, { error: 'Missing Pi access token' });
    try {
      const me = await pi('/me', { method: 'GET', token });
      const store = storeOf(deps);
      const out = await queue.queueForUser(queueDeps(deps, store), me.uid, 'refund');
      return json(res, 200, { ok: true, stored: out.stored, code: out.code, refunds: out.records });
    } catch (e) { const se = safeError(e); return json(res, se.status, { error: se.error }); }
  };
}

module.exports = { makeMissionsHandler, makeRefundsHandler, publicMission, MISSION_INDEX, MISSION_KIND, MISSION_SORTED_INDEX, BOARD_CAP, BOARD_CACHE_ID };
