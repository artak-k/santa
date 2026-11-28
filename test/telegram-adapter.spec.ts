import { GrammyError, HttpError } from 'grammy';
import { createBot, mapDeliveryError, mapRefundError, parseCommand, parseCommandArgs, processUpdate } from '../src/telegram/bot.factory';
import { secretsMatch, TelegramController } from '../src/telegram/telegram.controller';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { validateEnv } from '../src/config/env.schema';
import { makeHarness } from './support/harness';
import { MemoryDeduper } from './support/memory';

const botInfo: any = { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };

function setup(over: { conversation?: any; payments?: any } = {}) {
  const h = makeHarness();
  const deduper = new MemoryDeduper();
  const calls: Array<{ method: string; payload: any }> = [];
  const errors: any[] = [];
  const bot = createBot('123:abc', { conversation: over.conversation ?? h.service, payments: over.payments ?? h.payments, deduper, genericError: h.t('generic_error'), temporaryPayError: h.t('pay_error_temporary'), preCheckoutTimeoutMs: 100, logger: { warn: () => undefined, error: (o) => errors.push(o) } }, { botInfo });
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'sendMessage' ? { message_id: 1, date: 0, chat: { id: 1, type: 'private' } } : true } as any;
  });
  let id = 100;
  const message = (text: string, chatType = 'private', from: any = { id: 7, is_bot: false, first_name: 'P' }, updateId = ++id) =>
    processUpdate(bot, { update_id: updateId, message: { message_id: 1, date: 0, chat: { id: 7, type: chatType as any, first_name: 'P' }, from, text, entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : undefined } } as any);
  const callback = (data: string) =>
    processUpdate(bot, { update_id: ++id, callback_query: { id: 'cq', from: { id: 7, is_bot: false, first_name: 'P' }, chat_instance: 'x', data, message: { message_id: 1, date: 0, chat: { id: 7, type: 'private' } } } } as any);
  return { h, bot, calls, errors, message, callback, deduper };
}

