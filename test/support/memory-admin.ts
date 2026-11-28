import { randomUUID } from 'crypto';
import { AdminRepo, AuditEntry, AuditOutcome, AuditRepo, StatsSummary } from '../../src/admin/types';
import { MemoryOrderGateway } from './memory';
import { MemoryPaymentsRepo } from './memory-payments';

export class MemoryAuditRepo implements AuditRepo {
  rows: Array<AuditEntry & { id: string; outcome: AuditOutcome; meta: Record<string, any> }> = [];
  failBegin = false;
  async begin(e: AuditEntry) {
    if (this.failBegin) throw new Error('audit table down');
    const row = { ...e, id: randomUUID(), outcome: 'ATTEMPT' as AuditOutcome, meta: { ...(e.meta ?? {}) } };
    this.rows.push(row);
    return row.id;
  }
  async finish(id: string, outcome: AuditOutcome, meta?: Record<string, any>) {
    const r = this.rows.find((x) => x.id === id)!;
    r.outcome = outcome;
    Object.assign(r.meta, meta ?? {});
  }
}

export class MemoryAdminRepo implements AdminRepo {
  constructor(private readonly gw: MemoryOrderGateway, private readonly pay: MemoryPaymentsRepo) {}

  async resolveOrderId(ref: string) {
    const r = ref.toLowerCase();
    const ids = [...this.gw.orders.keys()];
    if (/^[0-9a-f-]{36}$/.test(r)) return ids.includes(r) ? ({ ok: true, id: r } as const) : ({ ok: false, reason: 'not_found' } as const);
    if (!/^[0-9a-f-]{8,35}$/.test(r)) return { ok: false, reason: 'not_found' } as const;
    const m = ids.filter((i) => i.startsWith(r));
    if (m.length === 0) return { ok: false, reason: 'not_found' } as const;
    if (m.length > 1) return { ok: false, reason: 'ambiguous' } as const;
    return { ok: true, id: m[0] } as const;
  }
  async describeOrder(id: string) {
    const o = this.gw.orders.get(id);
    if (!o) return null;
    const job = [...this.pay.jobs.values()].find((j) => j.orderId === id);
    return {
      id, status: o.status, source: o.source, priceStars: o.priceStars, createdAt: new Date('2026-12-01T09:00:00Z'), regenerations: o.regenerations,
      job: job ? { status: job.status, attempts: 0, lastErrorCode: (job as any).lastErrorCode ?? null, runNumber: job.runNumber } : null,
      payments: this.pay.payments.filter((p) => p.orderId === id).map((p) => ({ status: p.status, amountStars: p.amountStars, refundReason: p.refundReason })),
      events: this.gw.events.filter((e) => e.orderId === id).map((e) => ({ from: e.from, to: e.to, reason: null, actorType: 'system', at: new Date('2026-12-01T10:00:00Z') })),
    };
  }
  async listFailed(limit: number) {
    const orders = [...this.gw.orders.values()].filter((o) => o.status === 'FAILED').slice(0, limit).map((o) => ({ orderId: o.id, source: o.source, attempts: 3, lastErrorCode: 'PROVIDER_UNAVAILABLE', updatedAt: new Date('2026-12-01T10:00:00Z') }));
    const refunds = this.pay.payments.filter((p) => (p.status as string) === 'REFUND_FAILED').map((p) => ({ orderId: p.orderId, refundReason: p.refundReason, attempts: p.refundAttempts, lastRefundError: 'TRANSIENT' }));
    return { orders, refunds };
  }
  async stats(since: Date): Promise<StatsSummary> {
    const orders = [...this.gw.orders.values()];
    const by: Record<string, number> = {};
    orders.forEach((o) => (by[o.status] = (by[o.status] ?? 0) + 1));
    const acc = this.pay.payments.filter((p) => p.status === 'ACCEPTED');
    return {
      since, created: orders.length, ordersByStatus: by, acceptedPayments: acc.length, starsAccepted: acc.reduce((n, p) => n + p.amountStars, 0),
      refunded: this.pay.payments.filter((p) => p.status === 'REFUNDED').length,
      refundOpen: this.pay.payments.filter((p) => p.status === 'REFUND_PENDING' || (p.status as string) === 'REFUND_FAILED').length,
      compOrders: orders.filter((o) => o.source === 'ADMIN_COMP').length, creditOrders: orders.filter((o) => o.source === 'CREDIT').length,
      creditsOutstanding: this.pay.grants.filter((g) => !g.revokedAt).reduce((n, g) => n + g.remaining, 0),
    };
  }
  async grantCredits(_by: string, tgUserId: string, n: number) {
    const u = await this.gw.ensureUser(tgUserId);
    this.pay.grants.push({ id: randomUUID(), userId: u.id, initial: n, remaining: n, revokedAt: null, createdAt: this.pay.grants.length });
    return { balance: this.pay.grants.filter((g) => g.userId === u.id && !g.revokedAt).reduce((s, g) => s + g.remaining, 0) };
  }
  async revokeCredits(tgUserId: string) {
    const id = this.gw.users.get(tgUserId);
    if (!id) return { revoked: 0 };
    let revoked = 0;
    for (const g of this.pay.grants.filter((x) => x.userId === id && !x.revokedAt)) { revoked += g.remaining; g.revokedAt = new Date(); }
    return { revoked };
  }
}
