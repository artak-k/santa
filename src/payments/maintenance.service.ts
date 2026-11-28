import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { OrderStatus } from '../orders/order-status';
import { PaymentsService } from './payments.service';
import { GENERATION_QUEUE, GenerationQueue, PAYMENTS_REPO, PaymentsRepo, queueJobId } from './types';

const SWEEP_INTERVAL_MS = 60_000;
const BATCH = 50;

/**
 * Background housekeeping. Every step is idempotent and safe to run on several instances at once
 * (row locks + compare-and-set transitions + Telegram's ALREADY_REFUNDED answer).
 */
@Injectable()
export class MaintenanceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(MaintenanceService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(PAYMENTS_REPO) private readonly repo: PaymentsRepo,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(GENERATION_QUEUE) private readonly queue: GenerationQueue,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (this.cfg.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.runOnce(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      const expired = await this.expireStaleInvoices(now);
      const refunds = await this.retryRefunds(now);
      const requeued = await this.requeueJobs(now);
      if (expired || refunds || requeued) this.log.log(`sweep: expired=${expired} refundRetries=${refunds} requeued=${requeued}`);
    } catch (e) {
      this.log.error(`sweep failed: ${(e as Error).name}`);
    } finally {
      this.running = false;
    }
  }

  /** AWAITING_PAYMENT orders whose invoice outlived the TTL become EXPIRED (a late payment is then refunded). */
  async expireStaleInvoices(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - this.cfg.INVOICE_TTL_MINUTES * 60_000);
    let n = 0;
    for (const { id } of await this.repo.listStaleInvoices(cutoff, BATCH)) {
      const done = await this.repo.tx(async (tx) => {
        const o = await tx.lockOrder(id);
        if (!o || o.status !== OrderStatus.AWAITING_PAYMENT) return false; // paid or changed meanwhile
        await tx.transition(id, OrderStatus.EXPIRED, 'invoice_ttl');
        return true;
      });
      if (done) n++;
    }
    return n;
  }

  /** Retry refunds that Telegram did not accept yet (timeouts, 429, 5xx). */
  async retryRefunds(now: Date): Promise<number> {
    const olderThan = new Date(now.getTime() - 2 * 60_000);
    const due = await this.repo.listRefundable(olderThan, this.cfg.REFUND_MAX_ATTEMPTS, BATCH);
    for (const p of due) await this.payments.processRefund(p.id);
    return due.length;
  }

  /** Safety net for "committed but never enqueued" jobs. BullMQ's fixed jobId makes re-adding harmless. */
  async requeueJobs(now: Date): Promise<number> {
    const olderThan = new Date(now.getTime() - 60_000);
    const jobs = await this.repo.listQueuedJobs(olderThan, BATCH);
    for (const j of jobs) await this.queue.enqueue({ jobId: queueJobId(j.id, j.runNumber), orderId: j.orderId });
    return jobs.length;
  }
}
