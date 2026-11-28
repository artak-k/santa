import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { assertTransition } from './order-state-machine';
import { OrderSource, OrderStatus } from './order-status';

export class OrderNotFoundError extends Error {
  constructor(orderId: string) {
    super(`Order ${orderId} not found`);
    this.name = 'OrderNotFoundError';
  }
}

/** Thrown when another writer changed the order between our read and write. Safe to retry. */
export class ConcurrentTransitionError extends Error {
  constructor(orderId: string) {
    super(`Order ${orderId} was modified concurrently`);
    this.name = 'ConcurrentTransitionError';
  }
}

export interface TransitionOptions {
  reason?: string;
  actorType?: 'system' | 'user' | 'admin' | 'payment' | 'job';
  actorId?: string;
}

type Tx = Pick<Prisma.TransactionClient, 'order' | 'orderEvent'>;

/**
 * The ONLY place that writes Order.status. Every change is validated against the
 * transition table, applied with optimistic concurrency, and logged as an OrderEvent.
 */
@Injectable()
export class OrdersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Run inside an existing transaction (e.g. payment processing). */
  async transitionWithin(tx: Tx, orderId: string, to: OrderStatus, opts: TransitionOptions = {}) {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new OrderNotFoundError(orderId);

    const from = order.status as OrderStatus;
    assertTransition(from, to, { source: order.source as OrderSource });

    const res = await tx.order.updateMany({ where: { id: orderId, status: from }, data: { status: to } });
    if (res.count === 0) throw new ConcurrentTransitionError(orderId);

    await tx.orderEvent.create({
      data: {
        orderId,
        from,
        to,
        reason: opts.reason ?? null,
        actorType: opts.actorType ?? 'system',
        actorId: opts.actorId ?? null,
      },
    });
    return { ...order, status: to };
  }

  transition(orderId: string, to: OrderStatus, opts: TransitionOptions = {}) {
    return this.prisma.$transaction((tx) => this.transitionWithin(tx, orderId, to, opts));
  }
}