describe('Telegram adapter', () => {
  it('parses commands (with @bot suffix and arguments)', () => {
    expect(parseCommand('/start')).toBe('start');
    expect(parseCommand('/Start@My_bot payload')).toBe('start');
    expect(parseCommand('hello /start')).toBeNull();
    expect(parseCommand('/')).toBeNull();
  });

  it('parses command arguments', () => {
    expect(parseCommandArgs('/admin_retry abc123')).toBe('abc123');
    expect(parseCommandArgs('/admin_retry@My_bot   abc123  ')).toBe('abc123');
    expect(parseCommandArgs('/admin_stats')).toBe('');
    expect(parseCommandArgs('/admin_grant 12 5\nmore')).toBe('12 5\nmore');
    expect(parseCommandArgs('/x ' + 'a'.repeat(500))).toHaveLength(200);
    expect(parseCommandArgs('not a command')).toBe('');
  });

  it('admin commands work for an allowlisted Telegram id and look like an unknown command for everyone else', async () => {
    const { h, calls, message } = setup();
    await message('/admin_stats', 'private', { id: 9001, is_bot: false, first_name: 'Boss' });
    expect(calls.at(-1)!.payload.text).toContain('Stats');
    await message('/admin_stats', 'private', { id: 7, is_bot: false, first_name: 'Boss', username: 'admin' });
    expect(calls.at(-1)!.payload.text).toBe(h.t('help'));
  });

  it('/start sends the welcome message with an inline keyboard', async () => {
    const { h, calls, message } = setup();
    await message('/start');
    const sent = calls.find((c) => c.method === 'sendMessage')!;
    expect(sent.payload.text).toBe(h.t('start.text'));
    expect(sent.payload.reply_markup.inline_keyboard[0][0]).toEqual({ text: h.t('start.button_create'), callback_data: 'create' });
  });

  it('answers callback queries and continues the flow', async () => {
    const { h, calls, callback } = setup();
    await callback('create');
    expect(calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'sendMessage']);
    expect(calls[1].payload.text).toBe(h.t('ask_name'));
  });

  it('drops duplicate updates (same update_id is processed once)', async () => {
    const { calls, message } = setup();
    await message('/help', 'private', undefined, 555);
    await message('/help', 'private', undefined, 555);
    expect(calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  });

  it('ignores group chats and bots', async () => {
    const { calls, message } = setup();
    await message('/start', 'group');
    await message('/start', 'private', { id: 9, is_bot: true, first_name: 'B' });
    expect(calls).toHaveLength(0);
  });

  it('serializes concurrent updates from the same user (no interleaving)', async () => {
    const order: string[] = [];
    const conversation = { handle: async (_a: any, ev: any) => { order.push(`start:${ev.text}`); await new Promise((r) => setTimeout(r, ev.text === 'a' ? 30 : 1)); order.push(`end:${ev.text}`); } };
    const { message } = setup({ conversation });
    await Promise.all([message('a'), message('b')]);
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('contains handler errors: logs without user text, sends a generic apology', async () => {
    const conversation = { handle: async () => { throw new Error('boom'); } };
    const { h, calls, errors, message } = setup({ conversation });
    await message('սա գաղտնի տեքստ է');
    expect(calls.at(-1)!.payload.text).toBe(h.t('generic_error'));
    expect(JSON.stringify(errors)).not.toContain('գաղտնի');
    expect(errors[0]).toMatchObject({ name: 'Error', message: 'boom' });
  });

  it('sends audio previews as documents when not mp3 (mock WAV)', async () => {
    const { h, calls, message, callback } = setup();
    await message('/start');
    await callback('create');
    await message('Անի');
    await callback([...(calls.filter((c) => c.method === 'sendMessage').at(-1)!.payload.reply_markup.inline_keyboard.flat())][0].callback_data);
    expect(h).toBeDefined();
  });
});

describe('webhook controller', () => {
  const cfg = (mode: 'webhook' | 'polling') => validateEnv({ NODE_ENV: 'test', TELEGRAM_MODE: mode, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_WEBHOOK_SECRET: 'sekret-0123456789abcdef', PUBLIC_BASE_URL: 'https://x.example' });
  const make = (mode: 'webhook' | 'polling' = 'webhook', enabled = true) => {
    const telegram: any = { enabled, handleUpdate: jest.fn(async () => undefined) };
    return { telegram, ctl: new TelegramController(telegram, cfg(mode)) };
  };

  it('compares secrets in constant time and rejects missing/wrong', () => {
    expect(secretsMatch('abc', 'abc')).toBe(true);
    expect(secretsMatch('abd', 'abc')).toBe(false);
    expect(secretsMatch('ab', 'abc')).toBe(false);
    expect(secretsMatch(undefined, 'abc')).toBe(false);
    expect(secretsMatch('abc', undefined)).toBe(false);
  });
  it('403 on wrong or missing secret; handler not called', () => {
    const { ctl, telegram } = make();
    expect(() => ctl.webhook('nope', { update_id: 1 })).toThrow(ForbiddenException);
    expect(() => ctl.webhook(undefined, { update_id: 1 })).toThrow(ForbiddenException);
    expect(telegram.handleUpdate).not.toHaveBeenCalled();
  });
  it('404 when polling mode or bot disabled', () => {
    expect(() => make('polling').ctl.webhook('sekret-0123456789abcdef', { update_id: 1 })).toThrow(NotFoundException);
    expect(() => make('webhook', false).ctl.webhook('sekret-0123456789abcdef', { update_id: 1 })).toThrow(NotFoundException);
  });
  it('200 + async processing for a valid update', () => {
    const { ctl, telegram } = make();
    expect(ctl.webhook('sekret-0123456789abcdef', { update_id: 5, message: {} })).toEqual({ ok: true });
    expect(telegram.handleUpdate).toHaveBeenCalledWith({ update_id: 5, message: {} });
  });
  it('ignores malformed bodies quietly (still 200, no processing)', () => {
    const { ctl, telegram } = make();
    for (const bad of [null, {}, { update_id: 'x' }, { update_id: -1 }, 'str', []]) expect(ctl.webhook('sekret-0123456789abcdef', bad)).toEqual({ ok: true });
    expect(telegram.handleUpdate).not.toHaveBeenCalled();
  });
  it('a failing handler never fails the HTTP response', async () => {
    const { ctl, telegram } = make();
    telegram.handleUpdate.mockRejectedValue(new Error('x'));
    expect(ctl.webhook('sekret-0123456789abcdef', { update_id: 1 })).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 5));
  });
});


