import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CLOCK, Clock, systemClock } from '../common/clock';
import { COUNTER_STORE, CounterStore } from '../common/counter';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import type { Send } from '../conversation/types';
import { I18nService } from '../locales/i18n.service';
import { InvalidTransitionError } from '../orders/order-state-machine';
import { OrderSource, OrderStatus } from '../orders/order-status';
import { PaymentsService } from '../payments/payments.service';
import { TELEGRAM_BRIDGE, TelegramBridge, GENERATION_QUEUE, GenerationQueue, PAYMENTS_REPO, PaymentsRepo, queueJobId } from '../payments/types';
import { AdminAuthService } from './admin-auth.service';
import { AuditService, sanitizeArgs } from './audit.service';
import { ADMIN_REPO, AdminPort, AdminRepo, AuditOutcome } from './types';

export const ADMIN_COMMANDS = ['admin', 'admin_failed', 'admin_order', 'admin_retry', 'admin_refund', 'admin_grant', 'admin_revoke', 'admin_stats'] as const;
const COMMAND_SET: ReadonlySet<string> = new Set(ADMIN_COMMANDS);
const TG_ID = /^\d{1,15}$/;

type Meta = Record<string, string | number | boolean | null>;
interface Result {
  text: string;
  outcome: Extract<AuditOutcome, 'OK' | 'INVALID'>;
  meta?: Meta;
}

const fmt = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')}Z`;

/**
 * Admin tooling. Every command: (1) must come from an allowlisted numeric Telegram id,
 * (2) writes an audit row BEFORE it runs and finishes it afterwards (OK / ERROR / INVALID / DENIED),
 * (3) shows ids, statuses and counts only: never a child's name or any script text.
 */
@Injectable()
export class AdminCommandsService implements AdminPort {
  private readonly log = new Logger(AdminCommandsService.name);

