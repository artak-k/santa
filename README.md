# Ձմեռ պապ video bot

A Telegram bot (NestJS) that sells personalized **Eastern Armenian** greeting videos from Ձմեռ պապ. A parent enters the child's name, reviews an Armenian script (written by them or drafted by AI), pays with **Telegram Stars**, and receives the generated video in the chat. Administrators generate for free.

## Status

All six build phases are implemented. **What is verified and what is not:**

| Area | Verified how |
|---|---|
| Order state machine, conversation, payments, admin, pipeline, retention | 505 automated tests; 441 run anywhere, 57 need PostgreSQL/Redis (`TEST_DATABASE_URL`), 7 need FFmpeg installed |
| Payment idempotency under concurrency, row locks, unique constraints, credits, retention, `/deleteme` | Tested on **real PostgreSQL 16** with truly concurrent requests |
| BullMQ queue, retries with backoff, graceful shutdown, counters | Tested on **real Redis 7** |
| Video rendering (FFmpeg, Armenian name, loop timing) | Tested with **real FFmpeg** (frames inspected) |
| SQL migration | Applied to real PostgreSQL and compared with the schema |
| **ElevenLabs voice, S3/R2 storage, AI script provider, Telegram (invoices, payments, video upload)** | **Not verified against the real services.** Test them yourself before launch (see `docs/launch-checklist.md`) |

## How it works

```
/start -> name -> (pronunciation) -> (interests) -> own text | AI draft -> review/edit -> confirm
   admin or free credit?  -> no invoice, order starts immediately (ADMIN_COMP / CREDIT)
   everyone else          -> Stars invoice -> pre-checkout -> successful_payment -> PAID
PAID -> worker: speech (ElevenLabs) -> video (FFmpeg) -> store (S3) -> deliver -> READY
failure -> FAILED -> user gets a one-tap refund (paid) or credit back (free); admins alerted
```
Order states: `DRAFT → SCRIPT_REVIEW → AWAITING_PAYMENT → PAID → GENERATING → READY`, plus `CANCELLED`, `EXPIRED`, `FAILED`, `REFUND_PENDING`, `REFUNDED`. One transition table (`src/orders/order-state-machine.ts`) and one writer (`OrdersService`).

Modules: `telegram` (grammY adapter, webhook), `conversation`, `orders`, `payments`, `generation` (providers, pipeline, worker), `admin`, `privacy` (retention, `/deleteme`), `health`. Every external service sits behind an interface with a mock, so providers can be swapped without touching order or payment logic.

## Quick start (local, no paid keys)

```bash
cp .env.example .env                       # defaults use mock providers
docker compose up -d postgres redis        # (MinIO later: docker compose --profile storage up -d minio)
npm install --legacy-peer-deps
npx prisma generate
npx prisma migrate deploy                  # applies prisma/migrations (already in the repo)
npm run start:dev
curl localhost:3000/health                 # {"status":"ok", database up, redis up}
```
Set `TELEGRAM_BOT_TOKEN` (from @BotFather) to talk to your bot. With `TELEGRAM_MODE=polling` no public URL is needed.

> **Already ran `prisma migrate dev --name init` from an earlier version?** Your local migration has a different name than the one in this repo. Reset your local database (`docker compose down -v`), delete your own `prisma/migrations` copy and use the one shipped here, then run `migrate deploy`. Future schema changes: `npx prisma migrate dev --name <change>`. **Do not create a new migration before 2026-12-01:** the shipped one is named `20261201000000_init`, and Prisma applies migrations in name order, so an earlier-dated one would run before the tables exist.

### Try the real voice and video without Telegram
```bash
brew install ffmpeg                                   # Linux: apt install ffmpeg fonts-dejavu-core
# .env: ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, and on macOS
# VIDEO_FONT_FILE="/System/Library/Fonts/Supplemental/Arial Unicode.ttf"
npm run tts:spike -- --models=eleven_v3 --voices=VOICE_A,VOICE_B   # compare voices; a native speaker listens
npm run smoke:video -- --name "Անի"                                  # real voice + real video -> out/smoke/santa.mp4
```
Pick the voice carefully: a default English stock voice may speak Armenian with a foreign accent, and the voice licence must allow commercial use. Whether `eleven_v3` supports Armenian, and how `ELEVENLABS_LANGUAGE_CODE` behaves, is **unverified**: the spike shows what works.

