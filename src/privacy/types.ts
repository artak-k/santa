import type { OrderStatus } from '../orders/order-status';

/** Orders being generated right now must not lose their text or media under the worker's feet. */
export const IN_FLIGHT_STATUSES: readonly OrderStatus[] = ['PAID', 'GENERATING'];
export const OPEN_STATUSES: readonly OrderStatus[] = ['DRAFT', 'SCRIPT_REVIEW', 'AWAITING_PAYMENT'];

export interface MediaRef {
  orderId: string;
  /** Storage keys that still exist for this order (final video, voice file). */
  keys: string[];
}

export interface UserOrderRow {
  orderId: string;
  status: OrderStatus;
}

export const RETENTION_REPO = Symbol('RETENTION_REPO');
export interface RetentionRepo {
  /** Orders (not in flight) whose stored video is past its expiry. */
  listExpiredMedia(now: Date, limit: number): Promise<MediaRef[]>;
  /** Orders (not in flight, text not yet scrubbed) untouched since `cutoff`. */
  listTextExpired(cutoff: Date, limit: number): Promise<string[]>;
  /** Orders (not in flight) flagged by /deleteme that still hold text or media. */
  listPendingErasure(limit: number): Promise<MediaRef[]>;
  /** Drafts and script reviews nobody touched since `cutoff`. */
  listStaleDrafts(cutoff: Date, limit: number): Promise<string[]>;

  /** Nulls childName, pronunciation, details, tone and script; stamps textScrubbedAt. */
  scrubText(orderId: string, now: Date): Promise<void>;
  /** Forgets the storage keys (call only after the objects are really gone). */
  clearMedia(orderId: string): Promise<void>;
  clearScrubRequested(orderId: string): Promise<void>;

  listUserOrders(userId: string): Promise<UserOrderRow[]>;
  markScrubRequested(orderIds: string[]): Promise<void>;
  markUserDeleted(userId: string, now: Date): Promise<void>;

  deleteProcessedUpdates(cutoff: Date): Promise<number>;
  deleteStaleConversationStates(cutoff: Date): Promise<number>;
}

export const DATA_ERASER = Symbol('DATA_ERASER');
export interface DataEraser {
  /** /deleteme. `deferred` = orders still being generated: they are erased as soon as they finish. */
  eraseUser(userId: string): Promise<{ deferred: number }>;
}
