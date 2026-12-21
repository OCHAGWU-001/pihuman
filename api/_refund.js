'use strict';
// Automatic refund-on-delete (Isaac, 21 Dec 2026): deleting a funded,
// unclaimed item approves its own refund. After verifying the signed-in
// user really made the original completed User-to-App payment for this
// item, the server immediately pays it back as an App-to-User payout from
// the outgoing app wallet — no manual operator approval, no Pi dashboard
// step. Idempotency key is derived from the original paymentId, so the
// delete-time attempt and any "Approve automatic refund" retry can never
// double-pay. If the outgoing wallet is not yet approved/funded/configured,
// nothing is created and the refund stays pending with the exact blocker;
// the approval button retries the same automatic payout once it is ready.
// When the optional Upstash store is configured the refund is also written
// to the durable queue (api/_queue.js) before the attempt and marked
// sent/blocked after it; uid stays server-only in that record. Without a
// store, stored:false and the logs-only flow is unchanged.
function makeRefundHandler(config, depsOverride) {
  const { emitAdminAlert } = require('./_admin');
  const { rateLimit, bodyTooLarge, isPlainBody, safeError } = require('./_ratelimit');
  return async (req, res) => {
    const { pi, json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (!rateLimit(req, res, json, 'refund-post', 20, depsOverride)) return;
    if (bodyTooLarge(req)) return json(res, 413, { error: 'Request body too large' });
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token || token.length > 4096) return json(res, 401, { error: 'Missing Pi access token' });
    if (!isPlainBody(req.body || {})) return json(res, 400, { error: 'JSON object body required' });
    const { amount } = req.body || {};
    // Voluntary PUBLIC payout address for manual-pay fallback: optional,
    // strict G... checksum validation, tied server-side to the /me uid
    // below and stored private on the queue record. A seed is rejected.
    const L = require('../logic');
    let payoutAddress = null;
    const rawAddress = (req.body || {}).payoutAddress;
    if (rawAddress !== undefined && rawAddress !== null && rawAddress !== '') {
      const v = L.validatePublicPiAddress(rawAddress);
      if (!v.ok) return json(res, 400, { error: 'payoutAddress must be a valid public Pi address (starts with G). Never enter a seed phrase or secret seed.', code: 'invalid_payout_address' });
      payoutAddress = v.address;
    }
    const paymentId = String((req.body || {}).paymentId || '').trim();
    const itemId = String((req.body || {}).itemId || '').slice(0, 128);
    // paymentId goes into the Pi API path: strict shape + encoding, so a
    // crafted id can never traverse to another Pi endpoint with our key.
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(paymentId)) return json(res, 400, { error: 'valid paymentId required' });
    try {
      const me = await pi('/me', { method: 'GET', token });
      const payment = await pi(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
      if (payment.direction !== 'user_to_app') return json(res, 400, { error: 'Not a user-to-app payment' });
      if (payment.user_uid !== me.uid) return json(res, 403, { error: 'Payment belongs to a different user' });
      if (!payment.metadata || payment.metadata.kind !== config.fundingKind)
        return json(res, 400, { error: `Payment is not a ${config.fundingKind} payment for this app` });
      if (itemId && payment.metadata[config.metadataField] && String(payment.metadata[config.metadataField]) !== String(itemId))
        return json(res, 400, { error: 'Payment does not match this item' });
      if (payment.status && (payment.status.cancelled || payment.status.user_cancelled))
        return json(res, 400, { error: 'Original payment was cancelled' });
      if (!(payment.status && payment.status.developer_completed && payment.status.transaction_verified && payment.transaction && payment.transaction.txid))
        return json(res, 400, { error: 'Original payment is not completed/verified yet' });
      if (amount !== undefined && Math.abs(Number(amount) - Number(payment.amount)) > 0.0001)
        return json(res, 400, { error: 'Refund amount must equal the original funded amount' });
      const refundAmount = Number(payment.amount);
      const alertDeps = (depsOverride && depsOverride.alertDeps) || {
        env: (depsOverride && depsOverride.env) ||
          (depsOverride && depsOverride.payoutDeps && depsOverride.payoutDeps.env) || process.env,
      };
      const alert = (event, extra) => emitAdminAlert(event, Object.assign({
        app: config.app, amount: refundAmount, paymentId,
        network: payment.network || null, kind: config.payoutKind,
      }, extra || {}), alertDeps).catch(() => {});
      const queue = require('./_queue');
      const qd = { store: depsOverride && depsOverride.store,
        env: (depsOverride && depsOverride.env) ||
          (depsOverride && depsOverride.payoutDeps && depsOverride.payoutDeps.env) || process.env,
        fetch: depsOverride && depsOverride.fetch, now: depsOverride && depsOverride.now };
      // Refund-vs-claim guard: if this item exists server-side and is
      // claimed/submitted/paid, refunding the poster as well would pay
      // the funding out twice (poster refund + claimant reward).
      const store = queue.storeOf(qd);
      if (store.configured && itemId) {
        const item = await store.getJSON('mission', itemId);
        if (item.value && ['claimed', 'submitted', 'approved_pending_payout', 'paid'].includes(item.value.status)) {
          return json(res, 409, { error: 'This mission is claimed or paid; its funding cannot be refunded', code: 'refund_not_allowed_mission_active' });
        }
      }
      const held = await queue.acquirePayoutLock(qd);
      if (!held.acquired) {
        return json(res, 202, { ok: true, verifiedPayment: true, stored: false,
          refundSent: false, refundStatus: 'requested_pending_operator_payout',
          paymentId, amount: refundAmount, network: payment.network || null,
          code: held.code,
          note: 'Automatic refund approved but another payout is in progress. Tap "Approve automatic refund" again in a moment; retrying can never double-pay.' });
      }
      try {
      await alert('refund_requested', { code: 'verified_original_payment' });
      const idempotencyKey = ('refund-' + String(paymentId)).replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
      const enq = await queue.enqueue(qd, { idempotencyKey, type: 'refund',
        amount: refundAmount, itemId: String(itemId || paymentId), paymentId,
        uid: String(me.uid), kind: `${config.payoutKind}_refund`,
        payoutAddress,
        network: payment.network || null }).catch(() => ({ stored: false, code: 'store_unavailable' }));
      const stored = Boolean(enq.stored);
      if (enq.conflict) return json(res, 409, { error: 'Refund idempotency key conflict; refusing to pay twice' });
      if (enq.record && queue.isTerminalStatus(enq.record.status)) {
        // Already refunded automatically OR manually: never execute
        // again. Recipient sees own status/txid + masked address only.
        const manual = enq.record.status === 'manual_sent';
        return json(res, 200, { ok: true, verifiedPayment: true, stored, refundSent: true,
          refundStatus: manual ? 'refund_sent_manual' : 'refund_sent_automatic', paymentId,
          refundPaymentId: enq.record.payoutPaymentId, txid: enq.record.txid,
          amount: refundAmount, network: enq.record.network || payment.network || null,
          queueStatus: enq.record.status, paidManual: manual,
          payoutAddressMasked: L.maskPayoutAddress(enq.record.payoutAddress),
          attempts: enq.record.attempts,
          note: manual ? 'Refund already paid manually; not paid again.'
            : 'Refund already sent automatically; not paid again.' });
      }
      await queue.recordAttempt(qd, idempotencyKey).catch(() => {});
      try {
        const execute = (depsOverride && depsOverride.executePayout) ||
          require('./_a2u').executePayoutSerialized;
        const deps = (depsOverride && depsOverride.payoutDeps) || {
          pi, stellar: require('@stellar/stellar-sdk'), env: process.env,
        };
        const result = await execute({
          config: { itemField: config.itemField, kind: config.payoutKind, memoLabel: config.memoLabel },
          deps,
          input: { itemId: String(itemId || paymentId), amount: refundAmount, uid: String(me.uid), idempotencyKey, kind: `${config.payoutKind}_refund` },
        });
        const marked = await queue.markSent(qd, idempotencyKey, {
          payoutPaymentId: result.paymentId, txid: result.txid,
          network: result.network || payment.network || null, code: 'refund_sent_automatic' }).catch(() => null);
        await alert('refund_sent', { refundPaymentId: result.paymentId,
          network: result.network || payment.network || null, code: 'refund_sent_automatic' });
        return json(res, 200, { ok: true, verifiedPayment: true, stored, refundSent: true,
          queueStatus: stored ? 'sent' : null, payoutAddressMasked: L.maskPayoutAddress(payoutAddress || (enq.record && enq.record.payoutAddress)), attempts: marked && marked.record ? marked.record.attempts : null,
          refundStatus: 'refund_sent_automatic', paymentId, refundPaymentId: result.paymentId,
          txid: result.txid, amount: refundAmount, network: result.network || payment.network || null,
          note: 'Refund approved and sent automatically as an App-to-User payout.' });
      } catch (e) {
        const marked = await queue.markBlocked(qd, idempotencyKey, {
          code: e.code || 'automatic_refund_blocked',
          payoutPaymentId: (e.extra && e.extra.paymentId) || null,
          network: (e.extra && e.extra.network) || payment.network || null }).catch(() => null);
        await alert('refund_pending', { code: e.code || 'automatic_refund_blocked' });
        return json(res, 202, { ok: true, verifiedPayment: true, stored, refundSent: false,
          queueStatus: stored ? 'blocked' : null, payoutAddressMasked: L.maskPayoutAddress(payoutAddress || (enq.record && enq.record.payoutAddress)), attempts: marked && marked.record ? marked.record.attempts : null,
          refundStatus: 'requested_pending_operator_payout', paymentId, amount: refundAmount,
          network: payment.network || null, code: e.code || 'automatic_refund_blocked',
          note: `Automatic refund approved but not sent yet: ${e.message} Tap "Approve automatic refund" to retry once the outgoing wallet is ready; retrying can never double-pay.` });
      }
      } finally { await queue.releasePayoutLock(held); }
    } catch (e) { const se = safeError(e); return json(res, se.status, { error: se.error }); }
  };
}
module.exports = { makeRefundHandler };
