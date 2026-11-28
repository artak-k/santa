import { Inject, Injectable, Optional } from '@nestjs/common';
import { CLOCK, Clock, systemClock } from '../common/clock';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { SCRIPT_PROVIDER, ScriptProvider, Tone } from '../generation/providers/script.provider';
import { TTS_PROVIDER, TtsProvider } from '../generation/providers/tts.provider';
import { I18nService } from '../locales/i18n.service';
import { OrderStatus } from '../orders/order-status';
import { PAYMENT_PORT, PaymentPort } from '../payments/types';
import { DATA_ERASER, DataEraser } from '../privacy/types';
import { ADMIN_PORT, AdminPort, ENTITLEMENT_PORT, EntitlementPort } from '../admin/types';
import { moderateRules } from './moderation';
import {
  Actor, Button, CONVERSATION_REPO, ConversationRepo, ConversationState, COUNTER_STORE, CounterStore,
  Incoming, ORDER_GATEWAY, OrderGateway, OrderRecord, Send, Step,
} from './types';
import {
  MIN_SCRIPT_CHARS, sanitizeText, validateName, validatePronunciation, validateScriptText,
} from './validation';

const TONES: readonly Tone[] = ['warm', 'funny', 'encouraging'];
const ACTION_STEPS: Record<string, readonly Step[]> = {
  resume: [Step.RESUME_CHOICE],
  new: [Step.RESUME_CHOICE],
  name_ok: [Step.AWAIT_NAME_CONFIRM],
  name_fix: [Step.AWAIT_NAME_CONFIRM],
  skip_pron: [Step.AWAIT_PRONUNCIATION],
  skip_details: [Step.AWAIT_DETAILS],
  write_own: [Step.CHOOSE_MODE],
  ai_draft: [Step.CHOOSE_MODE],
  tone_warm: [Step.CHOOSE_TONE],
  tone_funny: [Step.CHOOSE_TONE],
  tone_encouraging: [Step.CHOOSE_TONE],
  confirm: [Step.REVIEW],
  regen: [Step.REVIEW],
  preview: [Step.REVIEW],
  edit: [Step.REVIEW, Step.AWAITING_PAYMENT],
};
const OPEN_STATUSES: readonly OrderStatus[] = [OrderStatus.DRAFT, OrderStatus.SCRIPT_REVIEW, OrderStatus.AWAITING_PAYMENT];

/** The name as it should be SPOKEN: the pronunciation respelling if the user gave one. */
export const spokenName = (o: OrderRecord) => o.pronunciation || o.childName || '';

/**
 * The guided conversation. Transport-agnostic: takes events, emits replies through `send`.
 * Conversation state is persisted (ConversationRepo), so users can resume after restarts.
 * Slow work (AI drafting, TTS preview) is awaited here but runs inside the async update
 * handler, never inside the webhook HTTP response.
 */
@Injectable()
export class ConversationService {
  constructor(
    @Inject(ORDER_GATEWAY) private readonly orders: OrderGateway,
    @Inject(CONVERSATION_REPO) private readonly repo: ConversationRepo,
    @Inject(COUNTER_STORE) private readonly counters: CounterStore,
    @Inject(SCRIPT_PROVIDER) private readonly script: ScriptProvider,
    @Inject(TTS_PROVIDER) private readonly tts: TtsProvider,
    @Inject(I18nService) private readonly i18n: I18nService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(PAYMENT_PORT) private readonly payments: PaymentPort,
    @Inject(ADMIN_PORT) private readonly admin: AdminPort,
    @Inject(ENTITLEMENT_PORT) private readonly entitlements: EntitlementPort,
    @Inject(DATA_ERASER) private readonly eraser: DataEraser,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
  ) {}

  private t(key: string, params: Record<string, string | number> = {}) {
    return this.i18n.t(key, params, this.cfg.DEFAULT_LOCALE);
  }

  private cb(action: string, orderId?: string | null): string {
    return orderId ? `${action}|${orderId}` : action;
  }

