import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import type { OrderSource, OrderStatus } from '../orders/order-status';
import type { GenerationData, GenerationReadRepo } from './generation-data';

@Injectable()
export class PrismaGenerationReadRepo implements GenerationReadRepo {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async load(orderId: string): Promise<GenerationData | null> {
    const o = await this.prisma.order.findUnique({ where: { id: orderId }, include: { user: { select: { telegramUserId: true } } } });
    if (!o) return null;
    return {
      orderId: o.id,
      userTgId: o.user.telegramUserId.toString(),
      status: o.status as OrderStatus,
      source: o.source as OrderSource,
      creditGrantId: o.creditGrantId,
      script: o.script,
      childName: o.childName,
      pronunciation: o.pronunciation,
      templateId: o.templateId,
    };
  }
}
