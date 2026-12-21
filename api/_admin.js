'use strict';
// Admin alerts + status (Isaac, 21 Dec 2026): Isaac must be able to see
// refund requests and payout outcomes without a database. Every refund /
// payout outcome emits one structured, searchable server log line
// (PI_ADMIN_ALERT {...json}) that shows in Vercel Logs, and optionally
// POSTs the same JSON to ADMIN_ALERT_WEBHOOK_URL (e.g. a chat/automation
// webhook Isaac controls). Alerts carry only app, event, amount,
// paymentId, code, network and timestamp — never uid, wallet addresses,
// seeds, API keys or access tokens. A webhook failure/timeout never
// blocks or changes the refund/payout result.
const crypto = require('crypto');

const NETWORKS = {
  mainnet: { horizon: 'https://api.mainnet.minepi.com' },
  testnet: { horizon: 'https://api.testnet.minepi.com' },
};
const WEBHOOK_TIMEOUT_MS = 3000;
const STATUS_HORIZON_TIMEOUT_MS = 5000;

function networkOf(env) {
  const raw = String((env && env.PI_NETWORK) ||
    (env && env.VERCEL_ENV === 'preview' ? 'testnet' : 'mainnet')).toLowerCase();
  return NETWORKS[raw] ? raw : null;
}
function adminOk(req, env) {
  const expected = String((env && env.ADMIN_SECRET) || '');
  const headers = (req && req.headers) || {};
  let given = String(headers['x-admin-secret'] || '');
  if (!given && /^Bearer\s+/i.test(String(headers.authorization || ''))) {
    given = String(headers.authorization).replace(/^Bearer\s+/i, '');
  }
  if (!expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
function cleanString(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).slice(0, max || 128);
  return s || null;
}
// Allowlist sanitizer: anything not named here (uid, addresses, seeds,
// tokens, item contents) can never reach logs or the webhook.
function sanitizeAlert(event, fields, now) {
  const f = fields || {};
  const amount = Number(f.amount);
  return {
    type: 'pi_admin_alert',
    event: cleanString(event, 64),
    app: cleanString(f.app, 64),
    amount: Number.isFinite(amount) ? amount : null,
    paymentId: cleanString(f.paymentId, 128),
    refundPaymentId: cleanString(f.refundPaymentId, 128),
    // On-chain txid only (public chain data, e.g. manual_payout_sent);
    // never an address, uid or secret — those stay unlisted above.
    txid: cleanString(f.txid, 128),
    code: cleanString(f.code, 96),
    network: cleanString(f.network, 32),
    kind: cleanString(f.kind, 64),
    timestamp: new Date(now ? now() : Date.now()).toISOString(),
  };
}
async function emitAdminAlert(event, fields, deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const logger = d.logger || console;
  const payload = sanitizeAlert(event, fields, d.now);
  try { logger.log(`PI_ADMIN_ALERT ${JSON.stringify(payload)}`); } catch (e) { /* logging must never break payments */ }
  const url = String(env.ADMIN_ALERT_WEBHOOK_URL || '').trim();
  const result = { logged: true, webhookConfigured: Boolean(url), webhookDelivered: false, payload };
  if (!url) return result;
  let parsed;
  try { parsed = new URL(url); } catch (e) { return result; }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) return result;
  const fetchImpl = d.fetch || global.fetch;
  if (typeof fetchImpl !== 'function') return result;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), d.webhookTimeoutMs || WEBHOOK_TIMEOUT_MS) : null;
  try {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl ? ctrl.signal : undefined,
    });
    result.webhookDelivered = Boolean(r && r.ok);
  } catch (e) {
    result.webhookDelivered = false; // failure never blocks the refund/payout
  } finally {
    if (timer) clearTimeout(timer);
  }
  return result;
}
function maskAddress(address) {
  const s = String(address || '');
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : null;
}
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Horizon timed out'), { code: 'horizon_timeout' })), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}
function paymentSummary(p) {
  const st = (p && p.status) || {};
  const amount = Number(p && p.amount);
  return {
    paymentId: cleanString(p && p.identifier, 128),
    amount: Number.isFinite(amount) ? amount : null,
    direction: cleanString(p && p.direction, 32),
    network: cleanString(p && p.network, 32),
    kind: cleanString(p && p.metadata && p.metadata.kind, 64),
    status: {
      developerApproved: Boolean(st.developer_approved),
      transactionVerified: Boolean(st.transaction_verified),
      developerCompleted: Boolean(st.developer_completed),
      cancelled: Boolean(st.cancelled || st.user_cancelled),
      hasTransaction: Boolean(p && p.transaction && p.transaction.txid),
    },
  };
}
// GET/POST /api/admin/status — ADMIN_SECRET only (x-admin-secret header or
// Bearer). Live snapshot: network, outgoing wallet configured + masked
// address + balance when Horizon answers in time, incomplete server (A2U)
// payments aggregate, which alert/config pieces are set, and — when the
// optional Upstash store is configured — refund/payout queue COUNTS only
// (total/pending/blocked/sent, refunds/payouts). Never returns seeds, API
// keys, uids, queue records or full wallet addresses.
function makeAdminStatusHandler(config, depsOverride) {
  const { rateLimit } = require('./_ratelimit');
  return async (req, res) => {
    const { pi, json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    if (!['GET', 'POST'].includes(req.method)) return json(res, 405, { error: 'GET or POST only' });
    if (!rateLimit(req, res, json, 'admin-status', 60, depsOverride)) return;
    const env = (depsOverride && depsOverride.env) || process.env;
    if (!adminOk(req, env)) return json(res, 403, { error: 'Admin status requires the admin secret.' });
    const network = networkOf(env);
    const out = {
      ok: true,
      app: cleanString(config && config.app, 64),
      network,
      timestamp: new Date((depsOverride && depsOverride.now ? depsOverride.now() : Date.now())).toISOString(),
      config: {
        adminSecretConfigured: Boolean(env.ADMIN_SECRET),
        piApiKeyConfigured: Boolean(env.PI_API_KEY),
        alertWebhookConfigured: Boolean(String(env.ADMIN_ALERT_WEBHOOK_URL || '').trim()),
        storeConfigured: require('./_store').storeConfigured(env),
      },
      store: { configured: require('./_store').storeConfigured(env) },
      queue: { counts: null, code: null, truncated: false },
      outgoing: {
        configured: Boolean(String(env.PI_WALLET_SEED || '').trim()),
        seedValid: false,
        addressMasked: null,
        horizonReachable: false,
        balancePi: null,
        code: null,
      },
      incompleteServerPayments: { count: null, totalAmountPi: null, payments: [], code: null },
    };
    if (!network) out.outgoing.code = 'network_misconfigured';
    const seed = String(env.PI_WALLET_SEED || '').trim();
    if (seed && network) {
      try {
        const stellar = (depsOverride && depsOverride.stellar) || require('@stellar/stellar-sdk');
        const keypair = stellar.Keypair.fromSecret(seed);
        out.outgoing.seedValid = true;
        out.outgoing.addressMasked = maskAddress(keypair.publicKey());
        const server = new stellar.Horizon.Server(NETWORKS[network].horizon);
        const account = await withTimeout(
          server.loadAccount(keypair.publicKey()),
          (depsOverride && depsOverride.horizonTimeoutMs) || STATUS_HORIZON_TIMEOUT_MS);
        const native = (account.balances || []).find(b => b.asset_type === 'native');
        out.outgoing.horizonReachable = true;
        out.outgoing.balancePi = native ? Number(native.balance) : 0;
      } catch (e) {
        out.outgoing.code = (e && e.code) ||
          (out.outgoing.seedValid ? 'outgoing_wallet_not_funded_or_unreachable' : 'outgoing_wallet_seed_invalid');
      }
    } else if (!seed) {
      out.outgoing.code = 'outgoing_wallet_not_configured';
    }
    try {
      const q = await require('./_queue').queueCounts({
        store: depsOverride && depsOverride.store, env,
        fetch: depsOverride && depsOverride.fetch });
      out.store.configured = q.configured;
      out.config.storeConfigured = q.configured;
      out.queue.counts = q.counts;
      out.queue.code = q.code;
      out.queue.truncated = Boolean(q.truncated);
    } catch (e) {
      out.queue.code = 'store_unavailable';
    }
    try {
      const data = await pi('/payments/incomplete_server_payments', { method: 'GET' });
      const list = Array.isArray(data && data.incomplete_server_payments)
        ? data.incomplete_server_payments : [];
      out.incompleteServerPayments.count = list.length;
      out.incompleteServerPayments.totalAmountPi =
        Math.round(list.reduce((sum, p) => sum + (Number(p && p.amount) || 0), 0) * 1e7) / 1e7;
      out.incompleteServerPayments.payments = list.slice(0, 50).map(paymentSummary);
    } catch (e) {
      out.incompleteServerPayments.code = (e && e.code) || 'incomplete_payments_unavailable';
    }
    return json(res, 200, out);
  };
}
// GET/POST /api/admin/manual-payouts — ADMIN_SECRET only (timing-safe
// adminOk, rate-limited, body-capped). Manual-pay fallback while Pi
// outgoing-wallet approval is blocked: Isaac pays the recipient manually
// from the receiving (WRP) wallet, then marks the queue record paid.
//   GET  -> pending/blocked queue records WITH each recipient's voluntary
//           public payoutAddress (the one place the full address is
//           returned; still never uid/seed/secret) + amount/kind/item/key.
//   POST {idempotencyKey, txid (64 hex), amount, payoutAddress?} ->
//           atomically pending/blocked -> manual_sent under the same
//           distributed payout lock automatic payouts hold, so an
//           automatic retry can never race/double-pay a manual payment.
//           Amount must match the queue amount exactly; if payoutAddress
//           (the address actually paid to) is supplied it must match the
//           stored voluntary address. Same txid+amount re-mark is
//           idempotent; conflicting txid/amount is refused. Requires the
//           durable store — without it nothing is marked or faked.
function makeManualPayoutsHandler(config, depsOverride) {
  const { rateLimit, bodyTooLarge, isPlainBody } = require('./_ratelimit');
  return async (req, res) => {
    const { json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    const env = (depsOverride && depsOverride.env) || process.env;
    const queue = require('./_queue');
    const qd = { store: depsOverride && depsOverride.store, env,
      fetch: depsOverride && depsOverride.fetch, now: depsOverride && depsOverride.now };
    if (req.method === 'GET') {
      if (!rateLimit(req, res, json, 'admin-manual-payouts-get', 60, depsOverride)) return;
      if (!adminOk(req, env)) return json(res, 403, { error: 'Manual payout queue requires the admin secret.' });
      const out = await queue.manualPayQueue(qd, 100);
      if (!out.configured) {
        return json(res, 503, { ok: false, configured: false, code: out.code, records: [],
          error: 'Durable store not configured; manual payout queue unavailable.' });
      }
      return json(res, 200, { ok: true, configured: true, code: out.code,
        truncated: Boolean(out.truncated), records: out.records });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST only' });
    if (!rateLimit(req, res, json, 'admin-manual-payouts-post', 30, depsOverride)) return;
    if (bodyTooLarge(req)) return json(res, 413, { error: 'Request body too large' });
    if (!adminOk(req, env)) return json(res, 403, { error: 'Manual payout marking requires the admin secret.' });
    if (!isPlainBody(req.body || {})) return json(res, 400, { error: 'JSON object body required' });
    const body = req.body || {};
    const idempotencyKey = String(body.idempotencyKey || '');
    if (!/^[A-Za-z0-9:_-]{1,64}$/.test(idempotencyKey)) {
      return json(res, 400, { error: 'valid idempotencyKey required', code: 'invalid_idempotency_key' });
    }
    if (!queue.validTxid(body.txid)) {
      return json(res, 400, { error: 'txid must be 64 hex characters', code: 'invalid_txid' });
    }
    if (queue.amountStroops(body.amount) === null) {
      return json(res, 400, { error: 'amount must be a positive Pi amount (max 7 decimal places)', code: 'invalid_amount' });
    }
    if (body.payoutAddress !== undefined && body.payoutAddress !== null && body.payoutAddress !== '' &&
        !queue.validPayoutAddress(body.payoutAddress)) {
      return json(res, 400, { error: 'payoutAddress must be a valid public Pi address (G...)', code: 'invalid_payout_address' });
    }
    const store = queue.storeOf(qd);
    if (!store.configured) {
      return json(res, 503, { ok: false, code: 'store_not_configured',
        error: 'Durable store not configured; refusing to mark manual payment without a durable record.' });
    }
    const held = await queue.acquirePayoutLock(qd);
    if (!held.acquired) {
      return json(res, held.code === 'payout_in_progress' ? 409 : 503,
        { ok: false, code: held.code, marked: false,
          error: 'Another payout is in progress or the payout lock is unavailable. Retry the same manual mark; it is idempotent.' });
    }
    try {
      const out = await queue.markManualSent(qd, idempotencyKey,
        { txid: body.txid, amount: body.amount, payoutAddress: body.payoutAddress });
      if (!out.record && out.code === 'queue_record_missing') {
        return json(res, 404, { ok: false, code: out.code, marked: false,
          error: 'No queue record for that idempotencyKey.' });
      }
      if (!out.stored) {
        return json(res, 409, { ok: false, code: out.code, marked: false,
          queueStatus: out.record ? out.record.status : null,
          error: out.code === 'manual_amount_mismatch'
            ? 'Amount does not match the queued amount exactly; nothing marked.'
            : out.code === 'manual_address_mismatch'
              ? 'payoutAddress does not match the recipient address on file; nothing marked.'
              : 'Queue record already paid with a different txid/amount; nothing changed.' });
      }
      const record = out.record;
      // Sync the mission board state (best-effort under the same lock;
      // owner-approve retry also self-heals from the queue record).
      let missionSynced = false;
      if (record.type === 'payout' && record.itemId) {
        try {
          const got = await store.getJSON('mission', record.itemId);
          const mission = got.value;
          if (mission && mission.status !== 'deleted' && String(mission.claimantUid || '') === String(record.uid || '')) {
            if (mission.status !== 'paid' || mission.payoutStatus !== 'manual_sent') {
              mission.status = 'paid';
              mission.payoutStatus = 'manual_sent';
              mission.updatedAt = new Date(depsOverride && depsOverride.now
                ? depsOverride.now() : Date.now()).toISOString();
              await store.pipelineRaw([
                ['SET', store.key('mission', mission.id), JSON.stringify(mission)],
                ['DEL', store.key('cache', 'missions-board-v1')],
              ]);
            }
            missionSynced = true;
          }
        } catch (e) { /* queue record is terminal truth; mission syncs on retry */ }
      }
      if (out.changed) {
        await emitAdminAlert('manual_payout_sent', {
          app: (config && config.app) || 'HumanMissions',
          amount: record.amount, paymentId: record.paymentId,
          refundPaymentId: record.payoutPaymentId, txid: record.txid,
          code: 'manual_payout_sent', network: record.network, kind: record.kind,
        }, (depsOverride && depsOverride.alertDeps) || { env }).catch(() => {});
      }
      return json(res, 200, { ok: true, marked: true, changed: out.changed,
        alreadyMarked: !out.changed, paidManual: true,
        queueStatus: 'manual_sent', idempotencyKey,
        type: record.type, kind: record.kind || null, itemId: record.itemId,
        amount: record.amount, txid: record.txid,
        manualSentAt: record.manualSentAt || record.sentAt || null,
        network: record.network || null, missionSynced });
    } finally { await queue.releasePayoutLock(held); }
  };
}
module.exports = {
  emitAdminAlert, sanitizeAlert, makeAdminStatusHandler, makeManualPayoutsHandler,
  adminOk, networkOf, maskAddress, paymentSummary,
  WEBHOOK_TIMEOUT_MS, STATUS_HORIZON_TIMEOUT_MS,
};
