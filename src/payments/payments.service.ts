import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CLOCK, Clock, systemClock } from '../common/clock';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { I18nService } from '../locales/i18n.service';
import { InvalidTransitionError } from '../orders/order-state-machine';
import { OrderStatus } from '../orders/order-status';
import {
  GENERATION_QUEUE, GenerationQueue, InvoiceData, queueJobId, ORDER_LEVEL_REFUND_REASONS, PAYMENTS_REPO, PaymentOutcome, PaymentPort,
  PaymentRecord, PaymentsRepo, PreCheckoutResult, RefundError, TELEGRAM_BRIDGE, TelegramBridge, UniqueViolationError,
} from './types';

export const PAYMENTS_SLEEP = 'PAYMENTS_SLEEP';
export type Sleep = (ms: number) => Promise<void>;

export interface SuccessfulPaymentInput {
  tgUserId: string;
  payload: string;
  currency: string;
  totalAmount: number;
  chargeId: string;
  providerChargeId?: string;
}

export class PaymentRecordingError extends Error {
  constructor() {
    super('Could not record a successful payment');
    this.name = 'PaymentRecordingError';
  }
}

const PAYLOAD_RE = /^o:([0-9a-fA-F-]{36})$/;
const PAID_STATES: readonly OrderStatus[] = [OrderStatus.PAID, OrderStatus.GENERATING, OrderStatus.READY];
const DB_RETRY_DELAYS_MS = [250, 1000];

/**
 * Telegram Stars payments.
 *
 * Idempotency rests on three things: (1) UNIQUE telegram_payment_charge_id, (2) the order row
 * lock (SELECT ... FOR UPDATE) that serializes concurrent deliveries, (3) the order state machine
 * (only AWAITING_PAYMENT -> PAID grants access, and it can happen once).
 */