  constructor(
    @Inject(AdminAuthService) private readonly auth: AdminAuthService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ADMIN_REPO) private readonly repo: AdminRepo,
    @Inject(PAYMENTS_REPO) private readonly payRepo: PaymentsRepo,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(GENERATION_QUEUE) private readonly queue: GenerationQueue,
    @Inject(TELEGRAM_BRIDGE) private readonly bridge: TelegramBridge,
    @Inject(COUNTER_STORE) private readonly counters: CounterStore,
    @Inject(I18nService) private readonly i18n: I18nService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
  ) {}

  private t(key: string, params: Record<string, string | number> = {}) {
    return this.i18n.t(`admin.${key}`, params, 'en');
  }

  async handle(actor: { tgUserId: string }, command: string, args: string, send: Send): Promise<boolean> {
    if (!COMMAND_SET.has(command)) return false;

    if (!this.auth.isAdmin(actor.tgUserId)) {
      await this.recordDenied(actor.tgUserId, command);
      return false; // the caller answers like for any unknown command
    }

    const auditId = await this.audit.begin({ actorTgId: actor.tgUserId, action: command, meta: { args: sanitizeArgs(args).join(' ') } });
    try {
      const r = await this.run(command, args.trim(), actor.tgUserId);
      await this.audit.finish(auditId, r.outcome, r.meta);
      await send({ text: r.text });
    } catch (err) {
      this.log.error(`admin command failed (${command}): ${(err as Error).name}`);
      await this.audit.finish(auditId, 'ERROR', { error: (err as Error).name });
      await send({ text: this.t('error') });
    }
    return true;
  }

  /** Non-admin attempts are logged (always) and written to the audit table (at most one row per user per minute). */
  private async recordDenied(tgUserId: string, command: string) {
    this.log.warn(`denied admin command (${command}) from user ${tgUserId}`);
    const minute = Math.floor(this.clock.now().getTime() / 60_000);
    if ((await this.counters.incr(`deny:${tgUserId}:${minute}`, 120)) > 1) return;
    const id = await this.audit.begin({ actorTgId: tgUserId, action: command });
    await this.audit.finish(id, 'DENIED');
  }

  private async run(command: string, args: string, adminId: string): Promise<Result> {
    const parts = args.split(/\s+/).filter(Boolean);
    switch (command) {
      case 'admin':
        return { text: this.t('help'), outcome: 'OK' };
      case 'admin_failed':
        return this.failed(parts);
      case 'admin_order':
        return this.order(parts);
      case 'admin_retry':
        return this.retry(parts);
      case 'admin_refund':
        return this.refund(parts);
      case 'admin_grant':
        return this.grant(parts, adminId);
      case 'admin_revoke':
        return this.revoke(parts);
      default:
        return this.stats();
    }
  }

  private invalid(usageKey: string): Result {
    return { text: this.t(usageKey), outcome: 'INVALID' };
  }

  private async resolve(ref: string): Promise<{ id: string } | { error: string }> {
    const r = await this.repo.resolveOrderId(ref);
    if (r.ok) return { id: r.id };
    return { error: this.t(r.reason === 'ambiguous' ? 'order_ambiguous' : 'order_not_found') };
  }

  // ------------------------------------------------------------- read-only

  private async failed(parts: string[]): Promise<Result> {
    const n = parts[0] === undefined ? 10 : Number(parts[0]);
    if (parts.length > 1 || !Number.isInteger(n) || n < 1 || n > 30) return this.invalid('usage_failed');
    const { orders, refunds } = await this.repo.listFailed(n);
    if (orders.length === 0 && refunds.length === 0) return { text: this.t('failed_none'), outcome: 'OK', meta: { count: 0 } };
    const lines: string[] = [];
    if (orders.length) {
      lines.push(this.t('failed_header'));
      for (const o of orders) lines.push(this.t('failed_row', { id: o.orderId.slice(0, 8), source: o.source, attempts: o.attempts, error: o.lastErrorCode ?? '-', when: fmt(o.updatedAt) }));
    }
    if (refunds.length) {
      lines.push(this.t('refund_failed_header'));
      for (const r of refunds) lines.push(this.t('refund_failed_row', { id: r.orderId.slice(0, 8), reason: r.refundReason ?? '-', attempts: r.attempts, error: r.lastRefundError ?? '-' }));
    }
    return { text: lines.join('\n'), outcome: 'OK', meta: { failed: orders.length, refundsNeedingAttention: refunds.length } };
  }

  private async order(parts: string[]): Promise<Result> {
    if (parts.length !== 1) return this.invalid('usage_order');
    const r = await this.resolve(parts[0]);
    if ('error' in r) return { text: r.error, outcome: 'INVALID' };
    const o = await this.repo.describeOrder(r.id);
    if (!o) return { text: this.t('order_not_found'), outcome: 'INVALID' };
    const lines = [
      this.t('order_header', { id: o.id, status: o.status, source: o.source, stars: o.priceStars, created: fmt(o.createdAt), regens: o.regenerations }),
      o.job ? this.t('order_job', { status: o.job.status, attempts: o.job.attempts, run: o.job.runNumber, error: o.job.lastErrorCode ?? '-' }) : this.t('order_no_job'),
      ...o.payments.map((p) => this.t('order_payment', { status: p.status, stars: p.amountStars, reason: p.refundReason ?? '-' })),
      this.t('order_events_header'),
      ...o.events.map((e) => this.t('order_event', { when: fmt(e.at), from: e.from ?? '-', to: e.to, actor: e.actorType, reason: e.reason ? `, ${e.reason}` : '' })),
    ];
    return { text: lines.join('\n'), outcome: 'OK', meta: { orderId: o.id } };
  }

  private async stats(): Promise<Result> {
    const since = new Date(this.clock.now().getTime() - 24 * 3600_000);
    const s = await this.repo.stats(since);
    const byStatus = Object.entries(s.ordersByStatus).map(([k, v]) => `${k} ${v}`).join(', ') || '-';
    return {
      text: this.t('stats', { since: fmt(since), created: s.created, byStatus, accepted: s.acceptedPayments, stars: s.starsAccepted, refunded: s.refunded, refundOpen: s.refundOpen, comped: s.compOrders, credit: s.creditOrders, credits: s.creditsOutstanding }),
      outcome: 'OK',
    };
  }

  // ------------------------------------------------------------- mutations

  private async retry(parts: string[]): Promise<Result> {
    if (parts.length !== 1) return this.invalid('usage_retry');
    const r = await this.resolve(parts[0]);
    if ('error' in r) return { text: r.error, outcome: 'INVALID' };
    const orderId = r.id;
    const meta: Meta = { orderId };

    const res = await this.payRepo.tx(async (tx) => {
      const order = await tx.lockOrder(orderId);
      if (!order) return { ok: false as const, text: this.t('order_not_found') };
      if (order.status !== OrderStatus.FAILED) return { ok: false as const, text: this.t('retry_not_failed', { status: order.status }) };
      const job = await tx.requeueJob(orderId);
      if (!job) return { ok: false as const, text: this.t('retry_no_job') };
      await tx.transition(orderId, OrderStatus.GENERATING, 'admin_retry');
      return { ok: true as const, jobId: job.id, run: job.runNumber };
    });
    if (!res.ok) return { text: res.text, outcome: 'INVALID', meta };

    await this.queue.enqueue({ jobId: queueJobId(res.jobId, res.run), orderId }).catch(() => {
      this.log.error(`could not enqueue retried job (order=${orderId}); sweeper will retry`);
    });
    return { text: this.t('retry_ok', { id: orderId.slice(0, 8), run: res.run }), outcome: 'OK', meta: { ...meta, run: res.run } };
  }

  private async refund(parts: string[]): Promise<Result> {
    if (parts.length !== 1) return this.invalid('usage_refund');
    const r = await this.resolve(parts[0]);
    if ('error' in r) return { text: r.error, outcome: 'INVALID' };
    const orderId = r.id;
    const short = orderId.slice(0, 8);
    const order = await this.payRepo.readOrder(orderId);
    if (!order) return { text: this.t('order_not_found'), outcome: 'INVALID' };
    const meta: Meta = { orderId, source: order.source };

    if (order.source === OrderSource.ADMIN_COMP) return { text: this.t('refund_comped', { id: short }), outcome: 'OK', meta };

    if (order.source === OrderSource.CREDIT) {
      try {
        await this.payRepo.tx(async (tx) => {
          const o = await tx.lockOrder(orderId);
          if (!o) throw new InvalidTransitionError(OrderStatus.DRAFT, OrderStatus.REFUNDED, 'missing');
          await tx.transition(orderId, OrderStatus.REFUND_PENDING, 'admin_refund_credit');
          if (o.creditGrantId) await tx.restoreCredit(o.creditGrantId);
          await tx.transition(orderId, OrderStatus.REFUNDED, 'credit_restored');
        });
      } catch (err) {
        if (err instanceof InvalidTransitionError) return { text: this.t('refund_not_possible', { id: short, reason: `order is ${order.status}` }), outcome: 'INVALID', meta };
        throw err;
      }
      return { text: this.t('refund_credit_ok', { id: short }), outcome: 'OK', meta };
    }

    const result = await this.payments.refundOrder(orderId);
    if (!result.ok) return { text: this.t('refund_not_possible', { id: short, reason: result.reason }), outcome: 'INVALID', meta };
    const after = await this.payRepo.readOrder(orderId);
    return { text: this.t(after?.status === OrderStatus.REFUNDED ? 'refund_ok' : 'refund_pending', { id: short }), outcome: 'OK', meta };
  }

  private async grant(parts: string[], adminId: string): Promise<Result> {
    const n = Number(parts[1]);
    if (parts.length !== 2 || !TG_ID.test(parts[0]) || !Number.isInteger(n) || n < 1 || n > 100) return this.invalid('usage_grant');
    const { balance } = await this.repo.grantCredits(adminId, parts[0], n);
    // Best effort: the user may never have started the bot.
    await this.bridge.sendText(parts[0], this.i18n.t('credit_granted', { n }, this.cfg.DEFAULT_LOCALE));
    return { text: this.t('grant_ok', { n, user: parts[0], balance }), outcome: 'OK', meta: { targetUser: parts[0], granted: n, balance } };
  }

  private async revoke(parts: string[]): Promise<Result> {
    if (parts.length !== 1 || !TG_ID.test(parts[0])) return this.invalid('usage_revoke');
    const { revoked } = await this.repo.revokeCredits(parts[0]);
    return {
      text: this.t(revoked > 0 ? 'revoke_ok' : 'revoke_none', { n: revoked, user: parts[0] }),
      outcome: 'OK',
      meta: { targetUser: parts[0], revoked },
    };
  }
}