  async handle(actor: Actor, ev: Incoming, send: Send): Promise<void> {
    const user = await this.orders.ensureUser(actor.tgUserId);

    const window = Math.floor(Date.now() / 1000 / this.cfg.RATE_LIMIT_WINDOW_SECONDS);
    const hits = await this.counters.incr(`rl:${actor.tgUserId}:${window}`, this.cfg.RATE_LIMIT_WINDOW_SECONDS * 2);
    if (hits > this.cfg.RATE_LIMIT_MAX) {
      if (hits === this.cfg.RATE_LIMIT_MAX + 1) await send({ text: this.t('rate_limited') });
      return;
    }

    switch (ev.kind) {
      case 'command':
        return this.onCommand(user.id, actor.tgUserId, ev.command, ev.args ?? '', send);
      case 'callback':
        return this.onCallback(user.id, actor.tgUserId, ev.data, send);
      case 'text':
        return this.onText(user.id, ev.text, send);
      default:
        return this.onUnknown(user.id, send);
    }
  }

  // ---------------------------------------------------------------- commands

  private async onCommand(userId: string, tgUserId: string, command: string, args: string, send: Send) {
    switch (command) {
      case 'start':
        return this.onStart(userId, send);
      case 'help':
        return send({ text: this.t('help') });
      case 'myid':
        // Shows the caller their OWN numeric id (needed for ADMIN_TELEGRAM_IDS). Same answer for everyone.
        return send({ text: this.t('myid', { id: tgUserId }) });
      case 'terms':
        return send({ text: this.t('terms', { days: this.cfg.ORDER_TEXT_RETENTION_DAYS, media_days: this.cfg.MEDIA_RETENTION_DAYS }) });
      case 'paysupport': {
        const id = await this.orders.latestOrderId(userId);
        return send({ text: this.t('paysupport', { order_id: id ?? '—', hours: this.cfg.SUPPORT_RESPONSE_HOURS }) });
      }
      case 'cancel':
        return this.onCancel(userId, send);
      case 'deleteme':
        await this.repo.save(userId, { step: Step.CONFIRM_DELETE, orderId: null, data: {} });
        return send({
          text: this.t('deleteme_confirm'),
          buttons: [[{ text: this.t('button_yes'), data: 'del_yes' }, { text: this.t('button_no'), data: 'del_no' }]],
        });
      default:
        // Admin commands: handled only for allowlisted ids. For everyone else the answer is identical
        // to any unknown command, so non-admins learn nothing about them.
        if (command.startsWith('admin') && (await this.admin.handle({ tgUserId }, command, args, send))) return;
        return send({ text: this.t('help') });
    }
  }

  private async onStart(userId: string, send: Send) {
    const open = await this.orders.findOpenOrder(userId);
    if (open) return this.offerResume(userId, open, send);
    await this.repo.clear(userId);
    return this.sendWelcome(send);
  }

  private sendWelcome(send: Send) {
    return send({ text: this.t('start.text'), buttons: [[{ text: this.t('start.button_create'), data: 'create' }]] });
  }

  private async offerResume(userId: string, open: OrderRecord, send: Send) {
    const prev = await this.repo.get(userId);
    const resumable = prev && prev.orderId === open.id && ![Step.IDLE, Step.RESUME_CHOICE, Step.CONFIRM_DELETE].includes(prev.step as never);
    const data = resumable ? { resumeStep: prev.step, candidate: prev.data.candidate } : {};
    await this.repo.save(userId, { step: Step.RESUME_CHOICE, orderId: open.id, data });
    return send({
      text: this.t('resume_prompt'),
      buttons: [[
        { text: this.t('button_resume'), data: this.cb('resume', open.id) },
        { text: this.t('button_new'), data: this.cb('new', open.id) },
      ]],
    });
  }

  private async onCancel(userId: string, send: Send) {
    const open = await this.orders.findOpenOrder(userId);
    if (!open) {
      await this.repo.clear(userId);
      return send({ text: this.t('nothing_to_cancel') });
    }
    await this.orders.transition(open.id, OrderStatus.CANCELLED, 'user_cancel');
    await this.repo.clear(userId);
    return send({ text: this.t('cancelled') });
  }

