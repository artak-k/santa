import type { OrderSource, OrderStatus } from '../orders/order-status';

export type PaymentStatus = 'ACCEPTED' | 'REFUND_PENDING' | 'REFUNDED' | 'REFUND_FAILED';

/** Refund reasons that concern the ORDER (the order moves REFUND_PENDING -> REFUNDED). The rest are payment-only. */
export const ORDER_LEVEL_REFUND_REASONS = ['late_payment', 'order_refund'] as const;

export class UniqueViolationError extends Error {
  constructor() {
    super('unique constraint violated');
    this.name = 'UniqueViolationError';
  }
}

export interface PayOrder {
  id: string;
  userId: string;
  creditGrantId: string | null;
  status: OrderStatus;
  source: OrderSource;
  priceStars: number;
  invoiceSentAt: Date | null;
  childName: string | null;
  /** Telegram user id of the order owner. */
  userTgId: string;
}

export interface PaymentRecord {
  id: string;
  orderId: string;
  chargeId: string;
  payerTgId: string;
  amountStars: number;
  currency: string;
  status: PaymentStatus;
  refundReason: string | null;
  refundAttempts: number;
}

export interface NewPayment {
  orderId: string;
  chargeId: string;
  providerChargeId?: string;
  payerTgId: string;
  amountStars: number;
  currency: string;
  status: PaymentStatus;
  refundReason?: string;
}

export interface PaymentPatch {
  status?: PaymentStatus;
  refundReason?: string | null;
  refundAttempts?: number;
  lastRefundError?: string | null;
  refundedAt?: Date | null;
}

export interface PaymentsTx {
  /** SELECT ... FOR UPDATE. Serializes everything that touches this order's payment state. */
  lockOrder(orderId: string): Promise<PayOrder | null>;
  findPaymentByCharge(chargeId: string): Promise<PaymentRecord | null>;
  findAccepted(orderId: string): Promise<PaymentRecord | null>;
  getPayment(paymentId: string): Promise<PaymentRecord | null>;
  /** Throws UniqueViolationError if the charge id already exists. */
  createPayment(p: NewPayment): Promise<PaymentRecord>;
  updatePayment(paymentId: string, patch: PaymentPatch): Promise<void>;
  /** Validated order transition (the only way order status changes). */
  transition(orderId: string, to: OrderStatus, reason: string): Promise<void>;
  ensureJob(orderId: string): Promise<{ id: string; created: boolean; runNumber: number }>;
  /** Admin retry: job back to QUEUED with a new run number. Returns null if the order has no job. */
  requeueJob(orderId: string): Promise<{ id: string; runNumber: number } | null>;
  /** Marks how an order is fulfilled. Only the free-generation flow may change this. */
  setOrderSource(orderId: string, source: OrderSource, creditGrantId: string | null): Promise<void>;
  /** Atomically takes one free credit (compare-and-set), or returns null when the user has none. */
  consumeCredit(userId: string): Promise<{ grantId: string; left: number } | null>;
  /** Gives one credit back (ignored if the grant was revoked). */
  restoreCredit(grantId: string): Promise<boolean>;
  getJob(orderId: string): Promise<JobRecord | null>;
  updateJob(orderId: string, patch: JobPatch): Promise<void>;
  setOrderMedia(orderId: string, mediaKey: string, expiresAt: Date): Promise<void>;
}

export type JobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';
export interface JobRecord {
  id: string;
  orderId: string;
  status: JobStatus;
  attempts: number;
  stage: string | null;
  audioKey: string | null;
  videoKey: string | null;
  deliveredAt: Date | null;
  lastErrorCode: string | null;
  runNumber: number;
}
export type JobPatch = Partial<Pick<JobRecord, 'status' | 'attempts' | 'stage' | 'audioKey' | 'videoKey' | 'deliveredAt' | 'lastErrorCode'>>;

export const PAYMENTS_REPO = Symbol('PAYMENTS_REPO');
export interface PaymentsRepo {
  tx<T>(fn: (tx: PaymentsTx) => Promise<T>): Promise<T>;
  /** One plain indexed read, used by pre-checkout (must stay fast). */
  readOrder(orderId: string): Promise<PayOrder | null>;
  getPayment(paymentId: string): Promise<PaymentRecord | null>;
  listByOrder(orderId: string): Promise<PaymentRecord[]>;
  listRefundable(olderThan: Date, maxAttempts: number, limit: number): Promise<PaymentRecord[]>;
  listStaleInvoices(cutoff: Date, limit: number): Promise<Array<{ id: string }>>;
  listQueuedJobs(olderThan: Date, limit: number): Promise<Array<{ id: string; orderId: string; runNumber: number }>>;
}

export type RefundErrorKind = 'ALREADY_REFUNDED' | 'TRANSIENT' | 'PERMANENT' | 'UNAVAILABLE';
export class RefundError extends Error {
  constructor(
    public readonly kind: RefundErrorKind,
    message?: string,
  ) {
    super(message ?? kind);
    this.name = 'RefundError';
  }
}

export type DeliveryErrorKind = 'BLOCKED' | 'TRANSIENT' | 'TOO_LARGE' | 'PERMANENT' | 'UNAVAILABLE';
export class DeliveryError extends Error {
  constructor(
    public readonly kind: DeliveryErrorKind,
    message?: string,
  ) {
    super(message ?? kind);
    this.name = 'DeliveryError';
  }
  get retryable() {
    return this.kind === 'TRANSIENT' || this.kind === 'UNAVAILABLE';
  }
}

export interface BridgeButton {
  text: string;
  data: string;
}

export const TELEGRAM_BRIDGE = Symbol('TELEGRAM_BRIDGE');
/** What the payment layer needs from Telegram. Bound by TelegramService at boot (avoids a module cycle). */
export interface TelegramBridge {
  refundStarPayment(payerTgId: string, chargeId: string): Promise<void>;
  sendText(tgUserId: string, text: string, buttons?: BridgeButton[][]): Promise<void>;
  /** Throws DeliveryError. */
  sendVideo(tgUserId: string, video: Buffer, opts: { caption: string; filename: string; durationSeconds?: number }): Promise<void>;
  /** Sends a message with NO user content to every configured admin. */
  alertAdmins(text: string): Promise<void>;
}

/** BullMQ ignores a job id it already holds, so each run of a job gets its own id. Run 1 keeps the plain id. */
export const queueJobId = (jobId: string, runNumber: number) => (runNumber <= 1 ? jobId : `${jobId}-r${runNumber}`);

export const GENERATION_QUEUE = Symbol('GENERATION_QUEUE');
export interface GenerationQueue {
  /** Idempotent per jobId: enqueueing the same job twice must not create two jobs. */
  enqueue(job: { jobId: string; orderId: string }): Promise<void>;
}

export interface InvoiceData {
  title: string;
  description: string;
  /** Opaque: only the order id. No names, no text. */
  payload: string;
  priceStars: number;
  label: string;
}

export const PAYMENT_PORT = Symbol('PAYMENT_PORT');
/** The slice of payments that the conversation needs. */
export interface PaymentPort {
  buildInvoice(order: { id: string; priceStars: number; childName: string | null }): InvoiceData;
  refundByUser(orderId: string, tgUserId: string): Promise<'refunded' | 'pending' | 'not_available'>;
}

export type PaymentOutcome =
  | { kind: 'paid'; orderId: string; paymentId: string; jobId: string }
  | { kind: 'duplicate' }
  | { kind: 'refund'; orderId: string | null; paymentId: string | null; reason: string }
  | { kind: 'orphan' };

export type PreCheckoutResult = { ok: true } | { ok: false; error: string };
