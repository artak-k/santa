import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { CLOCK, Clock, systemClock } from '../common/clock';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { STORAGE_PROVIDER, StorageProvider } from '../generation/providers/storage.provider';
import { InvalidTransitionError } from '../orders/order-state-machine';
import { OrderStatus } from '../orders/order-status';
import { PAYMENTS_REPO, PaymentsRepo } from '../payments/types';
import { DataEraser, IN_FLIGHT_STATUSES, MediaRef, OPEN_STATUSES, RETENTION_REPO, RetentionRepo } from './types';

const BATCH = 100;
const DAY = 86_400_000;
const PROCESSED_UPDATE_RETENTION_DAYS = 7;
const CONVERSATION_STATE_RETENTION_DAYS = 14;

export interface SweepReport {
  draftsExpired: number;
  mediaDeleted: number;
  erasures: number;
  textScrubbed: number;
  rowsPruned: number;
}

/**
 * Data minimization:
 *  - child names, pronunciation, interests and scripts are erased after ORDER_TEXT_RETENTION_DAYS;
 *  - generated media is deleted after MEDIA_RETENTION_DAYS;
 *  - /deleteme erases a user's text and media (in-flight orders as soon as they finish);
 *  - abandoned drafts expire, and bookkeeping tables are pruned.
 * Payment records are deliberately kept (needed for refunds and accounting). They hold no child data.
 * Every step is idempotent and safe on several instances.
 */
@Injectable()
export class RetentionService implements DataEraser, OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(RetentionService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(RETENTION_REPO) private readonly repo: RetentionRepo,
    @Inject(PAYMENTS_REPO) private readonly payRepo: PaymentsRepo,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = systemClock,
  ) {}

  onApplicationBootstrap() {
    if (this.cfg.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.runOnce(), this.cfg.RETENTION_SWEEP_MINUTES * 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(): Promise<SweepReport | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const now = this.clock.now();
      const report: SweepReport = { draftsExpired: 0, mediaDeleted: 0, erasures: 0, textScrubbed: 0, rowsPruned: 0 };
      report.draftsExpired = await this.expireStaleDrafts(now);
      report.mediaDeleted = await this.deleteExpiredMedia(now);
      report.erasures = await this.processPendingErasure();
      report.textScrubbed = await this.scrubExpiredText(now);
      report.rowsPruned = await this.pruneBookkeeping(now);
      if (Object.values(report).some((n) => n > 0)) this.log.log(`retention sweep: ${JSON.stringify(report)}`);
      return report;
    } catch (e) {
      this.log.error(`retention sweep failed: ${(e as Error).name}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  // ---------------------------------------------------------------- steps

  async expireStaleDrafts(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - this.cfg.DRAFT_TTL_HOURS * 3_600_000);
    let n = 0;
    for (const id of await this.repo.listStaleDrafts(cutoff, BATCH)) {
      if (await this.expireOne(id)) n++;
    }
    return n;
  }

  private async expireOne(orderId: string): Promise<boolean> {
    try {
      return await this.payRepo.tx(async (tx) => {
        const o = await tx.lockOrder(orderId);
        if (!o || (o.status !== OrderStatus.DRAFT && o.status !== OrderStatus.SCRIPT_REVIEW)) return false;
        await tx.transition(orderId, OrderStatus.EXPIRED, 'draft_ttl');
        return true;
      });
    } catch (e) {
      if (e instanceof InvalidTransitionError) return false;
      throw e;
    }
  }

  /** Deletes the stored objects, then forgets the keys. A failed delete leaves the keys for the next sweep. */
  private async deleteObjects(ref: MediaRef): Promise<boolean> {
    for (const key of ref.keys) {
      try {
        await this.storage.delete(key); // deleting a missing object is not an error in S3
      } catch {
        return false;
      }
    }
    return true;
  }

  async deleteExpiredMedia(now: Date): Promise<number> {
    let n = 0;
    for (const ref of await this.repo.listExpiredMedia(now, BATCH)) {
      if (await this.deleteObjects(ref)) {
        await this.repo.clearMedia(ref.orderId);
        n++;
      }
    }
    return n;
  }

  /** /deleteme leftovers: scrub the text right away, then remove media; the flag stays until the media is gone. */
  async processPendingErasure(): Promise<number> {
    let n = 0;
    for (const ref of await this.repo.listPendingErasure(BATCH)) {
      await this.repo.scrubText(ref.orderId, this.clock.now());
      if (await this.deleteObjects(ref)) {
        await this.repo.clearMedia(ref.orderId);
        await this.repo.clearScrubRequested(ref.orderId);
        n++;
      }
    }
    return n;
  }

  async scrubExpiredText(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - this.cfg.ORDER_TEXT_RETENTION_DAYS * DAY);
    const ids = await this.repo.listTextExpired(cutoff, BATCH);
    for (const id of ids) await this.repo.scrubText(id, now);
    return ids.length;
  }

  async pruneBookkeeping(now: Date): Promise<number> {
    const a = await this.repo.deleteProcessedUpdates(new Date(now.getTime() - PROCESSED_UPDATE_RETENTION_DAYS * DAY));
    const b = await this.repo.deleteStaleConversationStates(new Date(now.getTime() - CONVERSATION_STATE_RETENTION_DAYS * DAY));
    return a + b;
  }

  // ------------------------------------------------------------- /deleteme

  async eraseUser(userId: string): Promise<{ deferred: number }> {
    const orders = await this.repo.listUserOrders(userId);

    // 1. Unfinished orders are cancelled (a payment that still arrives is refunded automatically).
    for (const o of orders.filter((x) => (OPEN_STATUSES as readonly OrderStatus[]).includes(x.status))) {
      await this.cancelOne(o.orderId);
    }
    // 2. Everything of this user is flagged; orders being generated are erased the moment they finish.
    await this.repo.markScrubRequested(orders.map((o) => o.orderId));
    await this.repo.markUserDeleted(userId, this.clock.now());
    // 3. Erase now whatever is not in flight.
    await this.processPendingErasure();

    const fresh = await this.repo.listUserOrders(userId);
    return { deferred: fresh.filter((o) => (IN_FLIGHT_STATUSES as readonly OrderStatus[]).includes(o.status)).length };
  }

  private async cancelOne(orderId: string) {
    try {
      await this.payRepo.tx(async (tx) => {
        const o = await tx.lockOrder(orderId);
        if (o && (OPEN_STATUSES as readonly OrderStatus[]).includes(o.status)) await tx.transition(orderId, OrderStatus.CANCELLED, 'user_deleted_data');
      });
    } catch (e) {
      if (!(e instanceof InvalidTransitionError)) throw e;
    }
  }
}
