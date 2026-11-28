import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import type { OrderStatus } from '../orders/order-status';
import { IN_FLIGHT_STATUSES, MediaRef, RetentionRepo, UserOrderRow } from './types';

const NOT_IN_FLIGHT = { notIn: [...IN_FLIGHT_STATUSES] as OrderStatus[] };

type OrderWithJob = { id: string; mediaKey: string | null; job: { audioKey: string | null; videoKey: string | null } | null };
const keysOf = (o: OrderWithJob): string[] => [...new Set([o.mediaKey, o.job?.videoKey, o.job?.audioKey].filter((k): k is string => !!k))];
const SELECT_MEDIA = { id: true, mediaKey: true, job: { select: { audioKey: true, videoKey: true } } } as const;

@Injectable()
export class PrismaRetentionRepo implements RetentionRepo {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async listExpiredMedia(now: Date, limit: number): Promise<MediaRef[]> {
    const rows = await this.prisma.order.findMany({ where: { status: NOT_IN_FLIGHT, mediaKey: { not: null }, mediaExpiresAt: { lt: now } }, select: SELECT_MEDIA, take: limit });
    return rows.map((o) => ({ orderId: o.id, keys: keysOf(o) }));
  }

  async listTextExpired(cutoff: Date, limit: number) {
    const rows = await this.prisma.order.findMany({
      where: { status: NOT_IN_FLIGHT, textScrubbedAt: null, updatedAt: { lt: cutoff }, OR: [{ script: { not: null } }, { childName: { not: null } }, { details: { not: null } }, { pronunciation: { not: null } }] },
      select: { id: true },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  async listPendingErasure(limit: number): Promise<MediaRef[]> {
    const rows = await this.prisma.order.findMany({ where: { status: NOT_IN_FLIGHT, scrubRequested: true }, select: SELECT_MEDIA, take: limit });
    return rows.map((o) => ({ orderId: o.id, keys: keysOf(o) }));
  }

  async listStaleDrafts(cutoff: Date, limit: number) {
    const rows = await this.prisma.order.findMany({ where: { status: { in: ['DRAFT', 'SCRIPT_REVIEW'] }, updatedAt: { lt: cutoff } }, select: { id: true }, take: limit });
    return rows.map((r) => r.id);
  }

  async scrubText(orderId: string, now: Date) {
    await this.prisma.order.update({ where: { id: orderId }, data: { childName: null, pronunciation: null, details: null, tone: null, script: null, textScrubbedAt: now } });
  }

  async clearMedia(orderId: string) {
    await this.prisma.$transaction([
      this.prisma.order.update({ where: { id: orderId }, data: { mediaKey: null, mediaExpiresAt: null } }),
      this.prisma.generationJob.updateMany({ where: { orderId }, data: { audioKey: null, videoKey: null } }),
    ]);
  }

  async clearScrubRequested(orderId: string) {
    await this.prisma.order.update({ where: { id: orderId }, data: { scrubRequested: false } });
  }

  async listUserOrders(userId: string): Promise<UserOrderRow[]> {
    const rows = await this.prisma.order.findMany({ where: { userId }, select: { id: true, status: true } });
    return rows.map((r) => ({ orderId: r.id, status: r.status as OrderStatus }));
  }

  async markScrubRequested(orderIds: string[]) {
    if (orderIds.length === 0) return;
    await this.prisma.order.updateMany({ where: { id: { in: orderIds } }, data: { scrubRequested: true } });
  }

  async markUserDeleted(userId: string, now: Date) {
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { deletedAt: now } }),
      this.prisma.conversationState.deleteMany({ where: { userId } }),
    ]);
  }

  async deleteProcessedUpdates(cutoff: Date) {
    return (await this.prisma.processedUpdate.deleteMany({ where: { createdAt: { lt: cutoff } } })).count;
  }

  async deleteStaleConversationStates(cutoff: Date) {
    return (await this.prisma.conversationState.deleteMany({ where: { updatedAt: { lt: cutoff } } })).count;
  }
}