## Configuration

Everything is an environment variable, validated at startup (`src/config/env.schema.ts`); see `.env.example` for all of them. The important ones:

| Variable | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_MODE` (`polling`/`webhook`), `PUBLIC_BASE_URL`, `TELEGRAM_WEBHOOK_SECRET` | Bot connection. Webhook mode needs HTTPS and a 16-256 char secret (`openssl rand -hex 24`) |
| `TELEGRAM_ENVIRONMENT` | `test` uses Telegram's test environment |
| `ADMIN_TELEGRAM_IDS` | Numeric Telegram ids of admins (send `/myid` to the bot). Admins never pay |
| `PRICE_STARS` | Price per video (default 330, about 2500 AMD; verify with the economics below) |
| `USE_MOCK_PROVIDERS`, `TTS_PROVIDER`, `RENDERER`, `STORAGE_PROVIDER` | Mock or real providers, individually switchable |
| `ELEVENLABS_*`, `SCRIPT_AI_*`, `S3_*` | Provider credentials |
| `MEDIA_RETENTION_DAYS`, `ORDER_TEXT_RETENTION_DAYS`, `DRAFT_TTL_HOURS` | Data retention |
| `JOB_MAX_ATTEMPTS`, `JOB_BACKOFF_MS`, `WORKER_ENABLED`, `WORKER_CONCURRENCY` | Generation worker |
| `MAX_SCRIPT_CHARS`, `TARGET_WORDS`, `MAX_VIDEO_SECONDS`, `TELEGRAM_MAX_UPLOAD_MB` | Content limits |

Secrets live only in your environment or secrets manager. `.env` is git-ignored; never paste keys into chats or issues.

## Telegram setup

1. @BotFather: `/newbot`, copy the token. Optionally set a description and profile picture. The bot registers its public command menu itself (`/start /help /terms /paysupport /cancel /deleteme /myid`). Admin commands are never advertised.
2. **Local:** polling mode. **Production:** webhook mode behind HTTPS (`TELEGRAM_MODE=webhook`, `PUBLIC_BASE_URL=https://your.domain`, `TELEGRAM_WEBHOOK_SECRET=...`). The bot registers `POST /telegram/webhook` itself and rejects requests without the secret header.
3. Run **one** API instance (conversation locking is per process). Workers may be scaled separately (`WORKER_ENABLED=false` on API-only instances).

## Payments (Telegram Stars)

Invoice: currency `XTR`, one price line, empty provider token, payload = `o:<orderId>` only. Pre-checkout answers from one indexed read and always within Telegram's 10 s limit. Idempotency has three layers: unique `telegram_payment_charge_id`, `SELECT … FOR UPDATE` on the order, and the state machine. Money that cannot be used (late payment, second charge, wrong amount) is refunded automatically and retried until it works; if recording a payment ever fails, admins get an alert containing the charge id. Details in the code comments of `src/payments/payments.service.ts`.

**Testing payments:** (1) Telegram's test environment (`TELEGRAM_ENVIRONMENT=test`, a bot created on the test server; check Telegram's current docs for test Stars), or (2) production with `PRICE_STARS=1`, pay yourself with `ADMIN_FREE_GENERATION=false` on your admin account, then refund. Also try: pay twice from two invoice messages, pay after `/cancel`, let `INVOICE_TTL_MINUTES` pass.

## Admin and free generation

An admin is a numeric id in `ADMIN_TELEGRAM_IDS` (nothing else counts). Admin confirms a script: no invoice, no payment row, order recorded as `ADMIN_COMP`. `ADMIN_DAILY_COMP_CAP` limits free starts per admin per day (0 = unlimited); `ADMIN_FREE_GENERATION=false` makes admins pay (for testing).