  // --------------------------------------------------------------- callbacks

  private async onCallback(userId: string, tgUserId: string, data: string, send: Send) {
    const [action, orderId] = data.split('|');

    if (action === 'refund') {
      const o = orderId ? await this.orders.get(orderId) : null;
      if (!o || o.userId !== userId) return send({ text: this.t('stale_button') });
      const result = await this.payments.refundByUser(o.id, tgUserId);
      return send({ text: this.t({ refunded: 'refund_done', pending: 'refund_failed_user', not_available: 'refund_not_available' }[result]) });
    }

    if (action === 'del_yes' || action === 'del_no') {
      const st = await this.repo.get(userId);
      if (st?.step !== Step.CONFIRM_DELETE) return send({ text: this.t('stale_button') });
      if (action === 'del_no') {
        await this.repo.clear(userId);
        return send({ text: this.t('cancelled') });
      }
      const { deferred } = await this.eraser.eraseUser(userId);
      await send({ text: this.t('deleteme_done') });
      if (deferred > 0) await send({ text: this.t('deleteme_deferred') });
      return;
    }

    if (action === 'create') {
      const open = await this.orders.findOpenOrder(userId);
      if (open) return this.offerResume(userId, open, send);
      const order = await this.orders.createDraft(userId, this.cfg.PRICE_STARS);
      return this.goTo(userId, Step.AWAIT_NAME, order, send);
    }

    const allowed = ACTION_STEPS[action];
    const state = await this.repo.get(userId);
    const order = orderId ? await this.orders.get(orderId) : null;
    // Out-of-order / stale buttons: must match the current order AND the current step.
    if (!allowed || !state || !order || order.userId !== userId || state.orderId !== order.id || !allowed.includes(state.step) || !OPEN_STATUSES.includes(order.status)) {
      return send({ text: this.t('stale_button') });
    }

    switch (action) {
      case 'resume':
        return this.resume(userId, state, order, send);
      case 'new':
        await this.orders.transition(order.id, OrderStatus.CANCELLED, 'user_restart');
        return this.goTo(userId, Step.AWAIT_NAME, await this.orders.createDraft(userId, this.cfg.PRICE_STARS), send);
      case 'name_ok': {
        const o = await this.orders.update(order.id, { childName: state.data.candidate ?? null });
        return this.goTo(userId, Step.AWAIT_PRONUNCIATION, o, send);
      }
      case 'name_fix':
        return this.goTo(userId, Step.AWAIT_NAME, order, send);
      case 'skip_pron':
        return this.goTo(userId, Step.AWAIT_DETAILS, order, send);
      case 'skip_details':
        return this.goTo(userId, Step.CHOOSE_MODE, order, send);
      case 'write_own':
        return this.goTo(userId, Step.AWAIT_OWN_SCRIPT, order, send);
      case 'ai_draft':
        return this.goTo(userId, Step.CHOOSE_TONE, order, send);
      case 'tone_warm':
      case 'tone_funny':
      case 'tone_encouraging': {
        const o = await this.orders.update(order.id, { tone: action.slice(5) });
        return this.draft(userId, o, send);
      }
      case 'confirm':
        return this.confirm(userId, tgUserId, order, send);
      case 'edit':
        if (order.status === OrderStatus.AWAITING_PAYMENT) await this.orders.transition(order.id, OrderStatus.SCRIPT_REVIEW, 'edit_before_payment');
        return this.goTo(userId, Step.AWAIT_EDIT, order, send);
      case 'regen':
        return this.regenerate(userId, order, send);
      case 'preview':
        return this.preview(userId, order, send);
      default:
        return send({ text: this.t('stale_button') });
    }
  }

