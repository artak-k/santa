import { Bot, BotError, GrammyError, InputFile } from 'grammy';
import type { Api } from 'grammy';
import { KeyedMutex } from '../common/keyed-mutex';
import { ConversationService } from '../conversation/conversation.service';
import type { Reply, Send, UpdateDeduper } from '../conversation/types';
import type { PaymentsService } from '../payments/payments.service';
import { DeliveryError, RefundError } from '../payments/types';

export interface BotLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface BotDeps {
  conversation: ConversationService;
  payments: Pick<PaymentsService, 'preCheckout' | 'onSuccessfulPayment'>;
  deduper: UpdateDeduper;
  logger: BotLogger;
  genericError: string;
  /** Shown to the payer if the pre-checkout check itself fails or is too slow. */
  temporaryPayError: string;
  /** Telegram gives 10 s to answer a pre-checkout query; we answer (even negatively) well before. */
  preCheckoutTimeoutMs?: number;
}

export const ALLOWED_UPDATES = ['message', 'callback_query', 'pre_checkout_query'] as const;

/** Map a Bot API failure while sending a message/video to the user. */
export function mapDeliveryError(err: unknown): DeliveryError {
  if (err instanceof GrammyError) {
    const d = err.description ?? '';
    if (err.error_code === 403 || /blocked by the user|user is deactivated|chat not found/i.test(d)) return new DeliveryError('BLOCKED');
    if (err.error_code === 413 || /too big|too large/i.test(d)) return new DeliveryError('TOO_LARGE');
    if (err.error_code === 429 || err.error_code >= 500) return new DeliveryError('TRANSIENT');
    return new DeliveryError('PERMANENT');
  }
  return new DeliveryError('TRANSIENT'); // network / HttpError
}

/** Map a Bot API failure of refundStarPayment onto what the payment layer understands. */
export function mapRefundError(err: unknown): RefundError {
  if (err instanceof GrammyError) {
    if (/ALREADY_REFUNDED/i.test(err.description)) return new RefundError('ALREADY_REFUNDED');
    if (err.error_code === 429 || err.error_code >= 500) return new RefundError('TRANSIENT');
    return new RefundError('PERMANENT');
  }
  return new RefundError('TRANSIENT'); // network / HttpError
}

async function sendReply(api: Api, chatId: number, reply: Reply): Promise<void> {
  if (reply.invoice) {
    const i = reply.invoice;
    // Stars: currency XTR, exactly one price line, empty provider token.
    await api.sendInvoice(chatId, i.title, i.description, i.payload, 'XTR', [{ label: i.label, amount: i.priceStars }], { provider_token: '' });
    return;
  }
  if (reply.audio) {
    const file = new InputFile(reply.audio.data, reply.audio.filename);
    if (reply.audio.mimeType === 'audio/mpeg') await api.sendAudio(chatId, file, { caption: reply.text });
    else await api.sendDocument(chatId, file, { caption: reply.text });
    return;
  }
  await api.sendMessage(chatId, reply.text, {
    reply_markup: reply.buttons ? { inline_keyboard: reply.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } : undefined,
  });
}

/** "/start@MyBot payload" -> "start" */
export function parseCommand(text: string): string | null {
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@\w+)?(?:\s|$)/.exec(text);
  return m ? m[1].toLowerCase() : null;
}

