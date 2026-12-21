# HumanMissions for Pi
### Verified humans, everywhere. Need a real human, anywhere on Earth?
Built by **Isaac Ochagwu Ijachi** for the Pi Next Hackathon (deadline 5 Jan 2027 23:59 PST).

**Repository:** https://github.com/OCHAGWU-001/pihuman

**Live app:** https://humanmissions.vercel.app (deployed 20 Dec 2026, Vercel Hobby; demo mode labelled outside Pi Browser)

> Naming: internal codename “PiHuman”. Public name is **HumanMissions for Pi** because Pi trademark guidance says app names may not be “Pi App_Name” and including Pi requires the “App_Name for Pi/on Pi” form + licence. Original logo/branding; not affiliated with Pi Core Team. See RESEARCH.md.

## What it does
Anyone, a business or an AI builder posts a small real-world mission anywhere — verify a shop is open, photograph shelf prices, translate to a local language, test an app, check local market prices. A verified Pioneer near that place claims it, submits proof-of-presence (photo/text/voice + time + place), the poster approves, and the Pioneer is paid in Pi.

**Differentiators:** verified-human missions · proof-of-presence · reputation both sides · local-language missions · anti-scam safeguards (never ask passphrase/OTP) · real-human checks AI cannot do · funding verified before work (not Pi-held escrow) · Pi in the core loop twice (fund + payout).

## Run locally (demo mode)
```bash
npm start          # http://localhost:8000
npm test           # 5 core-logic tests
```
Outside Pi Browser the app runs in clearly-labelled **demo mode**: seed missions are marked DEMO, funding/payout are simulated, no real Pi moves.

## Pi integration (real)
- Frontend loads `https://sdk.minepi.com/pi-sdk.js`, `Pi.init({version:'2.0', sandbox})` (sandbox on localhost/`?sandbox`, production `sandbox:false`).
- `Pi.authenticate(['username','payments'], onIncompletePayment)`; identity verified server-side via `GET /v2/me`.
- Poster funds mission: `Pi.createPayment` (U2A, reward + 5% fee) → `POST /api/payments/approve` → blockchain → `POST /api/payments/complete`.
- Pioneer payout: App-to-User `POST /v2/payments` from server only, guarded by `ADMIN_SECRET`, after poster approval/dispute decision; app wallet must be funded and blockchain tx submitted, then completed.
- Server API key only in `PI_API_KEY` env var (see `.env.example`), never client-side, never committed.

Docs: Payments https://developers.minepi.com/docs/accept-payment/Payments · Platform API https://developers.minepi.com/docs/api-reference/PlatformAPI · Build an App https://developers.minepi.com/docs/build-first-app/BuildAnApp · Mainnet listing https://developers.minepi.com/docs/build-first-app/MainnetListing · Production https://developers.minepi.com/docs/build-first-app/Production · Trademark https://minepi.com/blog/pi-trademark-usage/

## Architecture
Vanilla HTML/CSS/JS (low-end Android + slow-network friendly, no framework, system fonts) + Vercel serverless functions in `api/` + `logic.js` shared/tested core (filters, validation, anti-scam terms, fee, reputation, status transitions). State is localStorage by default, with an Upstash Redis store (configured, shared free DB) (below) for cross-device missions, claimant capture and the durable refund/payout queue; roadmap: object storage for proof media, moderation queue, notifications via Pi in-app notifications scope.

## Deploy (free, no card)
1. **Vercel Hobby** (recommended): import repo, set env `PI_API_KEY`, `ADMIN_SECRET`, deploy. Domain must NOT start with “pi”.
2. Alternatives: Cloudflare Pages + Functions, Netlify free tier (adapt `api/` handlers).
3. In Pi Developer Portal: register app, set production URL, place `validation-key.txt` at domain root, test a real U2A payment in Pi Browser, then apply Mainnet listing (developer KYC required).

## Safety
Pi authentication only, Pi-only transactions, banned mission categories enforced in validation, proof before pay, dispute window, privacy/terms pages included, minimal data collection.