  private async resume(userId: string, state: ConversationState, order: OrderRecord, send: Send) {
    const saved = state.data.resumeStep;
    const consistent =
      saved &&
      (saved !== Step.REVIEW && saved !== Step.AWAIT_EDIT ? true : !!order.script) &&
      (saved !== Step.AWAIT_NAME_CONFIRM || !!state.data.candidate) &&
      (saved === Step.AWAITING_PAYMENT) === (order.status === OrderStatus.AWAITING_PAYMENT);
    let step: Step;
    if (consistent && saved) step = saved;
    else if (order.status === OrderStatus.AWAITING_PAYMENT) step = Step.AWAITING_PAYMENT;
    else if (order.script) step = Step.REVIEW;
    else if (!order.childName) step = Step.AWAIT_NAME;
    else step = Step.CHOOSE_MODE;
    return this.goTo(userId, step, order, send, step === Step.AWAIT_NAME_CONFIRM ? { candidate: state.data.candidate } : {});
  }

  private async confirm(userId: string, tgUserId: string, order: OrderRecord, send: Send) {
    if (!order.script) return send({ text: this.t('stale_button') });

    // Free generation (admin allowlist or granted credits): no invoice, no payment record.
    const free = await this.entitlements.startFreeOrder({ orderId: order.id, tgUserId });
    if (free.started) {
      await this.repo.clear(userId);
      await send({ text: free.source === 'ADMIN_COMP' ? this.t('admin_free_notice') : this.t('credit_used', { left: free.creditsLeft ?? 0 }) });
      return send({ text: this.t('free_started') });
    }
    if (free.reason === 'DAILY_CAP') return send({ text: this.t('admin_cap_reached') });
    if (free.reason === 'ORDER_STATE') return send({ text: this.t('stale_button') });

    // Everyone else pays with Telegram Stars.
    await this.orders.transition(order.id, OrderStatus.AWAITING_PAYMENT, 'script_confirmed');
    return this.goTo(userId, Step.AWAITING_PAYMENT, { ...order, status: OrderStatus.AWAITING_PAYMENT }, send);
  }

  private async regenerate(userId: string, order: OrderRecord, send: Send) {
    if (order.regenerations >= this.cfg.MAX_REGENERATIONS) return send({ text: this.t('button_regenerate_limit') });
    if (!order.tone) return this.goTo(userId, Step.CHOOSE_TONE, order, send);
    const o = await this.orders.update(order.id, { regenerations: order.regenerations + 1 });
    return this.draft(userId, o, send);
  }

  private async preview(userId: string, order: OrderRecord, send: Send) {
    const key = `preview:${userId}:${new Date().toISOString().slice(0, 10)}`;
    if ((await this.counters.get(key)) >= this.cfg.PREVIEW_DAILY_CAP) return send({ text: this.t('preview_limit') });
    try {
      const res = await this.tts.synthesize({ text: this.t('preview_text', { name: spokenName(order) }) });
      await this.counters.incr(key, 60 * 60 * 26);
      const ext = res.mimeType === 'audio/mpeg' ? 'mp3' : 'wav';
      await send({ text: this.t('button_preview_audio'), audio: { data: res.audio, mimeType: res.mimeType, filename: `preview.${ext}` } });
    } catch {
      await send({ text: this.t('preview_failed') });
    }
  }

  // -------------------------------------------------------------------- text

  private async onText(userId: string, raw: string, send: Send) {
    const state = await this.repo.get(userId);
    const order = state?.orderId ? await this.orders.get(state.orderId) : null;
    if (!state || state.step === Step.IDLE || !order || !OPEN_STATUSES.includes(order.status)) {
      return this.onStart(userId, send);
    }

    switch (state.step) {
      case Step.AWAIT_NAME:
        return this.onName(userId, order, raw, send);
      case Step.AWAIT_PRONUNCIATION: {
        const p = validatePronunciation(raw);
        if (!p.ok) return send({ text: this.t('pron_invalid') });
        return this.goTo(userId, Step.AWAIT_DETAILS, await this.orders.update(order.id, { pronunciation: p.text }), send);
      }
      case Step.AWAIT_DETAILS: {
        const text = sanitizeText(raw);
        if (!text) return send({ text: this.t('ask_details') });
        if (text.length > this.cfg.DETAILS_MAX_CHARS) return send({ text: this.t('details_too_long', { max: this.cfg.DETAILS_MAX_CHARS }) });
        if (!(await this.safe(text))) return send({ text: this.t('text_rejected') });
        return this.goTo(userId, Step.CHOOSE_MODE, await this.orders.update(order.id, { details: text }), send);
      }
      case Step.AWAIT_OWN_SCRIPT:
      case Step.AWAIT_EDIT:
        return this.onOwnScript(userId, order, raw, send);
      default:
        await send({ text: this.t('unknown_input') });
        return this.promptStep(userId, state, order, send);
    }
  }

