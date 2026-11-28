# Data inventory and retention

This describes what the bot stores, why, for how long, and how it is deleted. It is an engineering description, **not legal advice**: before launch have someone qualified review it against the rules that apply to you and your users (for example GDPR for diaspora customers).

The users are parents/adults. The bot is not directed at children and never talks to a child.

| Data | Where | Why | Kept | Deleted by |
|---|---|---|---|---|
| Telegram user id | `User` | conversation, payments, refunds | as long as the user's payment records exist | after `/deleteme` only the id and `deletedAt` remain |
| Child's first name, pronunciation hint, interests, tone, approved script | `Order` | make the video, support | `ORDER_TEXT_RETENTION_DAYS` (30) | retention sweep; `/deleteme` (at once, or right after delivery if the video is being made) |
| Raw voice file | object storage | input to the video | until delivery | deleted right after the video is delivered |
| Generated video | object storage | delivery, short re-send/support window | `MEDIA_RETENTION_DAYS` (14) | retention sweep; `/deleteme` |
| Video in the user's Telegram chat | Telegram | delivery | controlled by the user | the user can delete it; the bot cannot |
| Payment records (charge ids, amounts, status) | `Payment` | refunds, accounting | kept | not deleted by `/deleteme`; contains no child data |
| Order timeline (status changes, reasons) | `OrderEvent` | support | kept | no personal text |
| Conversation state | `ConversationState` | resume a draft | pruned after 14 days | `/deleteme` |
| Processed update ids | `ProcessedUpdate` | drop duplicate Telegram updates | 7 days | retention sweep |
| Admin audit trail | `AdminAction` | accountability | kept (set your own policy, e.g. 1 year) | ids and numbers only, never free text |
| Free credits | `CreditGrant` | promotions | kept | n/a |

Abandoned drafts expire after `DRAFT_TTL_HOURS`; their text is then erased by the normal text retention.

## `/deleteme`
Cancels unfinished orders (a payment that still arrives is refunded automatically), flags all the user's orders, and erases text and stored media immediately. Orders being generated at that moment are erased as soon as they finish (the paid video is still delivered). Payment records stay.

## Logs
Structured logs (pino) redact message text, scripts, names, payment payloads, signed URLs and secrets; the request log keeps only method, path and status. Error messages from HTTP libraries are passed through a secret scrubber. A test fails the build if a log call mentions a personal field.

## Third parties that receive data
- **Telegram**: messages, payments, the delivered video.
- **ElevenLabs**: the approved script text (contains the name) to create speech.
- **AI script provider (Anthropic by default)**: child's name and interests for drafting, moderation and name transliteration.
- **Object storage (S3/R2/MinIO)**: voice and video files, access by signed URL only.
- **Your host / database / Redis provider.**

## Training
This project does not use submitted children's information to train anything. Whether your providers do is governed by their terms and account settings: **check and record this before launch** (for example, zero-retention or no-training options on the ElevenLabs and AI-provider accounts, if offered for your plan) and make sure the voice you use is licensed for commercial use. If you clone a voice, get written consent from the speaker.

## Requests from users
Deletion: `/deleteme`. Anything else (access, correction): the support contact in `/paysupport` text; you need an actual monitored address and a process for answering within the legal deadline.
