import { IN_FLIGHT_STATUSES, MediaRef, RetentionRepo, UserOrderRow } from '../../src/privacy/types';
import { MemoryConversationRepo, MemoryDeduper, MemoryOrderGateway } from './memory';
import { MemoryPaymentsRepo } from './memory-payments';

export class MemoryRetentionRepo implements RetentionRepo {
  scrubRequested = new Set<string>();
  scrubbedAt = new Map<string, Date>();
  deletedUsers = new Set<string>();
  constructor(
    private readonly gw: MemoryOrderGateway,
    private readonly pay: MemoryPaymentsRepo,
    private readonly states: MemoryConversationRepo,
    private readonly deduper: MemoryDeduper,
  ) {}

  private idle(id: string) {
    return !(IN_FLIGHT_STATUSES as readonly string[]).includes(this.gw.orders.get(id)!.status);
  }
  private keys(id: string): string[] {
    const j = [...this.pay.jobs.values()].find((x) => x.orderId === id);
    return [...new Set([this.pay.media.get(id)?.key, j?.videoKey, j?.audioKey].filter((k): k is string => !!k))];
  }
  private hasText(id: string) {
    const o = this.gw.orders.get(id)!;
    return !!(o.script || o.childName || o.details || o.pronunciation);
  }

  async listExpiredMedia(now: Date, limit: number): Promise<MediaRef[]> {
    return [...this.pay.media.entries()].filter(([id, m]) => this.idle(id) && m.expiresAt < now).slice(0, limit).map(([id]) => ({ orderId: id, keys: this.keys(id) }));
  }
  async listTextExpired(cutoff: Date, limit: number) {
    return [...this.gw.orders.keys()].filter((id) => this.idle(id) && !this.scrubbedAt.has(id) && this.hasText(id) && (this.gw.updatedAt.get(id) as Date) < cutoff).slice(0, limit);
  }
  async listPendingErasure(limit: number): Promise<MediaRef[]> {
    return [...this.scrubRequested].filter((id) => this.idle(id)).slice(0, limit).map((id) => ({ orderId: id, keys: this.keys(id) }));
  }
  async listStaleDrafts(cutoff: Date, limit: number) {
    return [...this.gw.orders.values()].filter((o) => (o.status === 'DRAFT' || o.status === 'SCRIPT_REVIEW') && (this.gw.updatedAt.get(o.id) as Date) < cutoff).slice(0, limit).map((o) => o.id);
  }
  async scrubText(orderId: string, now: Date) {
    Object.assign(this.gw.orders.get(orderId)!, { childName: null, pronunciation: null, details: null, tone: null, script: null });
    this.scrubbedAt.set(orderId, now);
  }
  async clearMedia(orderId: string) {
    this.pay.media.delete(orderId);
    const j = [...this.pay.jobs.values()].find((x) => x.orderId === orderId);
    if (j) { j.audioKey = null; j.videoKey = null; }
  }
  async clearScrubRequested(orderId: string) { this.scrubRequested.delete(orderId); }
  async listUserOrders(userId: string): Promise<UserOrderRow[]> {
    return [...this.gw.orders.values()].filter((o) => o.userId === userId).map((o) => ({ orderId: o.id, status: o.status }));
  }
  async markScrubRequested(ids: string[]) { ids.forEach((i) => this.scrubRequested.add(i)); }
  async markUserDeleted(userId: string) { this.deletedUsers.add(userId); this.states.m.delete(userId); }
  async deleteProcessedUpdates(cutoff: Date) {
    let n = 0;
    for (const [id, at] of this.deduper.at) if (at < cutoff) { this.deduper.at.delete(id); this.deduper.seen.delete(id); n++; }
    return n;
  }
  async deleteStaleConversationStates(cutoff: Date) {
    let n = 0;
    for (const [id, at] of this.states.at) if (at < cutoff) { this.states.at.delete(id); this.states.m.delete(id); n++; }
    return n;
  }
}