See `RESEARCH.md` (community/judging research), `SUBMISSION.md` (hackathon draft + demo script), `docs/REGISTRATION.md` (exact fields needed from Isaac).

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console (Production/Mainnet). The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URI: `https://humanmissions.vercel.app/signin/callback.html`. Testnet Pi Sign-In is also enabled for the staging app: on the exact sandbox hostname `humanmissions-sandbox.vercel.app` only, the web sign-in uses the separate Testnet client ID with registered redirect URI `https://humanmissions-sandbox.vercel.app/signin/callback.html`; production and all other hostnames keep using the Mainnet client ID. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Refunds on delete + wallet architecture

Deleting your own unclaimed mission requests a refund of the funded amount (reward + 5% fee; Pi network fees already paid cannot be returned). Pi payments cannot be reversed automatically, so the refund is **not instant**: the app verifies your original completed funding payment server-side (`POST /api/payments/refund-request`) and shows the request as **pending operator payout** until the operator pays it back as a separate App-to-User payout. Demo missions need no refund; missions created before payment records were stored show as unverified until the operator checks the original payment.

Wallets: user funding (U2A) goes to the app's connected **incoming/receiving wallet**. Payouts and refunds (A2U) are signed by the server with the separate **outgoing app wallet** seed, because a personal wallet can only be signed by its owner in Pi Wallet — the server cannot spend from it. The outgoing wallet must be approved by Pi and funded (it does not automatically receive the incoming funds), so payouts/refunds stay pending until that approval + funding are in place (A2U signing/submit/complete code is implemented).

Automatic A2U payout (`POST /api/payments/payout`, admin-guarded): preflight checks the outgoing wallet seed/account/balance before creating anything, then create -> sign locally with `PI_WALLET_SEED` -> submit to Pi Horizon -> complete, with a required `idempotencyKey` so retries resume instead of double-paying. It refuses to sign if Pi's sender is not the configured outgoing wallet. Blockers until live: outgoing wallet Pi approval/connection, funding float in that wallet, and `PI_WALLET_SEED` set per environment (Production=Mainnet, Preview=Testnet). No payout is reported sent unless the chain tx + Pi completion succeed.

Payment smoothness: funding forms lock while a payment is in flight (no concurrent Pi payments), server approve/complete calls retry transient failures and are idempotent for the Pi SDK's ~10s callback retries, an approval hiccup never discards a payment the user then completes in the Pi overlay, and if Pi has already moved on-chain but completion confirmation lags, the item is saved with `completionPending` and completion finishes via the incomplete-payment callback on next sign-in.

## Admin alerts + status (refund/payout monitoring)

No database: every verified refund request and payout outcome emits one structured server log line in Vercel Logs — search `PI_ADMIN_ALERT` (events `refund_requested`, `refund_pending`, `refund_sent`, `payout_pending`, `payout_sent`). Each line is JSON with only `app`, `amount`, `paymentId`, `code`, `network`, `kind`, `timestamp` — never uid, wallet addresses, seeds, API keys or tokens. In Vercel: project `humanmissions` → Logs → search `PI_ADMIN_ALERT` (Production = Mainnet, Preview/sandbox deployment = Testnet); filter further with e.g. `refund_pending`.

Optional push alerts: set env `ADMIN_ALERT_WEBHOOK_URL` (Production and Preview separately in Vercel env settings, never committed) to an HTTPS webhook Isaac controls (chat/automation endpoint). The same JSON is POSTed with a 3s timeout; a webhook failure never blocks or changes a refund/payout. Unset = logs only.

