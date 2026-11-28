import type { Send } from '../conversation/types';

// ------------------------------------------------------------------ audit
export type AuditOutcome = 'ATTEMPT' | 'OK' | 'ERROR' | 'INVALID' | 'DENIED';

export interface AuditEntry {
  actorTgId: string;
  action: string;
  targetType?: string;
  targetId?: string;
  /** Ids and numbers only. Anything else is redacted before it gets here. */
  meta?: Record<string, string | number | boolean | null>;
}

export const AUDIT_REPO = Symbol('AUDIT_REPO');
export interface AuditRepo {
  /** Written BEFORE the command runs, so even a crash leaves a trace. */
  begin(entry: AuditEntry): Promise<string>;
  finish(id: string, outcome: AuditOutcome, meta?: Record<string, string | number | boolean | null>): Promise<void>;
}

// ------------------------------------------------------------ admin queries
export interface OrderSummary {
  id: string;
  status: string;
  source: string;
  priceStars: number;
  createdAt: Date;
  regenerations: number;
  job: { status: string; attempts: number; lastErrorCode: string | null; runNumber: number } | null;
  payments: Array<{ status: string; amountStars: number; refundReason: string | null }>;
  events: Array<{ from: string | null; to: string; reason: string | null; actorType: string; at: Date }>;
}
export interface FailedRow {
  orderId: string;
  source: string;
  attempts: number;
  lastErrorCode: string | null;
  updatedAt: Date;
}
export interface RefundAttentionRow {
  orderId: string;
  refundReason: string | null;
  attempts: number;
  lastRefundError: string | null;
}
export interface StatsSummary {
  since: Date;
  created: number;
  ordersByStatus: Record<string, number>;
  acceptedPayments: number;
  starsAccepted: number;
  refunded: number;
  refundOpen: number;
  compOrders: number;
  creditOrders: number;
  creditsOutstanding: number;
}

export const ADMIN_REPO = Symbol('ADMIN_REPO');
export interface AdminRepo {
  resolveOrderId(ref: string): Promise<{ ok: true; id: string } | { ok: false; reason: 'not_found' | 'ambiguous' }>;
  describeOrder(orderId: string): Promise<OrderSummary | null>;
  listFailed(limit: number): Promise<{ orders: FailedRow[]; refunds: RefundAttentionRow[] }>;
  stats(since: Date): Promise<StatsSummary>;
  grantCredits(grantedByTgId: string, tgUserId: string, n: number): Promise<{ balance: number }>;
  revokeCredits(tgUserId: string): Promise<{ revoked: number }>;
}

// ---------------------------------------------------------------- ports
export const ADMIN_PORT = Symbol('ADMIN_PORT');
export interface AdminPort {
  /**
   * Runs an admin command. Returns false when the caller is not an admin (or the command is not an
   * admin command): the conversation then answers exactly as for any unknown command, so non-admins
   * learn nothing about these commands.
   */
  handle(actor: { tgUserId: string }, command: string, args: string, send: Send): Promise<boolean>;
}

export type FreeStart =
  | { started: true; source: 'ADMIN_COMP' | 'CREDIT'; creditsLeft: number | null }
  | { started: false; reason: 'NO_ENTITLEMENT' | 'DAILY_CAP' | 'ORDER_STATE' };

export const ENTITLEMENT_PORT = Symbol('ENTITLEMENT_PORT');
export interface EntitlementPort {
  /** Starts generation for free if (and only if) the user is an admin or has a credit. Never creates an invoice or payment. */
  startFreeOrder(input: { orderId: string; tgUserId: string }): Promise<FreeStart>;
}
