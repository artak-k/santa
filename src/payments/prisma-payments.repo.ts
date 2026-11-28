import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { OrderSource, OrderStatus } from '../orders/order-status';
import { OrdersService } from '../orders/orders.service';
import {
  JobPatch, JobRecord, NewPayment, PayOrder, PaymentPatch, PaymentRecord, PaymentStatus, PaymentsRepo, PaymentsTx, UniqueViolationError,
} from './types';

type OrderWithUser = Prisma.OrderGetPayload<{ include: { user: { select: { telegramUserId: true } } } }>;
const toOrder = (o: OrderWithUser): PayOrder => ({
  id: o.id,
  userId: o.userId,
  creditGrantId: o.creditGrantId,
  status: o.status as OrderStatus,
  source: o.source as OrderSource,
  priceStars: o.priceStars,
  invoiceSentAt: o.invoiceSentAt,
  childName: o.childName,
  userTgId: o.user.telegramUserId.toString(),
});
const toPayment = (p: Prisma.PaymentGetPayload<object>): PaymentRecord => ({
  id: p.id,
  orderId: p.orderId,
  chargeId: p.telegramPaymentChargeId,
  payerTgId: p.payerTelegramUserId.toString(),
  amountStars: p.amountStars,
  currency: p.currency,
  status: p.status as PaymentStatus,
  refundReason: p.refundReason,
  refundAttempts: p.refundAttempts,
});
const INCLUDE_USER = { user: { select: { telegramUserId: true } } } as const;

class PrismaPaymentsTx implements PaymentsTx {
  constructor(
    private readonly tx: Prisma.TransactionClient,
    private readonly orders: OrdersService,
  ) {}

  async lockOrder(orderId: string) {
    const rows = await this.tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    if (rows.length === 0) return null;
    const o = await this.tx.order.findUnique({ where: { id: orderId }, include: INCLUDE_USER });
    return o ? toOrder(o) : null;
  }
  async findPaymentByCharge(chargeId: string) {
    const p = await this.tx.payment.findUnique({ where: { telegramPaymentChargeId: chargeId } });
    return p ? toPayment(p) : null;
  }
  async findAccepted(orderId: string) {
    const p = await this.tx.payment.findFirst({ where: { orderId, status: 'ACCEPTED' } });
    return p ? toPayment(p) : null;
  }
  async getPayment(id: string) {
    const p = await this.tx.payment.findUnique({ where: { id } });
    return p ? toPayment(p) : null;
  }
  async createPayment(d: NewPayment) {
    try {
      const p = await this.tx.payment.create({
        data: {
          orderId: d.orderId,
          telegramPaymentChargeId: d.chargeId,
          providerPaymentChargeId: d.providerChargeId ?? null,
          payerTelegramUserId: BigInt(d.payerTgId),
          amountStars: d.amountStars,
          currency: d.currency,
          status: d.status,
          refundReason: d.refundReason ?? null,
        },
      });
      return toPayment(p);
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') throw new UniqueViolationError();
      throw err;
    }
  }
  async updatePayment(id: string, patch: PaymentPatch) {
    await this.tx.payment.update({ where: { id }, data: patch });
  }
  async transition(orderId: string, to: OrderStatus, reason: string) {
    await this.orders.transitionWithin(this.tx, orderId, to, { reason, actorType: 'payment' });
  }
  async ensureJob(orderId: string) {
    const existing = await this.tx.generationJob.findUnique({ where: { orderId } });
    if (existing) return { id: existing.id, created: false, runNumber: existing.runNumber };
    const job = await this.tx.generationJob.create({ data: { orderId } });
    return { id: job.id, created: true, runNumber: job.runNumber };
  }
  async requeueJob(orderId: string) {
    const job = await this.tx.generationJob.findUnique({ where: { orderId } });
    if (!job) return null;
    const upd = await this.tx.generationJob.update({
      where: { orderId },
      data: { status: 'QUEUED', runNumber: { increment: 1 }, attempts: 0, lastErrorCode: null, stage: null },
    });
    return { id: upd.id, runNumber: upd.runNumber };
  }
  async setOrderSource(orderId: string, source: OrderSource, creditGrantId: string | null) {
    await this.tx.order.update({ where: { id: orderId }, data: { source, creditGrantId } });
  }
  async consumeCredit(userId: string) {
    const candidates = await this.tx.creditGrant.findMany({ where: { userId, revokedAt: null, remaining: { gt: 0 } }, orderBy: { createdAt: 'asc' }, take: 5 });
    for (const c of candidates) {
      // Compare-and-set: the decrement only happens if a credit is still there and the grant is not revoked.
      const r = await this.tx.creditGrant.updateMany({ where: { id: c.id, revokedAt: null, remaining: { gt: 0 } }, data: { remaining: { decrement: 1 } } });
      if (r.count === 1) {
        const left = await this.tx.creditGrant.aggregate({ where: { userId, revokedAt: null }, _sum: { remaining: true } });
        return { grantId: c.id, left: left._sum.remaining ?? 0 };
      }
    }
    return null;
  }
  async getJob(orderId: string) {
    const j = await this.tx.generationJob.findUnique({ where: { orderId } });
    return j ? { id: j.id, orderId: j.orderId, status: j.status as JobRecord['status'], attempts: j.attempts, stage: j.stage, audioKey: j.audioKey, videoKey: j.videoKey, deliveredAt: j.deliveredAt, lastErrorCode: j.lastErrorCode, runNumber: j.runNumber } : null;
  }
  async updateJob(orderId: string, patch: JobPatch) {
    await this.tx.generationJob.update({ where: { orderId }, data: patch });
  }
  async setOrderMedia(orderId: string, mediaKey: string, expiresAt: Date) {
    await this.tx.order.update({ where: { id: orderId }, data: { mediaKey, mediaExpiresAt: expiresAt } });
  }
  async restoreCredit(grantId: string) {
    const r = await this.tx.creditGrant.updateMany({ where: { id: grantId, revokedAt: null }, data: { remaining: { increment: 1 } } });
    return r.count === 1;
  }
}

@Injectable()
export class PrismaPaymentsRepo implements PaymentsRepo {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrdersService) private readonly orders: OrdersService,
  ) {}

  tx<T>(fn: (tx: PaymentsTx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((t) => fn(new PrismaPaymentsTx(t, this.orders)), { timeout: 15_000 });
  }
  async readOrder(orderId: string) {
    const o = await this.prisma.order.findUnique({ where: { id: orderId }, include: INCLUDE_USER });
    return o ? toOrder(o) : null;
  }
  async getPayment(id: string) {
    const p = await this.prisma.payment.findUnique({ where: { id } });
    return p ? toPayment(p) : null;
  }
  async listByOrder(orderId: string) {
    return (await this.prisma.payment.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })).map(toPayment);
  }
  async listRefundable(olderThan: Date, maxAttempts: number, limit: number) {
    const rows = await this.prisma.payment.findMany({
      where: { status: 'REFUND_PENDING', updatedAt: { lt: olderThan }, refundAttempts: { lt: maxAttempts } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    return rows.map(toPayment);
  }
  async listStaleInvoices(cutoff: Date, limit: number) {
    return this.prisma.order.findMany({
      where: { status: 'AWAITING_PAYMENT', invoiceSentAt: { lt: cutoff } },
      select: { id: true },
      take: limit,
    });
  }
  async listQueuedJobs(olderThan: Date, limit: number) {
    return this.prisma.generationJob.findMany({
      where: { status: 'QUEUED', updatedAt: { lt: olderThan } },
      select: { id: true, orderId: true, runNumber: true },
      take: limit,
    });
  }
}
