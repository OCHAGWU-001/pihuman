# Research — HumanMissions for Pi (codename PiHuman)
Date: 20 Dec 2026. Built by Isaac Ochagwu Ijachi for Pi Next Hackathon.

## What Pi says it values
- Inclusive, utility-driven, widely adopted, broadly accessible; mobile-first; free to mine; fully KYC'd Mainnet; tens of millions of verified users; utility = real goods/services, local commerce, Pi apps. Source: https://minepi.com/blog/anniversary-video/ and https://minepi.com/blog/open-network-anniversary/
- AI era: authenticity (real humans vs AI), distribution to real humans, native KYC, 60M+ engaged members in 200+ countries/regions, sustainable business models for creators earning real Pi for genuine utility. Sources: https://minepi.com/blog/pi2day2025/ ; https://minepi.com/blog/pi-day-2026/ (17.7M KYC-verified Pioneers on Mainnet, App Studio Mainnet payments, quality/completeness/utility/compliance criteria).
- Local commerce / PiFest, peer-to-peer ecosystem. Source: https://minepi.com/blog/100-days-open-network/

## What past winners did right
- 2021 #buildPi2gether: #1 business Pi Workforce Pool (hire skilled Pioneers), Pi Chain Mall, Watugot. Judged on usefulness to Pi economy, UI/UX, execution, commitment, Pioneer growth/engagement, facilitating Pi transactions; basic gates: Pi SDK, accessible without sandbox, Pi Browser auth, no email solicitation, Pi-only transactions. Mirror (official content): https://pi-network-bs.vercel.app/blog/hackathon-winners-announcement/index.html
- Q1 2023 overall winner Polls for Pi: simplicity, one core use case, friendly UX, clear Pi utility; runner-up Coinskro escrow+disputes, Piketplace clean UI + multilingual. Criteria: UX, Pi integration, technical aptitude, usefulness, data privacy. https://pi-network-bs.vercel.app/blog/hackathon-winners-2023/index.html
- 2025: Blind_Lounge #1 (privacy, KYC-only, Pi fee anti-spam), Starmax #2 (merchant loyalty, everyday Pi spend, QR), RUN FOR PI #3 (Pi in game economy). 215+ Mainnet submissions; judges prioritised clear utility, seamless Pi integration, ongoing development, verified identity, transaction mechanisms. Sources: https://bsc.news/post/pi-hackathon-2025-winners ; https://hackernoon.com/pi-hackathon-2025-signals-a-maturing-open-network-ecosystem
- App Studio standouts are simple, instantly understandable (games, wellness, chatbot). Lesson: one clear job, beautiful simple mobile UI, real Pi payment in core loop. https://www.hokanews.com/2025/07/pi-app-studio-launch-ignites-wave-of.html

## Community pain / complaints
- Scams are the biggest danger: fake wallets/apps asking passphrase, paid KYC, fake accounts, guaranteed-Pi promises. Never ask passphrase/OTP; safety messaging front and centre. Sources: https://sevn.blog/posts/pi-scams ; https://www.cryptensive.com/projects/reviews/pi/
- Skepticism: slow KYC/migration, balances not usable, thin real app payments, “no utility” criticism. Answer with a working Mainnet payment loop and honest demo labelling — never fake numbers. Sources: https://sevn.blog/posts/is-pi-a-scam ; https://www.livebitcoinnews.com/pi-network/
- Pioneers resonate with: Pioneer language, local commerce, earning/spending Pi for real services, KYC as trust badge, global-but-local (my city, my language).

## Official rules that shape the product
- Mainnet listing: fully functional professional UI, developer KYC, domain must not start with “pi”, no Pi logo/colours misuse, Pi authentication only, Pi-only transactions, avoid external redirects, limit data collection. https://developers.minepi.com/docs/build-first-app/MainnetListing
- Trademark: app name may NOT be “Pi App_Name”; including Pi requires licence and form “App_Name for Pi / on Pi”; do not use Pi logo or brand colour palettes. https://minepi.com/blog/pi-trademark-usage/
  - DECISION: public name **HumanMissions for Pi** (PiHuman = internal codename only), original logo, domain must not start with pi (e.g. humanmissions…), warm violet/gold-inspired accents but NOT Pi's exact brand palette/logo. Isaac to confirm name / seek trademark licence if he wants PiHuman publicly.
- Payments: SDK https://sdk.minepi.com/pi-sdk.js, Pi.init({version:'2.0', sandbox}), authenticate ['username','payments'] + onIncompletePayment, createPayment U2A with server approve/complete, A2U via Platform API POST /v2/payments, server key env-only. https://developers.minepi.com/docs/accept-payment/Payments ; https://developers.minepi.com/docs/api-reference/PlatformAPI ; https://developers.minepi.com/docs/build-first-app/BuildAnApp ; production validation-key.txt + sandbox:false https://developers.minepi.com/docs/build-first-app/Production

## Product/design decisions derived
1. One core job (Polls-for-Pi lesson): verified-human missions with proof-of-presence. No feature sprawl.
2. Trust first screen: KYC-verified humans, proof before pay, anti-scam banner (“We will NEVER ask your passphrase”), demo missions labelled DEMO, no fake stats.
3. Pioneer language, local-first filters (country/city/language), multilingual-ready strings, low-end Android: vanilla JS, no heavy framework/images, system fonts, works slow network, large tap targets.
4. Pi in core loop twice: poster funds mission (U2A), Pioneer paid on approval (A2U) — facilitating real Pi transactions, sustainable 5% fee.
5. Reputation + dispute window (Coinskro lesson), escrow-style funding before work starts.
6. Differentiators explicit in UI/pitch: verified-human missions, proof-of-presence (photo+time+place), reputation, local-language missions, anti-scam safeguards, AI-age authenticity (real human checks AI cannot do).
7. Mobile-first violet/gold warmth, original branding, accessible contrast, dark plum text on warm cream.
