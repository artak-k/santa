import { OrderSource, OrderStatus } from './order-status';

const S = OrderStatus;

/** Single source of truth for allowed order transitions. Anything not listed is forbidden. */
export const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  [S.DRAFT]: [S.SCRIPT_REVIEW, S.CANCELLED, S.EXPIRED],
  // SCRIPT_REVIEW -> PAID is the comped path (admin / credit), guarded in checkTransition.
  [S.SCRIPT_REVIEW]: [S.DRAFT, S.AWAITING_PAYMENT, S.PAID, S.CANCELLED, S.EXPIRED],
  [S.AWAITING_PAYMENT]: [S.SCRIPT_REVIEW, S.PAID, S.CANCELLED, S.EXPIRED],
  [S.PAID]: [S.GENERATING, S.REFUND_PENDING],
  // Retries happen inside the job (attempt counter), not as status changes.
  [S.GENERATING]: [S.READY, S.FAILED],
  [S.FAILED]: [S.GENERATING, S.REFUND_PENDING],
  [S.READY]: [S.REFUND_PENDING],
  [S.REFUND_PENDING]: [S.REFUNDED, S.FAILED],
  // A payment can land after cancel/expiry (race); it must be refundable.
  [S.CANCELLED]: [S.REFUND_PENDING],
  [S.EXPIRED]: [S.REFUND_PENDING],
  [S.REFUNDED]: [],
};

export interface TransitionContext {
  source: OrderSource;
}

export class InvalidTransitionError extends Error {
  constructor(
    public readonly from: OrderStatus,
    public readonly to: OrderStatus,
    public readonly reason: string,
  ) {
    super(`Invalid order transition ${from} -> ${to}: ${reason}`);
    this.name = 'InvalidTransitionError';
  }
}

/** Returns null if allowed, otherwise a short reason. */
export function checkTransition(from: OrderStatus, to: OrderStatus, ctx: TransitionContext): string | null {
  if (!TRANSITIONS[from]?.includes(to)) return 'transition not allowed';

  if (to === S.AWAITING_PAYMENT && ctx.source !== OrderSource.PAID) {
    return 'comped orders never get an invoice';
  }
  if (to === S.PAID && from === S.AWAITING_PAYMENT && ctx.source !== OrderSource.PAID) {
    return 'only PAID-source orders go through AWAITING_PAYMENT';
  }
  if (to === S.PAID && from === S.SCRIPT_REVIEW && ctx.source === OrderSource.PAID) {
    return 'paid orders must pass through AWAITING_PAYMENT';
  }
  return null;
}

export const canTransition = (from: OrderStatus, to: OrderStatus, ctx: TransitionContext) =>
  checkTransition(from, to, ctx) === null;

export function assertTransition(from: OrderStatus, to: OrderStatus, ctx: TransitionContext): void {
  const problem = checkTransition(from, to, ctx);
  if (problem) throw new InvalidTransitionError(from, to, problem);
}