  private async onName(userId: string, order: OrderRecord, raw: string, send: Send) {
    const v = validateName(raw);
    if (!v.ok || !moderateRules(v.name).allowed) return send({ text: this.t('name_invalid') });
    if (v.script === 'armenian') {
      return this.goTo(userId, Step.AWAIT_PRONUNCIATION, await this.orders.update(order.id, { childName: v.name }), send);
    }
    // Latin/Cyrillic: transliterate, then ALWAYS show the result for confirmation.
    try {
      const { armenian } = await this.script.transliterateName(v.name);
      const a = validateName(armenian);
      if (!a.ok || a.script !== 'armenian') return send({ text: this.t('name_need_armenian') });
      await this.repo.save(userId, { step: Step.AWAIT_NAME_CONFIRM, orderId: order.id, data: { candidate: a.name } });
      return this.promptStep(userId, { step: Step.AWAIT_NAME_CONFIRM, orderId: order.id, data: { candidate: a.name } }, order, send);
    } catch {
      return send({ text: this.t('name_need_armenian') });
    }
  }

  private async onOwnScript(userId: string, order: OrderRecord, raw: string, send: Send) {
    const v = validateScriptText(raw, this.cfg.MAX_SCRIPT_CHARS);
    if (!v.ok) {
      const key = { TOO_SHORT: () => this.t('script_too_short', { min: MIN_SCRIPT_CHARS }), TOO_LONG: () => this.t('script_too_long', { len: v.length, max: this.cfg.MAX_SCRIPT_CHARS }), NOT_ARMENIAN: () => this.t('script_not_armenian') }[v.reason];
      return send({ text: key() });
    }
    if (!(await this.safe(v.text))) return send({ text: this.t('text_rejected') });
    return this.saveScript(userId, order, v.text, send);
  }

  private async onUnknown(userId: string, send: Send) {
    const state = await this.repo.get(userId);
    const order = state?.orderId ? await this.orders.get(state.orderId) : null;
    await send({ text: this.t('unknown_input') });
    if (state && order && OPEN_STATUSES.includes(order.status)) return this.promptStep(userId, state, order, send);
  }

  // ------------------------------------------------------------------ drafts

  private async draft(userId: string, order: OrderRecord, send: Send) {
    await send({ text: this.t('generating_draft') });
    const retry: Button[][] = [[
      { text: this.t('button_ai_draft'), data: this.cb('ai_draft', order.id) },
      { text: this.t('button_write_own'), data: this.cb('write_own', order.id) },
    ]];
    try {
      const res = await this.script.draftScript({
        childName: spokenName(order),
        details: order.details ?? undefined,
        tone: TONES.includes(order.tone as Tone) ? (order.tone as Tone) : 'warm',
        maxChars: this.cfg.MAX_SCRIPT_CHARS,
        targetWords: this.cfg.TARGET_WORDS,
      });
      if (!res.script || res.warnings.includes('UNSAFE_INPUT') || !moderateRules(res.script).allowed) {
        await this.repo.save(userId, { step: Step.CHOOSE_MODE, orderId: order.id, data: {} });
        return send({ text: this.t('text_rejected'), buttons: retry });
      }
      if (res.warnings.includes('TOO_LONG_TRIMMED')) await send({ text: this.t('draft_trimmed') });
      if (res.warnings.includes('WESTERN_MARKERS')) await send({ text: this.t('draft_review_needed') });
      return this.saveScript(userId, order, res.script, send);
    } catch {
      await this.repo.save(userId, { step: Step.CHOOSE_MODE, orderId: order.id, data: {} });
      return send({ text: this.t('draft_failed'), buttons: retry });
    }
  }