/** "/admin_retry@MyBot abc123 extra" -> "abc123 extra" (capped; the admin service validates and redacts it). */
export function parseCommandArgs(text: string): string {
  const m = /^\/[A-Za-z0-9_]{1,32}(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  return (m?.[1] ?? '').trim().slice(0, 200);
}

/**
 * Wires grammY to the ConversationService. Responsibilities here: private chats only,
 * duplicate-update protection, per-user serialization, and error containment.
 */
export function createBot(token: string, deps: BotDeps, opts: { botInfo?: Bot['botInfo']; environment?: 'prod' | 'test' } = {}): Bot {
  const bot = new Bot(token, { ...(opts.botInfo ? { botInfo: opts.botInfo } : {}), client: { environment: opts.environment ?? 'prod' } });
  const mutex = new KeyedMutex();

  // 1. Private chats only (the product is a 1:1 conversation with a parent).
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== 'private') return;
    if (!ctx.from || ctx.from.is_bot) return;
    await next();
  });

  // 2. Duplicate / replayed updates are dropped before any side effect.
  //    Payment updates are exempt: they are idempotent in the database (unique charge id + order lock),
  //    and a "claimed but failed" payment update must never be silently lost.
  bot.use(async (ctx, next) => {
    const isPayment = !!ctx.update.pre_checkout_query || !!ctx.message?.successful_payment;
    if (!isPayment && !(await deps.deduper.claim(ctx.update.update_id))) return;
    await next();
  });

  // 3. Payments. These deliberately skip the per-user mutex so a slow AI draft can never delay a
  //    pre-checkout answer past Telegram's 10-second limit.
  bot.on('pre_checkout_query', async (ctx) => {
    const q = ctx.preCheckoutQuery;
    const timeoutMs = deps.preCheckoutTimeoutMs ?? 7000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ ok: false; error: string }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: deps.temporaryPayError }), timeoutMs);
    });
    const decision = await Promise.race([
      deps.payments.preCheckout({ tgUserId: String(q.from.id), payload: q.invoice_payload, currency: q.currency, totalAmount: q.total_amount }),
      timeout,
    ]).finally(() => clearTimeout(timer));
    if (decision.ok) await ctx.answerPreCheckoutQuery(true);
    else await ctx.answerPreCheckoutQuery(false, { error_message: decision.error });
  });

  bot.on('message:successful_payment', async (ctx) => {
    const sp = ctx.message.successful_payment;
    await deps.payments.onSuccessfulPayment({
      tgUserId: String(ctx.from.id),
      payload: sp.invoice_payload,
      currency: sp.currency,
      totalAmount: sp.total_amount,
      chargeId: sp.telegram_payment_charge_id,
      providerChargeId: sp.provider_payment_charge_id,
    });
  });

  const run = (ctx: { from?: { id: number }; chat?: { id: number } }, incoming: Parameters<ConversationService['handle']>[1], api: Api) => {
    const chatId = ctx.chat?.id ?? ctx.from!.id;
    const send: Send = (reply) => sendReply(api, chatId, reply);
    return mutex.run(String(ctx.from!.id), () => deps.conversation.handle({ tgUserId: String(ctx.from!.id) }, incoming, send));
  };

  bot.on('message:text', (ctx) => {
    const command = parseCommand(ctx.message.text);
    return run(ctx, command ? { kind: 'command', command, args: parseCommandArgs(ctx.message.text) } : { kind: 'text', text: ctx.message.text }, ctx.api);
  });

  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => undefined);
    return run(ctx, { kind: 'callback', data: ctx.callbackQuery.data }, ctx.api);
  });

  bot.on('message', (ctx) => run(ctx, { kind: 'other' }, ctx.api));

  // 4. Errors are logged WITHOUT update contents (they contain user text).
  bot.catch(async (err) => {
    const e = err.error;
    deps.logger.error(
      { updateId: err.ctx.update.update_id, name: (e as Error)?.name, telegramError: e instanceof GrammyError ? e.error_code : undefined, message: (e as Error)?.message },
      'update handler failed',
    );
    const chatId = err.ctx.chat?.id;
    if (chatId) await err.ctx.api.sendMessage(chatId, deps.genericError).catch(() => undefined);
  });

  return bot;
}

/**
 * Feed one update to the bot. grammY only routes errors to `bot.catch` inside its own
 * polling/webhook runners; a direct handleUpdate() call rethrows. Webhook mode calls it
 * directly, so route BotErrors to the error handler here (log + apologize to the user).
 */
export async function processUpdate(bot: Bot, update: Parameters<Bot['handleUpdate']>[0]): Promise<void> {
  try {
    await bot.handleUpdate(update);
  } catch (err) {
    if (err instanceof BotError) {
      await bot.errorHandler(err);
      return;
    }
    throw err;
  }
}
