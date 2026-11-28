import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { CLOCK, Clock, systemClock } from '../common/clock';
import { COUNTER_STORE, CounterStore } from '../common/counter';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { OrderSource, OrderStatus } from '../orders/order-status';
import { GENERATION_QUEUE, GenerationQueue, PAYMENTS_REPO, PaymentsRepo, queueJobId } from '../payments/types';
import { AdminAuthService } from './admin-auth.service';
import { EntitlementPort, FreeStart } from './types';

/**
 * Free generation: admins (allowlist) and users holding granted credits skip the invoice.
 * No Payment row is ever created here. The order is recorded as ADMIN_COMP or CREDIT.
 * Everything that matters happens in ONE transaction under the order lock.
 */
@Injectable()
export class EntitlementsService implements EntitlementPort {
  private readonly log = new Logger(EntitlementsService.name);

  constructor(
    @Inject(PAYMENTS_REPO) private readonly repo: PaymentsRepo,
    @Inject(GENERATION_QUEUE) private readonly queue: GenerationQueue,
    @Inject(COUNTER_STORE) private readonly counters: CounterStore,
    @Inject(AdminAuthService) private readonly auth: AdminAuthService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
  ) {}

  private capKey(tgUserId: string) {
    return `comp:${tgUserId}:${this.clock.now().toISOString().slice(0, 10)}`;
  }

  async startFreeOrder({ orderId, tgUserId }: { orderId: string; tgUserId: string }): Promise<FreeStart> {
    const admin = this.cfg.ADMIN_FREE_GENERATION && this.auth.isAdmin(tgUserId);
    const cap = this.cfg.ADMIN_DAILY_COMP_CAP;
    if (admin && cap > 0 && (await this.counters.get(this.capKey(tgUserId))) >= cap) {
      return { started: false, reason: 'DAILY_CAP' };
    }

    const result = await this.repo.tx(async (tx): Promise<FreeStart & { jobId?: string; runNumber?: number }> => {
      const order = await tx.lockOrder(orderId);
      // Only the owner, only a reviewed-and-confirmed script, only an order not yet bound to payment.
      if (!order || order.userTgId !== tgUserId || order.status !== OrderStatus.SCRIPT_REVIEW || order.source !== OrderSource.PAID) {
        return { started: false, reason: 'ORDER_STATE' };
      }

      let source: 'ADMIN_COMP' | 'CREDIT';
      let grantId: string | null = null;
      let creditsLeft: number | null = null;
      if (admin) {
        source = 'ADMIN_COMP';
      } else {
        const credit = await tx.consumeCredit(order.userId);
        if (!credit) return { started: false, reason: 'NO_ENTITLEMENT' };
        source = 'CREDIT';
        grantId = credit.grantId;
        creditsLeft = credit.left;
      }

      // The source must be set BEFORE the transition: the state machine only allows
      // SCRIPT_REVIEW -> PAID for non-PAID sources.
      await tx.setOrderSource(orderId, source, grantId);
      await tx.transition(orderId, OrderStatus.PAID, source === 'ADMIN_COMP' ? 'admin_comp' : 'credit_used');
      const job = await tx.ensureJob(orderId);
      return { started: true, source, creditsLeft, jobId: job.id, runNumber: job.runNumber };
    });

    if (!result.started) return result;

    if (result.source === 'ADMIN_COMP' && cap > 0) await this.counters.incr(this.capKey(tgUserId), 60 * 60 * 26);
    await this.queue.enqueue({ jobId: queueJobId(result.jobId as string, result.runNumber as number), orderId }).catch(() => {
      // The job row is committed; the maintenance sweeper re-enqueues QUEUED jobs.
      this.log.error(`could not enqueue free generation job (order=${orderId}); sweeper will retry`);
    });
    return { started: true, source: result.source, creditsLeft: result.creditsLeft };
  }
}
