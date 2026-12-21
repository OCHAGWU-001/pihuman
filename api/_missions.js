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

const MISSION_KIND = 'mission';
const MISSION_INDEX = 'missions';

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
async function saveMission(store, mission, deps) {
  mission.updatedAt = nowIso(deps);
  const put = await store.setJSON(MISSION_KIND, mission.id, mission);
  if (put.stored) await store.addToIndex(MISSION_INDEX, mission.id);
  return put;
}

function makeMissionsHandler(config, depsOverride) {
  const cfg = config || {};
  return async (req, res) => {
    const deps = depsOverride || {};
    const { pi, json } = deps.piJson || require('./_pi');
    const store = storeOf(deps);
    const env = deps.env || process.env;

    if (req.method === 'GET') {
      if (!store.configured) {
        return json(res, 200, { ok: true, stored: false, code: 'store_not_configured', missions: [] });
      }
      const list = await store.listJSON(MISSION_KIND, MISSION_INDEX, 200);
      if (!list.ok) return json(res, 200, { ok: true, stored: false, code: list.code, missions: [] });
      const missions = list.values
        .filter(m => m.status !== 'deleted')
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map(publicMission);
      return json(res, 200, { ok: true, stored: true, missions });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST only' });

    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return json(res, 401, { error: 'Missing Pi access token' });
    const body = req.body || {};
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
          category: String(input.category || ''), country: String(input.country || '').trim().slice(0, 80),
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
        await store.addToIndex(MISSION_INDEX, id);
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
        if (String(mission.ownerUid) === String(me.uid)) {
          return json(res, 400, { error: 'You cannot claim your own mission' });
        }
        if (mission.status === 'claimed' && String(mission.claimantUid) === String(me.uid)) {
          return json(res, 200, { ok: true, stored: true, alreadyClaimed: true, mission: publicMission(mission) });
        }
        if (mission.status !== 'open') return json(res, 409, { error: `Mission is ${mission.status}, not open` });
        mission.status = 'claimed';
        mission.claimantUid = String(me.uid); // captured server-side from /me
        mission.claimantUsername = me.username || null;
        mission.claimedAt = nowIso(deps);
        await saveMission(store, mission, deps);
        return json(res, 200, { ok: true, stored: true, mission: publicMission(mission) });
      }

      if (action === 'proof') {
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
        mission.submittedAt = nowIso(deps);
        await saveMission(store, mission, deps);
        return json(res, 200, { ok: true, stored: true, mission: publicMission(mission) });
      }

      if (action === 'approve') {
        if (String(mission.ownerUid) !== String(me.uid)) {
          return json(res, 403, { error: 'Only the poster can approve proof and release Pi' });
        }
        if (mission.status === 'paid') {
          return json(res, 200, { ok: true, stored: true, payoutSent: true, alreadyPaid: true, mission: publicMission(mission) });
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
        const enq = await queue.enqueue(qd, {
          idempotencyKey, type: 'payout', amount, itemId: mission.id,
          paymentId: mission.funding ? mission.funding.paymentId : null,
          uid: String(mission.claimantUid), kind: 'mission_reward',
          network: store.network,
        });
        if (enq.conflict) return json(res, 409, { error: 'Payout idempotency key conflict; refusing to pay twice' });
        if (enq.record && enq.record.status === 'sent') {
          mission.status = 'paid'; mission.payoutStatus = 'sent';
          await saveMission(store, mission, deps);
          return json(res, 200, { ok: true, stored: true, payoutSent: true, alreadyPaid: true, mission: publicMission(mission) });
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
      }

      if (action === 'delete') {
        if (String(mission.ownerUid) !== String(me.uid)) {
          return json(res, 403, { error: 'Only the poster can delete this mission' });
        }
        if (!['open', 'cancelled'].includes(mission.status)) {
          return json(res, 409, { error: `Mission is ${mission.status}; only an unclaimed mission can be deleted` });
        }
        mission.status = 'deleted'; mission.deletedAt = nowIso(deps);
        await saveMission(store, mission, deps);
        return json(res, 200, { ok: true, stored: true, deleted: true, missionId: mission.id });
      }

      return json(res, 400, { error: 'Unknown action (create, claim, proof, approve, delete)' });
    } catch (e) { return json(res, e.status || 500, { error: e.message }); }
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
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return json(res, 401, { error: 'Missing Pi access token' });
    try {
      const me = await pi('/me', { method: 'GET', token });
      const store = storeOf(deps);
      const out = await queue.queueForUser(queueDeps(deps, store), me.uid, 'refund');
      return json(res, 200, { ok: true, stored: out.stored, code: out.code, refunds: out.records });
    } catch (e) { return json(res, e.status || 500, { error: e.message }); }
  };
}

module.exports = { makeMissionsHandler, makeRefundsHandler, publicMission, MISSION_INDEX, MISSION_KIND };
