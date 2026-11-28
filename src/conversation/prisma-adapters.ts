import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { OrderStatus } from '../orders/order-status';
import {
  ConversationRepo,
  ConversationState,
  OrderGateway,
  OrderPatch,
  OrderRecord,
  Step,
  UpdateDeduper,
} from './types';

const OPEN: OrderStatus[] = [OrderStatus.DRAFT, OrderStatus.SCRIPT_REVIEW, OrderStatus.AWAITING_PAYMENT];

const toRecord = (o: {
  id: string; userId: string; status: string; source: string; priceStars: number; childName: string | null;
  pronunciation: string | null; details: string | null; tone: string | null; script: string | null; regenerations: number; invoiceSentAt: Date | null;
}): OrderRecord => ({ ...o, status: o.status as OrderRecord['status'], source: o.source as OrderRecord['source'] });

@Injectable()
export class PrismaOrderGateway implements OrderGateway {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrdersService) private readonly orders: OrdersService,
  ) {}

  async ensureUser(tgUserId: string) {
    const u = await this.prisma.user.upsert({
      where: { telegramUserId: BigInt(tgUserId) },
      create: { telegramUserId: BigInt(tgUserId) },
      update: { deletedAt: null },
      select: { id: true },
    });
    return u;
  }

  async findOpenOrder(userId: string) {
    const o = await this.prisma.order.findFirst({ where: { userId, status: { in: OPEN } }, orderBy: { createdAt: 'desc' } });
    return o ? toRecord(o) : null;
  }

  async createDraft(userId: string, priceStars: number) {
    return toRecord(await this.prisma.order.create({ data: { userId, priceStars } }));
  }

  async get(orderId: string) {
    const o = await this.prisma.order.findUnique({ where: { id: orderId } });
    return o ? toRecord(o) : null;
  }

  async update(orderId: string, patch: OrderPatch) {
    return toRecord(await this.prisma.order.update({ where: { id: orderId }, data: patch }));
  }

  async transition(orderId: string, to: OrderStatus, reason?: string) {
    await this.orders.transition(orderId, to, { reason, actorType: 'user' });
  }

  async latestOrderId(userId: string) {
    const o = await this.prisma.order.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    return o?.id ?? null;
  }
}

@Injectable()
export class PrismaConversationRepo implements ConversationRepo {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<ConversationState | null> {
    const row = await this.prisma.conversationState.findUnique({ where: { userId } });
    if (!row) return null;
    return { step: row.step as Step, orderId: row.orderId, data: (row.data as ConversationState['data']) ?? {} };
  }

  async save(userId: string, state: ConversationState) {
    const data = state.data as Prisma.InputJsonValue;
    await this.prisma.conversationState.upsert({
      where: { userId },
      create: { userId, step: state.step, orderId: state.orderId, data },
      update: { step: state.step, orderId: state.orderId, data },
    });
  }

  async clear(userId: string) {
    await this.prisma.conversationState.deleteMany({ where: { userId } });
  }
}

@Injectable()
export class PrismaUpdateDeduper implements UpdateDeduper {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async claim(updateId: number) {
    try {
      await this.prisma.processedUpdate.create({ data: { updateId: BigInt(updateId) } });
      return true;
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') return false;
      throw err;
    }
  }
}
