import type { OrderSource, OrderStatus } from '../orders/order-status';
import type { InvoiceData } from '../payments/types';

export const Step = {
  IDLE: 'IDLE',
  RESUME_CHOICE: 'RESUME_CHOICE',
  AWAIT_NAME: 'AWAIT_NAME',
  AWAIT_NAME_CONFIRM: 'AWAIT_NAME_CONFIRM',
  AWAIT_PRONUNCIATION: 'AWAIT_PRONUNCIATION',
  AWAIT_DETAILS: 'AWAIT_DETAILS',
  CHOOSE_MODE: 'CHOOSE_MODE',
  AWAIT_OWN_SCRIPT: 'AWAIT_OWN_SCRIPT',
  CHOOSE_TONE: 'CHOOSE_TONE',
  REVIEW: 'REVIEW',
  AWAIT_EDIT: 'AWAIT_EDIT',
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  CONFIRM_DELETE: 'CONFIRM_DELETE',
} as const;
export type Step = (typeof Step)[keyof typeof Step];

export interface ConversationState {
  step: Step;
  orderId: string | null;
  data: { candidate?: string; resumeStep?: Step };
}

/** Transport-agnostic incoming event (the Telegram adapter converts updates into these). */
export type Incoming =
  | { kind: 'command'; command: string; args?: string }
  | { kind: 'text'; text: string }
  | { kind: 'callback'; data: string }
  | { kind: 'other' };

export interface Actor {
  tgUserId: string;
}

export interface Button {
  text: string;
  data: string;
}

export interface Reply {
  text: string;
  buttons?: Button[][];
  audio?: { data: Buffer; mimeType: string; filename: string };
  /** A Telegram Stars invoice (text is ignored for invoices). */
  invoice?: InvoiceData;
}

export type Send = (reply: Reply) => Promise<void>;

export interface OrderRecord {
  id: string;
  userId: string;
  status: OrderStatus;
  source: OrderSource;
  priceStars: number;
  childName: string | null;
  pronunciation: string | null;
  details: string | null;
  tone: string | null;
  script: string | null;
  regenerations: number;
  invoiceSentAt: Date | null;
}

export type OrderPatch = Partial<Pick<OrderRecord, 'childName' | 'pronunciation' | 'details' | 'tone' | 'script' | 'regenerations' | 'invoiceSentAt'>>;

export const ORDER_GATEWAY = Symbol('ORDER_GATEWAY');
export interface OrderGateway {
  ensureUser(tgUserId: string): Promise<{ id: string }>;
  /** Latest order that is still being composed or awaiting payment. */
  findOpenOrder(userId: string): Promise<OrderRecord | null>;
  createDraft(userId: string, priceStars: number): Promise<OrderRecord>;
  get(orderId: string): Promise<OrderRecord | null>;
  update(orderId: string, patch: OrderPatch): Promise<OrderRecord>;
  transition(orderId: string, to: OrderStatus, reason?: string): Promise<void>;
  latestOrderId(userId: string): Promise<string | null>;
}

export const CONVERSATION_REPO = Symbol('CONVERSATION_REPO');
export interface ConversationRepo {
  get(userId: string): Promise<ConversationState | null>;
  save(userId: string, state: ConversationState): Promise<void>;
  clear(userId: string): Promise<void>;
}

export { COUNTER_STORE } from '../common/counter';
export type { CounterStore } from '../common/counter';

export const UPDATE_DEDUPER = Symbol('UPDATE_DEDUPER');
export interface UpdateDeduper {
  /** true if this update_id has not been seen before (and is now claimed). */
  claim(updateId: number): Promise<boolean>;
}