@Injectable()
export class PaymentsService implements PaymentPort {
  private readonly log = new Logger(PaymentsService.name);
  constructor(
    @Inject(PAYMENTS_REPO) private readonly repo: PaymentsRepo,
    @Inject(TELEGRAM_BRIDGE) private readonly bridge: TelegramBridge,
    @Inject(GENERATION_QUEUE) private readonly queue: GenerationQueue,
    @Inject(I18nService) private readonly i18n: I18nService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
    @Optional() @Inject(PAYMENTS_SLEEP) private readonly sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private t(key: string, params: Record<string, string | number> = {}) {
    return this.i18n.t(key, params, this.cfg.DEFAULT_LOCALE);
  }

  // ----------------------------------------------------------------- invoices

  buildInvoice(order: { id: string; priceStars: number; childName: string | null }): InvoiceData {
    return {
      title: this.t('invoice_title'),
      description: this.t('invoice_description', { name: order.childName ?? '' }).slice(0, 255),
      payload: `o:${order.id}`, // opaque: order id only
      priceStars: order.priceStars,
      label: this.t('invoice_label'),
    };
  }

  private parsePayload(payload: string): string | null {
    return PAYLOAD_RE.exec(payload)?.[1] ?? null;
  }

  // ------------------------------------------------------------- pre-checkout

  /** Must answer fast: one indexed read, no other I/O. NEVER throws (the caller must always answer Telegram). */
  async preCheckout(input: { tgUserId: string; payload: string; currency: string; totalAmount: number }): Promise<PreCheckoutResult> {
    const fail = (key: string): PreCheckoutResult => ({ ok: false, error: this.t(key) });
    try {
      const orderId = this.parsePayload(input.payload);
      if (!orderId) return fail('pay_error_unavailable');
      const order = await this.repo.readOrder(orderId);
      if (!order || order.userTgId !== input.tgUserId) return fail('pay_error_unavailable');
      if (input.currency !== 'XTR' || input.totalAmount !== order.priceStars || order.source !== 'PAID') return fail('pay_error_unavailable');
      if (PAID_STATES.includes(order.status)) return fail('pay_error_already_paid');
      if (order.status === OrderStatus.EXPIRED) return fail('pay_error_expired');
      if (order.status !== OrderStatus.AWAITING_PAYMENT) return fail('pay_error_unavailable');
      const ttlMs = this.cfg.INVOICE_TTL_MINUTES * 60_000;
      if (order.invoiceSentAt && this.clock.now().getTime() - order.invoiceSentAt.getTime() > ttlMs) return fail('pay_error_expired');
      return { ok: true };
    } catch {
      return fail('pay_error_temporary');
    }
  }

  // ------------------------------------------------------ successful payment

  async onSuccessfulPayment(input: SuccessfulPaymentInput): Promise<PaymentOutcome> {
    const orderId = this.parsePayload(input.payload);

    let outcome: PaymentOutcome;
    try {
      outcome = await this.withDbRetry(() => this.recordPayment(orderId, input));
    } catch (err) {
      if (err instanceof UniqueViolationError) return { kind: 'duplicate' }; // lost a race with an identical delivery
      // Money has been taken but we could not record it. This is the one failure that needs a human.
      await this.bridge.alertAdmins(`PAYMENT NOT RECORDED. order=${orderId ?? 'unknown'} charge=${input.chargeId} stars=${input.totalAmount}. Reconcile with getStarTransactions.`);
      this.log.error(`payment not recorded (order=${orderId ?? 'unknown'}, charge=${input.chargeId})`);
      throw new PaymentRecordingError();
    }

    await this.afterCommit(outcome, input);
    return outcome;
  }

  /** One DB transaction. Everything that decides what a payment means happens here, under the order lock. */
  private async recordPayment(orderId: string | null, input: SuccessfulPaymentInput): Promise<PaymentOutcome> {
    return this.repo.tx(async (tx) => {
      const order = orderId ? await tx.lockOrder(orderId) : null;
      if (await tx.findPaymentByCharge(input.chargeId)) return { kind: 'duplicate' } as const;
      if (!order) return { kind: 'orphan' } as const;

      const base = {
        orderId: order.id,
        chargeId: input.chargeId,
        providerChargeId: input.providerChargeId,
        payerTgId: input.tgUserId,
        amountStars: input.totalAmount,
        currency: input.currency,
      };
      const refund = async (reason: string, orderToRefund = false) => {
        const p = await tx.createPayment({ ...base, status: 'REFUND_PENDING', refundReason: reason });
        if (orderToRefund) await tx.transition(order.id, OrderStatus.REFUND_PENDING, reason);
        return { kind: 'refund', orderId: order.id, paymentId: p.id, reason } as const;
      };

      const mismatch = input.currency !== 'XTR' || input.totalAmount !== order.priceStars || input.tgUserId !== order.userTgId;
      if (mismatch) return refund('amount_mismatch');

      switch (order.status) {
        case OrderStatus.AWAITING_PAYMENT: {
          const p = await tx.createPayment({ ...base, status: 'ACCEPTED' });
          await tx.transition(order.id, OrderStatus.PAID, 'payment_received');
          const job = await tx.ensureJob(order.id);
          return { kind: 'paid', orderId: order.id, paymentId: p.id, jobId: job.id } as const;
        }
        case OrderStatus.CANCELLED:
        case OrderStatus.EXPIRED:
          return refund('late_payment', true);
        default:
          // Already paid (second charge), or any other state: the order is untouched, the extra charge is refunded.
          return refund(PAID_STATES.includes(order.status) ? 'duplicate_charge' : 'unexpected_state');
      }
    });
  }

  private async afterCommit(outcome: PaymentOutcome, input: SuccessfulPaymentInput) {
    switch (outcome.kind) {
      case 'paid':
        await this.queue.enqueue({ jobId: outcome.jobId, orderId: outcome.orderId }).catch(async () => {
          // The job row is committed; the maintenance sweeper re-enqueues QUEUED jobs. Just flag it.
          this.log.error(`could not enqueue generation job (order=${outcome.orderId}); sweeper will retry`);
        });
        await this.bridge.sendText(input.tgUserId, this.t('payment_success'));
        return;
      case 'refund':
        await this.bridge.sendText(input.tgUserId, this.t('payment_refunding'));
        if (outcome.paymentId) await this.processRefund(outcome.paymentId);
        return;
      case 'orphan':
        await this.bridge.alertAdmins(`Payment for an unknown order. charge=${input.chargeId}. Refunding.`);
        await this.bridge.sendText(input.tgUserId, this.t('payment_refunding'));
        await this.bridge.refundStarPayment(input.tgUserId, input.chargeId).catch(async (e: Error) => {
          await this.bridge.alertAdmins(`Refund of orphan payment FAILED (${(e as RefundError).kind ?? 'error'}). charge=${input.chargeId}`);
        });
        return;
      default:
        return; // duplicate: nothing to do
    }
  }

  private async withDbRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof UniqueViolationError || i >= DB_RETRY_DELAYS_MS.length) throw err;
        await this.sleep(DB_RETRY_DELAYS_MS[i]);
      }
    }
  }

  // ------------------------------------------------------------------ refunds

  /** Calls Telegram to refund one REFUND_PENDING payment. Safe to call repeatedly and concurrently. */
  async processRefund(paymentId: string): Promise<'refunded' | 'pending' | 'failed' | 'noop'> {
    const pay = await this.repo.getPayment(paymentId);
    if (!pay || pay.status !== 'REFUND_PENDING') return 'noop';

    try {
      await this.bridge.refundStarPayment(pay.payerTgId, pay.chargeId);
    } catch (err) {
      const kind = err instanceof RefundError ? err.kind : 'TRANSIENT';
      if (kind !== 'ALREADY_REFUNDED') return this.recordRefundFailure(pay, kind);
    }

    const finished = await this.repo.tx(async (tx) => {
      const cur = await tx.getPayment(paymentId);
      if (!cur || cur.status === 'REFUNDED') return false; // another worker finished first
      const order = await tx.lockOrder(cur.orderId);
      await tx.updatePayment(paymentId, { status: 'REFUNDED', refundedAt: this.clock.now(), refundAttempts: cur.refundAttempts + 1, lastRefundError: null });
      const orderLevel = (ORDER_LEVEL_REFUND_REASONS as readonly string[]).includes(cur.refundReason ?? '');
      if (order && orderLevel && order.status === OrderStatus.REFUND_PENDING) await tx.transition(order.id, OrderStatus.REFUNDED, 'refund_completed');
      return true;
    });
    if (finished) await this.bridge.sendText(pay.payerTgId, this.t('refund_done'));
    return 'refunded';
  }

  private async recordRefundFailure(pay: PaymentRecord, kind: string): Promise<'pending' | 'failed'> {
    const attempts = pay.refundAttempts + 1;
    const giveUp = kind === 'PERMANENT' || attempts >= this.cfg.REFUND_MAX_ATTEMPTS;
    await this.repo.tx((tx) => tx.updatePayment(pay.id, { status: giveUp ? 'REFUND_FAILED' : 'REFUND_PENDING', refundAttempts: attempts, lastRefundError: kind }));
    if (giveUp) {
      await this.bridge.alertAdmins(`REFUND FAILED (${kind}) after ${attempts} attempt(s). order=${pay.orderId} charge=${pay.chargeId}`);
      await this.bridge.sendText(pay.payerTgId, this.t('refund_failed_user'));
      return 'failed';
    }
    return 'pending';
  }

  /** Refund the accepted payment of an order (failed generation, user or admin request). */
  async refundOrder(orderId: string): Promise<{ ok: true; paymentId: string } | { ok: false; reason: 'not_found' | 'no_payment' | 'invalid_state' }> {
    let result: { ok: true; paymentId: string } | { ok: false; reason: 'not_found' | 'no_payment' | 'invalid_state' };
    try {
      result = await this.repo.tx(async (tx) => {
        const order = await tx.lockOrder(orderId);
        if (!order) return { ok: false, reason: 'not_found' } as const;
        const accepted = await tx.findAccepted(orderId);
        if (!accepted) return { ok: false, reason: 'no_payment' } as const;
        await tx.transition(orderId, OrderStatus.REFUND_PENDING, 'refund_requested');
        await tx.updatePayment(accepted.id, { status: 'REFUND_PENDING', refundReason: 'order_refund' });
        return { ok: true, paymentId: accepted.id } as const;
      });
    } catch (err) {
      if (err instanceof InvalidTransitionError) return { ok: false, reason: 'invalid_state' };
      throw err;
    }
    if (result.ok) await this.processRefund(result.paymentId);
    return result;
  }

  /** "Request refund" button. Only the owner, only for a FAILED order (or one whose refund is already pending). */
  async refundByUser(orderId: string, tgUserId: string): Promise<'refunded' | 'pending' | 'not_available'> {
    const order = await this.repo.readOrder(orderId);
    if (!order || order.userTgId !== tgUserId) return 'not_available';
    if (order.status !== OrderStatus.FAILED && order.status !== OrderStatus.REFUND_PENDING) return 'not_available';

    if (order.status === OrderStatus.FAILED) {
      const r = await this.refundOrder(orderId); // also processes the refund
      if (!r.ok) return 'not_available';
    } else {
      // Already REFUND_PENDING (an earlier attempt failed): retry the order-level refund.
      for (const p of await this.repo.listByOrder(orderId)) {
        if (p.status === 'REFUND_PENDING' && (ORDER_LEVEL_REFUND_REASONS as readonly string[]).includes(p.refundReason ?? '')) await this.processRefund(p.id);
      }
    }
    const after = await this.repo.readOrder(orderId);
    return after?.status === OrderStatus.REFUNDED ? 'refunded' : 'pending';
  }
}
