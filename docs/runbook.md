# Operations runbook

Admins receive alerts in Telegram (everyone in `ADMIN_TELEGRAM_IDS` must press Start on the bot once). Alerts never contain a child's text.

| Alert / symptom | What it means | What to do |
|---|---|---|
| `PAYMENT NOT RECORDED order=… charge=…` | A user paid but the database kept failing. The order was NOT granted. | Fix the database, then either wait for Telegram to re-deliver (it does not always), or compare with the bot's Stars transactions (BotFather / Fragment) and either grant the video (`/admin_order`, then create the order state by hand) or refund via the Bot API `refundStarPayment` with the charge id. |
| `REFUND FAILED (…) order=… charge=…` | Telegram refused or kept failing the refund. | Check `/admin_failed`. For `PERMANENT` errors check the charge id in the Bot API; retry later with `/admin_refund <id>`; otherwise refund manually and note it. |
| `GENERATION FAILED order=… error=CODE` | A job gave up. The user was told and (if paid) has a refund button. | `TTS_*`: ElevenLabs quota/key/model; `RENDER_*`: FFmpeg or template problem; `STORAGE_*`: S3 credentials; `DELIVERY_BLOCKED`: the user blocked the bot. Fix the cause, then `/admin_retry <id>`. |
| `DELIVERY_BLOCKED` | The user blocked the bot after paying. | Refund (`/admin_refund`) or leave; you cannot message them. |
| `/health` returns 503 | PostgreSQL or Redis is unreachable (the body says which). | Restore the service. The app recovers by itself; jobs resume. |
| Orders stuck in `PAID` | The queue lost the job, or the worker is off. | Check `WORKER_ENABLED`, Redis, worker logs. The sweeper re-enqueues committed jobs every minute (fixed job ids make this safe). |
| Orders stuck in `GENERATING` | A worker died mid-job. | BullMQ re-runs stalled jobs; the pipeline resumes from stored stages. If it stays stuck, `/admin_order` to inspect and restart the worker. |
| Many `FFMPEG_*` errors | Missing font/template, FFmpeg not installed, or too little memory. | Startup logs an FFmpeg preflight error; check `VIDEO_FONT_FILE`, `FFMPEG_PATH`, template files, container memory. |
| ElevenLabs credits exhausted | `TTS_QUOTA` / `TTS_AUTH` errors | Top up or fix the key, then retry failed orders. Consider pausing sales (see below). |

## Pausing sales
There is no pause switch yet. The simplest safe pause is to stop the API process (users get no reply; payments already made are finished by the worker if it keeps running with `WORKER_ENABLED=true`). Building a proper pause switch is on the post-season list.

## Rotating secrets
Bot token (BotFather `/revoke`), webhook secret, ElevenLabs/AI keys, S3 keys: change the environment variable and restart. Webhook mode re-registers the webhook with the new secret on boot.

## Useful queries (read-only)
```sql
SELECT status, count(*) FROM "Order" GROUP BY status;
SELECT id, status, "updatedAt" FROM "Order" WHERE status IN ('PAID','GENERATING') AND "updatedAt" < now() - interval '30 minutes';
SELECT status, count(*) FROM "Payment" GROUP BY status;
SELECT * FROM "AdminAction" ORDER BY "createdAt" DESC LIMIT 50;
```
Never select `childName`, `script`, `details` or `pronunciation` unless you must; they are personal data.

## Backups and restore
Back up PostgreSQL daily and test a restore. Redis: persistence on. After restoring an old database, run the sweeper (it runs automatically) and compare Stars transactions with `Payment` rows.