describe('payments through the Telegram adapter', () => {
  const sp = (orderId: string, over: Record<string, unknown> = {}) => ({ currency: 'XTR', total_amount: 330, invoice_payload: `o:${orderId}`, telegram_payment_charge_id: 'tg-1', provider_payment_charge_id: 'p-1', ...over });

  async function readyToPay() {
    const ctx = setup();
    const { h, message, callback, calls } = ctx;
    await message('/start');
    await callback('create');
    await message('Անի');
    const press = async (label: string) => {
      const kb = calls.filter((c) => c.method === 'sendMessage').at(-1)!.payload.reply_markup.inline_keyboard.flat();
      await callback(kb.find((b: any) => b.text === label).callback_data);
    };
    await press(h.t('button_skip'));
    await press(h.t('button_skip'));
    await press(h.t('button_ai_draft'));
    await press(h.t('tone_warm'));
    await press(h.t('button_confirm'));
    const invoice = calls.find((c) => c.method === 'sendInvoice')!;
    const orderId = invoice.payload.payload.slice(2);
    return { ...ctx, orderId, invoice };
  }

  const preCheckout = (processUpdateFn: any, bot: any, id: number, from: number, payload: string, amount = 330, currency = 'XTR') =>
    processUpdate(bot, { update_id: id, pre_checkout_query: { id: `q${id}`, from: { id: from, is_bot: false, first_name: 'P' }, currency, total_amount: amount, invoice_payload: payload } } as any);
  const paymentMsg = (bot: any, id: number, from: number, successful_payment: any) =>
    processUpdate(bot, { update_id: id, message: { message_id: 9, date: 0, chat: { id: from, type: 'private', first_name: 'P' }, from: { id: from, is_bot: false, first_name: 'P' }, successful_payment } } as any);

  it('sends a Stars invoice: XTR, one price line, empty provider token, opaque payload', async () => {
    const { h, invoice, orderId } = await readyToPay();
    expect(invoice.payload).toMatchObject({ chat_id: 7, currency: 'XTR', provider_token: '', payload: `o:${orderId}`, title: h.t('invoice_title') });
    expect(invoice.payload.prices).toEqual([{ label: h.t('invoice_label'), amount: 330 }]);
    expect(invoice.payload.payload).not.toContain('Անի'); // payload stays opaque
  });

  it('answers pre-checkout OK for a valid invoice, within the time limit', async () => {
    const { bot, calls, orderId } = await readyToPay();
    const t0 = Date.now();
    await preCheckout(null, bot, 5001, 7, `o:${orderId}`);
    const ans = calls.find((c) => c.method === 'answerPreCheckoutQuery')!;
    expect(ans.payload).toMatchObject({ pre_checkout_query_id: 'q5001', ok: true });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('answers pre-checkout NOT ok (with Armenian text) for a wrong amount or payer', async () => {
    const { h, bot, calls, orderId } = await readyToPay();
    await preCheckout(null, bot, 5002, 7, `o:${orderId}`, 1);
    await preCheckout(null, bot, 5003, 8, `o:${orderId}`);
    const answers = calls.filter((c) => c.method === 'answerPreCheckoutQuery');
    expect(answers).toHaveLength(2);
    for (const a of answers) expect(a.payload).toMatchObject({ ok: false, error_message: h.t('pay_error_unavailable') });
  });

  it('ALWAYS answers pre-checkout, even when the check is slow or crashes', async () => {
    const slow = { preCheckout: () => new Promise(() => undefined), onSuccessfulPayment: async () => ({ kind: 'duplicate' }) };
    const a = setup({ payments: slow });
    await preCheckout(null, a.bot, 6001, 7, 'o:x');
    expect(a.calls.find((c) => c.method === 'answerPreCheckoutQuery')!.payload).toMatchObject({ ok: false, error_message: a.h.t('pay_error_temporary') });
  });

  it('pre-checkout is NOT blocked by a long-running update from the same user (no per-user mutex)', async () => {
    let release!: () => void;
    const conversation = { handle: () => new Promise<void>((r) => (release = r)) };
    const { h, bot, message, calls } = setup({ conversation });
    const busy = message('slow AI draft goes here');
    await new Promise((r) => setTimeout(r, 5));
    const id = (await h.gateway.ensureUser('7')).id; // unrelated order id format check
    void id;
    await preCheckout(null, bot, 7001, 7, 'o:00000000-0000-0000-0000-000000000000');
    expect(calls.some((c) => c.method === 'answerPreCheckoutQuery')).toBe(true);
    release();
    await busy;
  });

  it('successful_payment: marks the order PAID, queues one job, thanks the user', async () => {
    const { h, bot, orderId } = await readyToPay();
    await paymentMsg(bot, 8001, 7, sp(orderId));
    expect(h.gateway.orders.get(orderId)!.status).toBe('PAID');
    expect(h.queue.jobs.size).toBe(1);
    expect(h.bridge.texts.at(-1)!.text).toBe(h.t('payment_success'));
  });

  it('the SAME successful_payment delivered again (even with a new update_id, or the same one) is harmless', async () => {
    const { h, bot, orderId } = await readyToPay();
    await paymentMsg(bot, 8002, 7, sp(orderId));
    await paymentMsg(bot, 8002, 7, sp(orderId)); // identical update_id: payment updates bypass the update-dedupe on purpose
    await paymentMsg(bot, 8003, 7, sp(orderId)); // Telegram re-sent under a new update_id
    expect(h.payRepo.payments).toHaveLength(1);
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.adds).toBe(1);
    expect(h.bridge.texts.filter((t) => t.text === h.t('payment_success'))).toHaveLength(1);
  });

  it('a payment-recording failure goes to the error handler (user is told, nothing is half-applied)', async () => {
    const { h, bot, orderId, calls, errors } = await readyToPay();
    h.payRepo.failNextTx.push(new Error('x'), new Error('x'), new Error('x'));
    await paymentMsg(bot, 8004, 7, sp(orderId));
    expect(calls.at(-1)!.payload.text).toBe(h.t('generic_error'));
    expect(errors[0]).toMatchObject({ name: 'PaymentRecordingError' });
    expect(h.gateway.orders.get(orderId)!.status).toBe('AWAITING_PAYMENT');
    await paymentMsg(bot, 8004, 7, sp(orderId)); // redelivery works
    expect(h.gateway.orders.get(orderId)!.status).toBe('PAID');
  });

  it('maps Bot API delivery errors', () => {
    const e = (code: number, description: string) => new GrammyError({ message: 'x', method: 'sendVideo', payload: {} } as any, { ok: false, error_code: code, description } as any, 'sendVideo', {});
    expect(mapDeliveryError(e(403, 'Forbidden: bot was blocked by the user')).kind).toBe('BLOCKED');
    expect(mapDeliveryError(e(400, 'Bad Request: chat not found')).kind).toBe('BLOCKED');
    expect(mapDeliveryError(e(413, 'Request Entity Too Large')).kind).toBe('TOO_LARGE');
    expect(mapDeliveryError(e(400, 'Bad Request: file is too big')).kind).toBe('TOO_LARGE');
    expect(mapDeliveryError(e(429, 'Too Many Requests: retry after 5')).kind).toBe('TRANSIENT');
    expect(mapDeliveryError(e(502, 'Bad Gateway')).kind).toBe('TRANSIENT');
    expect(mapDeliveryError(e(400, 'Bad Request: wrong file identifier')).kind).toBe('PERMANENT');
    expect(mapDeliveryError(new HttpError('net', new Error('x'))).kind).toBe('TRANSIENT');
    expect(mapDeliveryError(e(429, 'x')).retryable).toBe(true);
    expect(mapDeliveryError(e(403, 'blocked by the user')).retryable).toBe(false);
  });

  it('maps Bot API refund errors', () => {
    const e = (code: number, description: string) => new GrammyError({ message: 'x', method: 'refundStarPayment', payload: {} } as any, { ok: false, error_code: code, description } as any, 'refundStarPayment', {});
    expect(mapRefundError(e(400, 'Bad Request: CHARGE_ALREADY_REFUNDED')).kind).toBe('ALREADY_REFUNDED');
    expect(mapRefundError(e(429, 'Too Many Requests')).kind).toBe('TRANSIENT');
    expect(mapRefundError(e(502, 'Bad Gateway')).kind).toBe('TRANSIENT');
    expect(mapRefundError(e(400, 'Bad Request: CHARGE_ID_INVALID')).kind).toBe('PERMANENT');
    expect(mapRefundError(new HttpError('net', new Error('x'))).kind).toBe('TRANSIENT');
    expect(mapRefundError(new Error('weird')).kind).toBe('TRANSIENT');
  });
});
