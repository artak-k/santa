# Launch checklist

Tick everything before real money flows. Items marked **(verify)** have never been exercised against the real service.

## 1. Content and voice
- [ ] Native Eastern Armenian speaker reviewed `locales/hy.json` (all bot copy and `/terms`).
- [ ] Moderation stems extended by a native speaker (`src/conversation/moderation.ts`), including profanity.
- [ ] Voice chosen with `npm run tts:spike` (names pronounced well, warm, Eastern accent) **(verify)**.
- [ ] Voice licence allows commercial use; if cloned, written consent from the speaker.
- [ ] `npm run smoke:video` with your real voice and templates plays well on a phone **(verify)**.
- [ ] 2 to 3 real Ձմեռ պապ templates registered (`docs/templates.md`), footage created or licensed by you; placeholder removed from the manifest.
- [ ] AI-drafted scripts read well in Eastern Armenian (no Western forms), tried with 10 different names and interests **(verify)**.

## 2. Money
- [ ] Current Star price for customers, payout per Star and fees confirmed; `PRICE_STARS` set from real unit economics (include failed/regenerated renders and refunds).
- [ ] Stars purchase works for your audience in Armenia (try it on a phone with a real account) **(verify)**.
- [ ] Payout path (Fragment/TON), tax and registration questions answered with an accountant.
- [ ] Real payment test: pay, receive the video, refund it; pay twice from two invoices (second refunded); pay after `/cancel` (refunded); expired invoice **(verify)**.
- [ ] Refund drill: make a job fail on purpose (wrong ElevenLabs key), press the refund button, confirm the Stars come back **(verify)**.

## 3. Infrastructure
- [ ] Production env set; `USE_MOCK_PROVIDERS=false`; the app refuses to start with mock providers in production.
- [ ] `npx prisma migrate deploy` run; PostgreSQL backups scheduled and a restore tested.
- [ ] Redis persistence on (`appendonly yes`, `maxmemory-policy noeviction`).
- [ ] S3/R2 bucket private; credentials scoped to that bucket; a signed-URL fetch works **(verify)**.
- [ ] HTTPS domain; webhook registered; `TELEGRAM_WEBHOOK_SECRET` set; one API instance.
- [ ] `/health` monitored by an uptime checker; container memory enough for FFmpeg (at least 1 GB per concurrent render).
- [ ] FFmpeg preflight passes in the real image (no startup error in the logs).
- [ ] Admins pressed Start on the bot and received a test alert.

## 4. Safety and privacy
- [ ] `docs/privacy.md` reviewed for your legal situation; privacy contact address monitored.
- [ ] Provider data settings checked and recorded: ElevenLabs, AI script provider (no training on submitted data; zero-retention options if available) **(verify)**.
- [ ] `/deleteme` tested end to end on a real account, including storage deletion **(verify)**.
- [ ] Log sample reviewed: no names, scripts, tokens, payment payloads.
- [ ] Rate limits and the free-admin daily cap reviewed.

## 5. Quality
- [ ] Full test run green with real PostgreSQL and Redis (`npm test` with `TEST_DATABASE_URL`/`TEST_REDIS_URL`).
- [ ] Load test: 20 simultaneous orders; renders finish, no 429 storms from ElevenLabs, memory stable.
- [ ] Failure test: stop ElevenLabs (bad key), stop S3, kill the worker mid-job: orders recover or fail cleanly with refunds.

## 6. Launch week
- [ ] Soft launch to ~20 friendly parents; watch alerts and `/admin_stats` daily.
- [ ] Support inbox / `/paysupport` text points to a real person and response time (`SUPPORT_RESPONSE_HOURS`).
- [ ] Timeline: peak demand is roughly mid-December to January 6 (Armenian Christmas); ship early.

## 7. After the season
- [ ] Upgrade NestJS to a supported major version (clears the dependency advisories).
- [ ] Scheduled delivery, reconciliation job, a pause switch, multi-instance locking if you grow.
