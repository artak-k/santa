// Mirrors the Prisma enums so domain logic has no dependency on the generated client.
export const OrderStatus = {
  DRAFT: 'DRAFT',
  SCRIPT_REVIEW: 'SCRIPT_REVIEW',
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  PAID: 'PAID',
  GENERATING: 'GENERATING',
  READY: 'READY',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  FAILED: 'FAILED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED',
} as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

export const OrderSource = { PAID: 'PAID', ADMIN_COMP: 'ADMIN_COMP', CREDIT: 'CREDIT' } as const;
export type OrderSource = (typeof OrderSource)[keyof typeof OrderSource];
