import { TRANSITIONS, assertTransition, canTransition, InvalidTransitionError } from './order-state-machine';
import { OrderSource, OrderStatus } from './order-status';

const ALL = Object.values(OrderStatus);
const ctx = { source: OrderSource.PAID } as const;

/** Allowed pairs for a PAID-source order, derived independently of the table's implementation. */
const ALLOWED_PAID: Array<[OrderStatus, OrderStatus]> = [
  ['DRAFT', 'SCRIPT_REVIEW'], ['DRAFT', 'CANCELLED'], ['DRAFT', 'EXPIRED'],
  ['SCRIPT_REVIEW', 'DRAFT'], ['SCRIPT_REVIEW', 'AWAITING_PAYMENT'], ['SCRIPT_REVIEW', 'CANCELLED'], ['SCRIPT_REVIEW', 'EXPIRED'],
  ['AWAITING_PAYMENT', 'SCRIPT_REVIEW'], ['AWAITING_PAYMENT', 'PAID'], ['AWAITING_PAYMENT', 'CANCELLED'], ['AWAITING_PAYMENT', 'EXPIRED'],
  ['PAID', 'GENERATING'], ['PAID', 'REFUND_PENDING'],
  ['GENERATING', 'READY'], ['GENERATING', 'FAILED'],
  ['FAILED', 'GENERATING'], ['FAILED', 'REFUND_PENDING'],
  ['READY', 'REFUND_PENDING'],
  ['REFUND_PENDING', 'REFUNDED'], ['REFUND_PENDING', 'FAILED'],
  ['CANCELLED', 'REFUND_PENDING'], ['EXPIRED', 'REFUND_PENDING'],
] as Array<[OrderStatus, OrderStatus]>;

describe('order state machine', () => {
  it('covers every status in the table', () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...ALL].sort());
  });

  it.each(ALLOWED_PAID)('allows %s -> %s (paid order)', (from, to) => {
    expect(canTransition(from, to, ctx)).toBe(true);
    expect(() => assertTransition(from, to, ctx)).not.toThrow();
  });

  it('forbids every pair that is not explicitly allowed (paid order)', () => {
    const allowed = new Set(ALLOWED_PAID.map(([f, t]) => `${f}>${t}`));
    for (const from of ALL) {
      for (const to of ALL) {
        if (allowed.has(`${from}>${to}`)) continue;
        expect({ from, to, ok: canTransition(from, to, ctx) }).toEqual({ from, to, ok: false });
      }
    }
  });

  it('never leaves REFUNDED and never skips payment', () => {
    for (const to of ALL) expect(canTransition('REFUNDED', to, ctx)).toBe(false);
    expect(canTransition('DRAFT', 'PAID', ctx)).toBe(false);
    expect(canTransition('SCRIPT_REVIEW', 'PAID', ctx)).toBe(false);
    expect(canTransition('DRAFT', 'GENERATING', ctx)).toBe(false);
    expect(canTransition('AWAITING_PAYMENT', 'GENERATING', ctx)).toBe(false);
  });

  it('does not allow GENERATING -> GENERATING (retries live in the job)', () => {
    expect(canTransition('GENERATING', 'GENERATING', ctx)).toBe(false);
  });

  it('paid orders must pass through AWAITING_PAYMENT', () => {
    expect(canTransition('SCRIPT_REVIEW', 'PAID', { source: OrderSource.PAID })).toBe(false);
    expect(canTransition('SCRIPT_REVIEW', 'AWAITING_PAYMENT', { source: OrderSource.PAID })).toBe(true);
  });

  it.each([OrderSource.ADMIN_COMP, OrderSource.CREDIT])('%s orders skip the invoice entirely', (source) => {
    expect(canTransition('SCRIPT_REVIEW', 'PAID', { source })).toBe(true);
    expect(canTransition('SCRIPT_REVIEW', 'AWAITING_PAYMENT', { source })).toBe(false);
    expect(canTransition('AWAITING_PAYMENT', 'PAID', { source })).toBe(false);
  });

  it('throws a typed error with from/to', () => {
    try {
      assertTransition('DRAFT', 'READY', ctx);
      fail('should throw');
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidTransitionError);
      expect((e as InvalidTransitionError).from).toBe('DRAFT');
      expect((e as InvalidTransitionError).to).toBe('READY');
    }
  });

  it('late payments on cancelled/expired orders can go to refund', () => {
    expect(canTransition('CANCELLED', 'REFUND_PENDING', ctx)).toBe(true);
    expect(canTransition('EXPIRED', 'REFUND_PENDING', ctx)).toBe(true);
  });
});