  private async saveScript(userId: string, order: OrderRecord, script: string, send: Send) {
    const updated = await this.orders.update(order.id, { script });
    if (order.status === OrderStatus.DRAFT) await this.orders.transition(order.id, OrderStatus.SCRIPT_REVIEW, 'script_ready');
    return this.goTo(userId, Step.REVIEW, { ...updated, status: OrderStatus.SCRIPT_REVIEW }, send);
  }

  /** Rule-based checks first (cheap, deterministic), then semantic moderation. */
  private async safe(text: string): Promise<boolean> {
    if (!moderateRules(text).allowed) return false;
    return (await this.script.moderate(text)).allowed;
  }

  // ---------------------------------------------------------------- prompts

  private async goTo(userId: string, step: Step, order: OrderRecord, send: Send, data: ConversationState['data'] = {}) {
    const state: ConversationState = { step, orderId: order.id, data };
    await this.repo.save(userId, state);
    return this.promptStep(userId, state, order, send);
  }

  private async promptStep(_userId: string, state: ConversationState, order: OrderRecord, send: Send) {
    const id = order.id;
    const b = (text: string, action: string): Button => ({ text, data: this.cb(action, id) });
    switch (state.step) {
      case Step.AWAIT_NAME:
        return send({ text: this.t('ask_name') });
      case Step.AWAIT_NAME_CONFIRM:
        return send({ text: this.t('name_confirm', { name: state.data.candidate ?? '' }), buttons: [[b(this.t('button_name_ok'), 'name_ok'), b(this.t('button_name_fix'), 'name_fix')]] });
      case Step.AWAIT_PRONUNCIATION:
        return send({ text: this.t('ask_pronunciation'), buttons: [[b(this.t('button_skip'), 'skip_pron')]] });
      case Step.AWAIT_DETAILS:
        return send({ text: this.t('ask_details'), buttons: [[b(this.t('button_skip'), 'skip_details')]] });
      case Step.CHOOSE_MODE:
        return send({ text: this.t('choose_mode'), buttons: [[b(this.t('button_write_own'), 'write_own'), b(this.t('button_ai_draft'), 'ai_draft')]] });
      case Step.AWAIT_OWN_SCRIPT:
        return send({ text: this.t('write_own_prompt', { max_chars: this.cfg.MAX_SCRIPT_CHARS }) });
      case Step.CHOOSE_TONE:
        return send({ text: this.t('choose_tone'), buttons: [[b(this.t('tone_warm'), 'tone_warm'), b(this.t('tone_funny'), 'tone_funny'), b(this.t('tone_encouraging'), 'tone_encouraging')]] });
      case Step.REVIEW:
        return send({
          text: this.t('review', { script: order.script ?? '' }),
          buttons: [
            [b(this.t('button_confirm'), 'confirm')],
            [b(this.t('button_edit'), 'edit'), b(this.t('button_regenerate'), 'regen')],
            [b(this.t('button_preview_audio'), 'preview')],
          ],
        });
      case Step.AWAIT_EDIT:
        return send({ text: this.t('edit_prompt') });
      case Step.AWAITING_PAYMENT: {
        await send({ text: this.t('price_notice', { stars: order.priceStars, minutes: this.cfg.READY_ESTIMATE_MINUTES }), buttons: [[b(this.t('button_edit'), 'edit')]] });
        // Stamp the invoice time (the payment TTL counts from here), then send the Stars invoice.
        const sent = await this.orders.update(order.id, { invoiceSentAt: this.clock.now() });
        const invoice = this.payments.buildInvoice(sent);
        return send({ text: invoice.title, invoice });
      }
      default:
        return this.sendWelcome(send);
    }
  }
}
