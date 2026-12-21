# Pi Next Hackathon — Submission Draft
Built by Isaac Ochagwu Ijachi. Deadline 5 Jan 2027 23:59 PST / 6 Jan 08:59 WAT. Winners 2 Feb 2027.

- **App name:** HumanMissions for Pi (codename PiHuman — trademark-safe form; confirm/licence before any “PiHuman” public use)
- **Category:** Utility / Commerce / AI-powered tools (choose closest in form)
- **Tagline:** Verified humans, everywhere. Need a real human, anywhere on Earth?
- **Description:** HumanMissions turns Pi's KYC-verified global community into a verified-human mission network. Anyone, a business or an AI builder posts a small real-world mission anywhere — verify a shop is open, photograph shelf prices, translate to Pidgin/Hausa/Tagalog, test an app on a low-end phone, check today's market price. A Pioneer near that place claims it, submits proof-of-presence, the poster approves, and the Pioneer is paid in Pi. Funding uses Pi SDK User-to-App payments with server approval/completion; rewards pay out App-to-User. Reputation, local-language filters, anti-scam safeguards and proof-before-pay keep it trustworthy. In the AI age, authenticity is the product — and Pi already has the verified humans.
- **Why it wins / hackathon fit:** innovation (proof-of-presence missions, not another marketplace/game), usefulness (businesses, AI builders, researchers, Pioneers earning Pi), UX (mobile-first, low-end Android, one clear job), technical (Pi auth verified server-side, U2A funding + A2U payout, incomplete-payment handling), adoption (every mission creates a poster + earner + real Pi transaction; local commerce in 200+ countries).
- **Differentiators:** verified-human missions · proof-of-presence · reputation · local-language missions · anti-scam (never ask passphrase) · real-human checks AI can't do.
- **Links to fill:** Live app URL: https://humanmissions.vercel.app · Mainnet/Pi Browser link: TBD after Developer Portal + Mainnet listing · Repo: https://github.com/OCHAGWU-001/pihuman · Demo video: TBD (≤3 min)

## Demo video script (≤3 min)
0:00 Hook: “AI can write anything. It cannot tell you if this shop in Lagos is open right now. A verified human can.”
0:20 Problem: businesses/AI need ground truth; Pioneers need real ways to earn/spend Pi; scams destroy trust.
0:45 Post mission in Pi Browser: title, place, language, reward → fund with Pi (show SDK payment).
1:20 Pioneer claims, submits photo proof-of-presence.
1:50 Poster approves → Pioneer paid in Pi → reputation rises.
2:15 Safety: Pi auth only, proof before pay, never ask passphrase, banned missions.
2:35 Vision: “Pi already solved verified humans at global scale. HumanMissions turns that into everyday utility.” End card: name, Isaac Ochagwu Ijachi, try it in Pi Browser.

## Pre-submit checklist
- [ ] Isaac Pi account + developer profile + KYC status confirmed
- [ ] Register Pi Next + app in Developer Portal; API key into hosting env via secure flow
- [x] Deploy HTTPS https://humanmissions.vercel.app (not starting with “pi”) · [ ] validation-key.txt live
- [ ] Sandbox test, then production sandbox:false, real small U2A payment end-to-end
- [ ] App wallet funded for A2U test payout; incomplete-payment handling tested
- [ ] Replace demo seed emphasis with real funded missions; privacy/terms URLs live
- [ ] Logo/preview images trademark-safe; demo video ≤3 min; submit before deadline

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console (Production/Mainnet). The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URI: `https://humanmissions.vercel.app/signin/callback.html`. Testnet Pi Sign-In is also enabled for the staging app: on the exact sandbox hostname `humanmissions-sandbox.vercel.app` only, the web sign-in uses the separate Testnet client ID with registered redirect URI `https://humanmissions-sandbox.vercel.app/signin/callback.html`; production and all other hostnames keep using the Mainnet client ID. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Admin alerts + status (refund/payout monitoring)

No database: every verified refund request and payout outcome emits one structured server log line in Vercel Logs — search `PI_ADMIN_ALERT` (events `refund_requested`, `refund_pending`, `refund_sent`, `payout_pending`, `payout_sent`). Each line is JSON with only `app`, `amount`, `paymentId`, `code`, `network`, `kind`, `timestamp` — never uid, wallet addresses, seeds, API keys or tokens. In Vercel: project `humanmissions` → Logs → search `PI_ADMIN_ALERT` (Production = Mainnet, Preview/sandbox deployment = Testnet); filter further with e.g. `refund_pending`.

Optional push alerts: set env `ADMIN_ALERT_WEBHOOK_URL` (Production and Preview separately in Vercel env settings, never committed) to an HTTPS webhook Isaac controls (chat/automation endpoint). The same JSON is POSTed with a 3s timeout; a webhook failure never blocks or changes a refund/payout. Unset = logs only.

Live status snapshot: `GET https://humanmissions.vercel.app/api/admin/status` (Mainnet) or `GET https://humanmissions-sandbox.vercel.app/api/admin/status` (Testnet), header `x-admin-secret: <ADMIN_SECRET value>` (value stays in Vercel env / Isaac's hands, never in chat or repo). Returns network, outgoing wallet configured/seed-valid/masked address/balance when Horizon answers, incomplete App-to-User payments count/total/ids/amounts/status, and whether the alert webhook is configured. No secrets, uids or full addresses are returned; without the secret it returns 403.
