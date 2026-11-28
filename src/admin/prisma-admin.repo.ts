import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import {
  AdminRepo, AuditEntry, AuditOutcome, AuditRepo, FailedRow, OrderSummary, RefundAttentionRow, StatsSummary,
} from './types';

const FULL_ID = /^[0-9a-fA-F-]{36}$/;
const PREFIX = /^[0-9a-fA-F-]{8,35}$/;

@Injectable()
export class PrismaAdminRepo implements AdminRepo {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async resolveOrderId(ref: string) {
    const r = ref.toLowerCase();
    if (FULL_ID.test(r)) {
      const o = await this.prisma.order.findUnique({ where: { id: r }, select: { id: true } });
      return o ? ({ ok: true, id: o.id } as const) : ({ ok: false, reason: 'not_found' } as const);
    }
    if (!PREFIX.test(r)) return { ok: false, reason: 'not_found' } as const;
    const rows = await this.prisma.order.findMany({ where: { id: { startsWith: r } }, select: { id: true }, take: 2 });
    if (rows.length === 0) return { ok: false, reason: 'not_found' } as const;
    if (rows.length > 1) return { ok: false, reason: 'ambiguous' } as const;
    return { ok: true, id: rows[0].id } as const;
  }

  async describeOrder(orderId: string): Promise<OrderSummary | null> {
    const o = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { events: { orderBy: { createdAt: 'asc' } }, job: true, payments: { orderBy: { createdAt: 'asc' } } },
    });
    if (!o) return null;
    // Deliberately NOT selecting childName, script, details or pronunciation: admins do not need children's text.
    return {
      id: o.id,
      status: o.status,
      source: o.source,
      priceStars: o.priceStars,
      createdAt: o.createdAt,
      regenerations: o.regenerations,
      job: o.job ? { status: o.job.status, attempts: o.job.attempts, lastErrorCode: o.job.lastErrorCode, runNumber: o.job.runNumber } : null,
      payments: o.payments.map((p) => ({ status: p.status, amountStars: p.amountStars, refundReason: p.refundReason })),
      events: o.events.map((e) => ({ from: e.from, to: e.to, reason: e.reason, actorType: e.actorType, at: e.createdAt })),
    };
  }

  async listFailed(limit: number) {
    const orders = await this.prisma.order.findMany({
      where: { status: 'FAILED' },
      orderBy: { updatedAt: 'desc' },
      take: limit,
      select: { id: true, source: true, updatedAt: true, job: { select: { attempts: true, lastErrorCode: true } } },
    });
    const refunds = await this.prisma.payment.findMany({
      where: { status: 'REFUND_FAILED' },
      orderBy: { updatedAt: 'desc' },
      take: limit,
      select: { orderId: true, refundReason: true, refundAttempts: true, lastRefundError: true },
    });
    const failed: FailedRow[] = orders.map((o) => ({ orderId: o.id, source: o.source, attempts: o.job?.attempts ?? 0, lastErrorCode: o.job?.lastErrorCode ?? null, updatedAt: o.updatedAt }));
    const att: RefundAttentionRow[] = refunds.map((p) => ({ orderId: p.orderId, refundReason: p.refundReason, attempts: p.refundAttempts, lastRefundError: p.lastRefundError }));
    return { orders: failed, refunds: att };
  }

  async stats(since: Date): Promise<StatsSummary> {
    const [byStatus, created, accepted, refunded, refundOpen, comp, credit, credits] = await Promise.all([
      this.prisma.order.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.order.count({ where: { createdAt: { gte: since } } }),
      this.prisma.payment.aggregate({ where: { status: 'ACCEPTED' }, _count: { _all: true }, _sum: { amountStars: true } }),
      this.prisma.payment.count({ where: { status: 'REFUNDED' } }),
      this.prisma.payment.count({ where: { status: { in: ['REFUND_PENDING', 'REFUND_FAILED'] } } }),
      this.prisma.order.count({ where: { source: 'ADMIN_COMP' } }),
      this.prisma.order.count({ where: { source: 'CREDIT' } }),
      this.prisma.creditGrant.aggregate({ where: { revokedAt: null }, _sum: { remaining: true } }),
    ]);
    return {
      since,
      created,
      ordersByStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
      acceptedPayments: accepted._count._all,
      starsAccepted: accepted._sum.amountStars ?? 0,
      refunded,
      refundOpen,
      compOrders: comp,
      creditOrders: credit,
      creditsOutstanding: credits._sum.remaining ?? 0,
    };
  }

  async grantCredits(grantedByTgId: string, tgUserId: string, n: number) {
    const user = await this.prisma.user.upsert({
      where: { telegramUserId: BigInt(tgUserId) },
      create: { telegramUserId: BigInt(tgUserId) },
      update: {},
      select: { id: true },
    });
    await this.prisma.creditGrant.create({ data: { userId: user.id, initial: n, remaining: n, grantedBy: BigInt(grantedByTgId) } });
    const sum = await this.prisma.creditGrant.aggregate({ where: { userId: user.id, revokedAt: null }, _sum: { remaining: true } });
    return { balance: sum._sum.remaining ?? 0 };
  }

  async revokeCredits(tgUserId: string) {
    const user = await this.prisma.user.findUnique({ where: { telegramUserId: BigInt(tgUserId) }, select: { id: true } });
    if (!user) return { revoked: 0 };
    return this.prisma.$transaction(async (tx) => {
      const sum = await tx.creditGrant.aggregate({ where: { userId: user.id, revokedAt: null, remaining: { gt: 0 } }, _sum: { remaining: true } });
      await tx.creditGrant.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      return { revoked: sum._sum.remaining ?? 0 };
    });
  }
}

@Injectable()
export class PrismaAuditRepo implements AuditRepo {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async begin(e: AuditEntry) {
    const row = await this.prisma.adminAction.create({
      data: { actorTgId: BigInt(e.actorTgId), action: e.action, targetType: e.targetType ?? null, targetId: e.targetId ?? null, meta: e.meta ?? undefined },
      select: { id: true },
    });
    return row.id;
  }

  async finish(id: string, outcome: AuditOutcome, meta?: Record<string, string | number | boolean | null>) {
    const existing = await this.prisma.adminAction.findUnique({ where: { id }, select: { meta: true } });
    const merged = { ...((existing?.meta as object | null) ?? {}), ...(meta ?? {}) };
    await this.prisma.adminAction.update({ where: { id }, data: { outcome, finishedAt: new Date(), meta: merged } });
  }
}
