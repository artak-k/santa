import { randomUUID } from 'crypto';
import { assertTransition } from '../../src/orders/order-state-machine';
import { OrderStatus } from '../../src/orders/order-status';
import {
  ConversationRepo, ConversationState, CounterStore, OrderGateway, OrderPatch, OrderRecord, UpdateDeduper,
} from '../../src/conversation/types';

const OPEN: OrderStatus[] = ['DRAFT', 'SCRIPT_REVIEW', 'AWAITING_PAYMENT'];

export class MemoryOrderGateway implements OrderGateway {
  users = new Map<string, string>();
  orders = new Map<string, OrderRecord>();
  events: Array<{ orderId: string; from: OrderStatus; to: OrderStatus }> = [];
  /** Mirrors Order.updatedAt (touched by every write). Tests may backdate it. */
  updatedAt = new Map<string, Date>();

  async ensureUser(tg: string) {
    if (!this.users.has(tg)) this.users.set(tg, randomUUID());
    return { id: this.users.get(tg)! };
  }
  async findOpenOrder(userId: string) {
    return [...this.orders.values()].reverse().find((o) => o.userId === userId && OPEN.includes(o.status)) ?? null;
  }
  async createDraft(userId: string, priceStars: number) {
    const o: OrderRecord = { id: randomUUID(), userId, status: 'DRAFT', source: 'PAID', priceStars, childName: null, pronunciation: null, details: null, tone: null, script: null, regenerations: 0, invoiceSentAt: null };
    this.orders.set(o.id, o);
    this.updatedAt.set(o.id, new Date());
    return { ...o };
  }
  async get(id: string) {
    const o = this.orders.get(id);
    return o ? { ...o } : null;
  }
  async update(id: string, patch: OrderPatch) {
    const o = this.orders.get(id)!;
    Object.assign(o, patch);
    this.updatedAt.set(id, new Date());
    return { ...o };
  }
  async transition(id: string, to: OrderStatus) {
    const o = this.orders.get(id)!;
    assertTransition(o.status, to, { source: o.source });
    this.events.push({ orderId: id, from: o.status, to });
    o.status = to;
    this.updatedAt.set(id, new Date());
  }
  async latestOrderId(userId: string) {
    return [...this.orders.values()].reverse().find((o) => o.userId === userId)?.id ?? null;
  }
}

export class MemoryConversationRepo implements ConversationRepo {
  m = new Map<string, ConversationState>();
  at = new Map<string, Date>();
  async get(id: string) { const s = this.m.get(id); return s ? JSON.parse(JSON.stringify(s)) : null; }
  async save(id: string, s: ConversationState) { this.m.set(id, JSON.parse(JSON.stringify(s))); this.at.set(id, new Date()); }
  async clear(id: string) { this.m.delete(id); }
}

export class MemoryCounterStore implements CounterStore {
  m = new Map<string, number>();
  async get(k: string) { return this.m.get(k) ?? 0; }
  async incr(k: string) { const v = (this.m.get(k) ?? 0) + 1; this.m.set(k, v); return v; }
}

export class MemoryDeduper implements UpdateDeduper {
  seen = new Set<number>();
  at = new Map<number, Date>();
  async claim(id: number) { if (this.seen.has(id)) return false; this.seen.add(id); this.at.set(id, new Date()); return true; }
}
