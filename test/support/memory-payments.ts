import { randomUUID } from 'crypto';
import { assertTransition } from '../../src/orders/order-state-machine';
import { OrderStatus } from '../../src/orders/order-status';
import {
  DeliveryError, GenerationQueue, JobPatch, NewPayment, PayOrder, PaymentPatch, PaymentRecord, PaymentsRepo, PaymentsTx, TelegramBridge, UniqueViolationError, RefundError,
} from '../../src/payments/types';
import { MemoryOrderGateway } from './memory';

/**
 * In-memory PaymentsRepo over the same orders the conversation uses. tx() runs one transaction at a
 * time (the strongest isolation), which models what SELECT ... FOR UPDATE gives us in Postgres, and
 * rolls back on error like a real transaction.
 */
export class MemoryPaymentsRepo implements PaymentsRepo {
  payments: Array<PaymentRecord & { updatedAt: Date }> = [];
  jobs = new Map<string, { id: string; orderId: string; status: string; createdAt: Date; runNumber: number; attempts: number; stage: string | null; audioKey: string | null; videoKey: string | null; deliveredAt: Date | null; lastErrorCode: string | null }>();
  media = new Map<string, { key: string; expiresAt: Date }>();
  grants: Array<{ id: string; userId: string; initial: number; remaining: number; revokedAt: Date | null; createdAt: number }> = [];
  /** Test hooks */
  failNextTx: Error[] = [];
  createPaymentHook: (() => void) | null = null;
  txCount = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly gw: MemoryOrderGateway) {}

  private userTgId(userId: string) {
    return [...this.gw.users.entries()].find(([, id]) => id === userId)![0];
  }
  private toPayOrder(id: string): PayOrder | null {
    const o = this.gw.orders.get(id);
    return o ? { id: o.id, userId: o.userId, creditGrantId: (o as any).creditGrantId ?? null, status: o.status, source: o.source, priceStars: o.priceStars, invoiceSentAt: o.invoiceSentAt, childName: o.childName, userTgId: this.userTgId(o.userId) } : null;
  }

  tx<T>(fn: (tx: PaymentsTx) => Promise<T>): Promise<T> {
    const run = async () => {
      this.txCount++;
      const injected = this.failNextTx.shift();
      if (injected) throw injected;
      const snap = {
        orders: JSON.stringify([...this.gw.orders.entries()]),
        events: this.gw.events.length,
        payments: this.payments.map((p) => ({ ...p })),
        jobs: new Map([...this.jobs].map(([k, v]) => [k, { ...v }])),
        media: new Map(this.media),
        grants: this.grants.map((g) => ({ ...g })),
      };
      try {
        return await fn(this.makeTx());
      } catch (e) {
        this.gw.orders = new Map(JSON.parse(snap.orders).map(([k, v]: [string, any]) => [k, { ...v, invoiceSentAt: v.invoiceSentAt ? new Date(v.invoiceSentAt) : null }]));
        this.gw.events.length = snap.events;
        this.payments = snap.payments;
        this.jobs = snap.jobs;
        this.media = snap.media;
        this.grants = snap.grants;
        throw e;
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private makeTx(): PaymentsTx {
    const self = this;
    return {
      async lockOrder(id) { return self.toPayOrder(id); },
      async findPaymentByCharge(c) { return self.payments.find((p) => p.chargeId === c) ?? null; },
      async findAccepted(orderId) { return self.payments.find((p) => p.orderId === orderId && p.status === 'ACCEPTED') ?? null; },
      async getPayment(id) { return self.payments.find((p) => p.id === id) ?? null; },
      async createPayment(d: NewPayment) {
        self.createPaymentHook?.();
        if (self.payments.some((p) => p.chargeId === d.chargeId)) throw new UniqueViolationError();
        const rec = { id: randomUUID(), orderId: d.orderId, chargeId: d.chargeId, payerTgId: d.payerTgId, amountStars: d.amountStars, currency: d.currency, status: d.status, refundReason: d.refundReason ?? null, refundAttempts: 0, updatedAt: new Date() };
        self.payments.push(rec);
        return rec;
      },
      async updatePayment(id: string, patch: PaymentPatch) {
        const p = self.payments.find((x) => x.id === id)!;
        Object.assign(p, patch, { updatedAt: new Date() });
      },
      async transition(orderId, to, _reason) {
        const o = self.gw.orders.get(orderId)!;
        assertTransition(o.status, to, { source: o.source });
        self.gw.events.push({ orderId, from: o.status, to });
        o.status = to;
      },
      async ensureJob(orderId) {
        const ex = [...self.jobs.values()].find((j) => j.orderId === orderId);
        if (ex) return { id: ex.id, created: false, runNumber: ex.runNumber };
        const j = { id: randomUUID(), orderId, status: 'QUEUED', createdAt: new Date(), runNumber: 1, attempts: 0, stage: null, audioKey: null, videoKey: null, deliveredAt: null, lastErrorCode: null };
        self.jobs.set(j.id, j);
        return { id: j.id, created: true, runNumber: 1 };
      },
      async requeueJob(orderId) {
        const j = [...self.jobs.values()].find((x) => x.orderId === orderId);
        if (!j) return null;
        j.status = 'QUEUED';
        j.runNumber += 1;
        j.createdAt = new Date();
        return { id: j.id, runNumber: j.runNumber };
      },
      async setOrderSource(orderId, source, creditGrantId) {
        const o = self.gw.orders.get(orderId)! as any;
        o.source = source;
        o.creditGrantId = creditGrantId;
      },
      async consumeCredit(userId) {
        const g = self.grants.filter((x) => x.userId === userId && !x.revokedAt && x.remaining > 0).sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!g) return null;
        g.remaining -= 1;
        const left = self.grants.filter((x) => x.userId === userId && !x.revokedAt).reduce((n, x) => n + x.remaining, 0);
        return { grantId: g.id, left };
      },
      async getJob(orderId) {
        const j = [...self.jobs.values()].find((x) => x.orderId === orderId);
        return j ? { ...j, status: j.status as any } : null;
      },
      async updateJob(orderId, patch: JobPatch) {
        const j = [...self.jobs.values()].find((x) => x.orderId === orderId)!;
        Object.assign(j, patch);
      },
      async setOrderMedia(orderId, key, expiresAt) {
        self.media.set(orderId, { key, expiresAt });
      },
      async restoreCredit(grantId) {
        const g = self.grants.find((x) => x.id === grantId);
        if (!g || g.revokedAt) return false;
        g.remaining += 1;
        return true;
      },
    };
  }

  async readOrder(id: string) { return this.toPayOrder(id); }
  async getPayment(id: string) { return this.payments.find((p) => p.id === id) ?? null; }
  async listByOrder(orderId: string) { return this.payments.filter((p) => p.orderId === orderId); }
  async listRefundable(olderThan: Date, max: number, limit: number) {
    return this.payments.filter((p) => p.status === 'REFUND_PENDING' && p.updatedAt < olderThan && p.refundAttempts < max).slice(0, limit);
  }
  async listStaleInvoices(cutoff: Date, limit: number) {
    return [...this.gw.orders.values()].filter((o) => o.status === OrderStatus.AWAITING_PAYMENT && o.invoiceSentAt && o.invoiceSentAt < cutoff).slice(0, limit).map((o) => ({ id: o.id }));
  }
  async listQueuedJobs(olderThan: Date, limit: number) {
    return [...this.jobs.values()].filter((j) => j.status === 'QUEUED' && j.createdAt < olderThan).slice(0, limit).map((j) => ({ id: j.id, orderId: j.orderId, runNumber: j.runNumber }));
  }
}

export class FakeBridge implements TelegramBridge {
  refunds: Array<{ payer: string; charge: string }> = [];
  texts: Array<{ to: string; text: string; buttons?: Array<Array<{ text: string; data: string }>> }> = [];
  videos: Array<{ to: string; bytes: number; caption: string; filename: string }> = [];
  /** Queue of errors for upcoming sendVideo calls (null = succeed). */
  videoErrors: Array<DeliveryError | null> = [];
  alerts: string[] = [];
  /** Queue of errors for upcoming refund calls (null = succeed). */
  refundErrors: Array<RefundError | null> = [];
  alreadyRefunded = new Set<string>();
  refundDelayMs = 0;
  async refundStarPayment(payer: string, charge: string) {
    if (this.refundDelayMs) await new Promise((r) => setTimeout(r, this.refundDelayMs));
    const err = this.refundErrors.shift();
    if (err) throw err;
    if (this.alreadyRefunded.has(charge)) throw new RefundError('ALREADY_REFUNDED');
    this.alreadyRefunded.add(charge);
    this.refunds.push({ payer, charge });
  }
  async sendText(to: string, text: string, buttons?: Array<Array<{ text: string; data: string }>>) { this.texts.push({ to, text, buttons }); }
  async sendVideo(to: string, video: Buffer, opts: { caption: string; filename: string }) {
    const err = this.videoErrors.shift();
    if (err) throw err;
    this.videos.push({ to, bytes: video.length, caption: opts.caption, filename: opts.filename });
  }
  async alertAdmins(text: string) { this.alerts.push(text); }
}

export class FakeQueue implements GenerationQueue {
  jobs = new Map<string, { jobId: string; orderId: string }>();
  adds = 0;
  failNext = 0;
  async enqueue(j: { jobId: string; orderId: string }) {
    this.adds++;
    if (this.failNext > 0) { this.failNext--; throw new Error('redis down'); }
    this.jobs.set(j.jobId, j); // idempotent per jobId, like BullMQ
  }
}