Live status snapshot: `GET https://humanmissions.vercel.app/api/admin/status` (Mainnet) or `GET https://humanmissions-sandbox.vercel.app/api/admin/status` (Testnet), header `x-admin-secret: <ADMIN_SECRET value>` (value stays in Vercel env / Isaac's hands, never in chat or repo). Returns network, outgoing wallet configured/seed-valid/masked address/balance when Horizon answers, incomplete App-to-User payments count/total/ids/amounts/status, and whether the alert webhook is configured. No secrets, uids or full addresses are returned; without the secret it returns 403.

## Cross-device missions, refund/payout queue + Upstash store (configured, shared free DB)

If the store is unreachable the app falls back: missions/refunds
are device-local (`localStorage`) and refund/payout outcomes are visible
in Vercel Logs (`PI_ADMIN_ALERT`) + the admin status snapshot. The configured store provides shared records:

- **Store:** Upstash Redis via its REST API (`api/_store.js`), server env
  only: `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (the Vercel Marketplace aliases `KV_REST_API_URL` + `KV_REST_API_TOKEN` are also accepted). Configured 21 Dec 2026: one shared Free database (`pi-apps-shared`, $0/no card) connected to all three projects Production+Preview; app+network-namespaced keys separate apps and Mainnet/Testnet. Shared free limits: 500K commands/month, 250 MB, 10 GB/month. Never commit the token or expose
  it to the client. If Redis is unreachable/times out (3s), endpoints
  answer `stored:false` and the client falls back to local records; a
  store outage never blocks or fakes a payment.
- **Missions (`GET/POST /api/missions`):** the board merges server
  missions with local demo/local-only missions. Creating a server mission
  requires Pi sign-in and verifies the original funded User-to-App payment
  with Pi (payer, kind, missionId, on-chain verified, reward + 5% fee)
  before it appears on other devices. Claim captures the claimant's Pi uid
  server-side from `GET /v2/me` (never from the request body); proof must
  come from that claimant; poster approval triggers the automatic
  App-to-User payout of the reward to the captured uid. If the outgoing
  wallet is not ready the mission stays `approved_pending_payout` and
  approving again retries the same queued payout — it can never
  double-pay and is never marked paid before the chain tx + Pi completion
  succeed.
- **Refund/payout queue (`api/_queue.js`):** one durable record per
  idempotency key (`refund-<paymentId>`, `payout-<missionId>`) with
  status (`pending`/`blocked`/`sent`/`manual_sent`), attempts, amount, item, payment
  ids, network, blocker code and timestamps. The recipient uid is stored
  server-side only so retries pay the right Pioneer; it never appears in
  logs, alerts, client responses or admin status (admin sees queue
  **counts** only, plus `store.configured`).
- **Refunds cross-device (`GET /api/refunds`):** a signed-in Pioneer gets
  their own sanitized refund queue records, merged into the local refund
  list on any device; `POST /api/refunds` is the same verified automatic
  refund flow as `POST /api/payments/refund-request`.

## Manual payout fallback + voluntary public payout address

While Pi outgoing-wallet approval is blocked, automatic App-to-User
payouts/refunds stay queued (`pending`/`blocked`) and Isaac can pay the
recipient **manually from the receiving (WRP) wallet**, then mark the
queue record paid so automatic retries can never double-pay it.

- **Voluntary public address:** at claim/proof (completer) or on the
  refund-retry button (refund recipient), the Pioneer may optionally
  enter their **public** Pi address (`G...`, 56 chars, checksum-validated
  server-side). It is sent with their Pi token, tied server-side to the
  uid from `GET /v2/me`, and stored private on the mission/queue record.
  It never appears in public mission lists, logs, `PI_ADMIN_ALERT`
  payloads or admin-status summaries; the owner sees only their own
  masked address (`GABC...WXYZ`). **Never enter a seed phrase, secret
  seed (`S...`), passphrase or OTP** — seeds are rejected, not stored.
  The completer can update it later (`POST /api/missions`
  `action=payout-address`, claimant only) until the payout is paid.
- **Manual queue (admin only):** `GET /api/admin/manual-payouts` with
  header `x-admin-secret: <ADMIN_SECRET>` lists pending/blocked
  payouts/refunds with idempotency key, kind, item, exact amount and the
  recipient's full voluntary public address (the one place it is
  returned; still never uid/seed/secret). Without the secret: 403.
- **Mark paid manually:** after sending the manual payment from the
  receiving (WRP) wallet, `POST /api/admin/manual-payouts`
  `{idempotencyKey, txid, amount, payoutAddress}` (admin secret header;
  `txid` = 64-hex chain tx, `amount` must match the queued amount
  exactly, `payoutAddress` = address actually paid to, checked against
  the address on file). Under the same distributed payout lock automatic
  payouts hold, the record atomically becomes `manual_sent` with
  txid/time; re-marking with the same txid is idempotent, a conflicting
  txid/amount is refused, and automatic payout/refund retries then treat
  it as sent and never execute again. The mission shows paid manually;
  the recipient sees `refund_sent_manual`/`manual_sent` with their own
  txid and masked address. A `manual_payout_sent` admin alert is logged
  with allowlisted fields only (app/kind/amount/payment ids/txid/code/
  network/time — no uid, no address). Manual marking requires the
  durable store; without it the endpoint refuses (503) rather than fake
  a paid record. Check the manual queue immediately before sending a
  manual payment and mark it paid promptly afterwards.