| Command | Purpose |
|---|---|
| `/admin_failed [n]` | failed orders and refunds needing attention |
| `/admin_order <id>` | status, job, payments, timeline (never the child's text) |
| `/admin_retry <id>` | run a FAILED order again |
| `/admin_refund <id>` | refund Stars, or restore a credit |
| `/admin_grant <tg id> <n>` / `/admin_revoke <tg id>` | free videos for a user |
| `/admin_stats` | counts and Stars totals |

Every command writes an audit row before it runs (`AdminAction`: `ATTEMPT → OK/ERROR/INVALID`); non-admin attempts are stored as `DENIED`. Arguments are reduced to ids and numbers.

## Video generation

Templates: `docs/templates.md` (the shipped one is a placeholder; you need real Ձմեռ պապ footage, 9:16, no close-up speaking mouth). Pipeline stages are resumable: a retry never asks ElevenLabs for the same speech twice and never sends the video twice. Retries only for temporary errors, with exponential backoff. Videos over the Telegram limit are re-encoded smaller. Lip-sync is not in v1; see `docs/lip-sync-research.md` for the options and costs.

## Privacy and retention

Short version (full inventory in `docs/privacy.md`): child names, interests and scripts are erased after `ORDER_TEXT_RETENTION_DAYS`; stored video after `MEDIA_RETENTION_DAYS`; the raw voice file right after delivery; `/deleteme` erases a user's text and media (orders still being generated are erased the moment they finish); payment records stay for accounting. Logs never contain message text, scripts, tokens, payment payloads or signed URLs. Data is never used to train models by this project; check your providers' settings (`docs/privacy.md`).

## Tests

```bash
npm test                        # 441 tests, no services needed (database and FFmpeg suites are skipped)
docker compose up -d postgres redis
TEST_DATABASE_URL=postgresql://dzmer:dzmer@localhost:5432/postgres \
TEST_REDIS_URL=redis://localhost:6379/15 npm test      # all 505 (FFmpeg suite also needs ffmpeg on PATH)
npm run typecheck && npm run build
```
`TEST_DATABASE_URL` must be a superuser connection: each test file creates and drops its own database. CI (`.github/workflows/ci.yml`) runs everything.

## Deploy

`docker build .` produces an image with FFmpeg and fonts; it runs as a non-root user and has a health check (`/health`: 200 only when PostgreSQL and Redis are reachable, 503 with details otherwise). Run `npx prisma migrate deploy` before starting a new version. PostgreSQL needs backups. Redis holds the job queue: enable persistence (`appendonly yes`) and `maxmemory-policy noeviction`. Shutdown is graceful: the worker finishes running jobs.

## Unit economics

Customer pays about `PRICE_STARS × $0.02` and you receive about `× $0.013` (**unverified placeholders**: confirm both in Telegram/Fragment). Costs per video: ElevenLabs characters, FFmpeg CPU, storage. `npm run tts:spike` prints a table. 330 Stars is about $4.29 net before costs.

## Known limitations

- One API instance (per-user locking is in-process); no scheduled delivery (Dec 31 / Jan 6); no lip-sync.
- Reconciliation against Telegram's own Stars transaction list is not automated (alerts include the charge id).
- `npm audit` reports 28 advisories (Nov 2026), none fixable without a major upgrade. Most are in build/dev tooling (`@nestjs/cli`, angular-devkit, glob, tmp, webpack) and never run in production. The runtime ones are in the NestJS 10 line (multer, body-parser, qs, lodash via `@nestjs/*`); they are not reachable here: no uploads, no `_.template`, JSON body limit set, and compressed request bodies are refused with 415 before body-parser sees them. The fix is a major framework upgrade. Plan it after the season.
- The moderation word list (`src/conversation/moderation.ts`) is a starting point; a native speaker must extend it. All Armenian copy (`locales/hy.json`) needs native review.

## More docs

`docs/launch-checklist.md` · `docs/runbook.md` · `docs/privacy.md` · `docs/templates.md` · `docs/lip-sync-research.md`
