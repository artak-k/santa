import { PaymentRecordingError } from '../src/payments/payments.service';
import { RefundError, UniqueViolationError } from '../src/payments/types';
import { OrderStatus } from '../src/orders/order-status';
import { makeHarness } from './support/harness';

type H = ReturnType<typeof makeHarness>;
const TG = '1001';

/** Creates an order for TG and walks it to the requested status through the real state machine. */
async function order(h: H, to: OrderStatus = 'AWAITING_PAYMENT', tg = TG) {
  const user = await h.gateway.ensureUser(tg);
  const o = await h.gateway.createDraft(user.id, 330);
  await h.gateway.update(o.id, { childName: 'Անի', script: 'Բարև, սիրելի Անի։ Շնորհավոր Նոր տարի։' });
  const path: Record<string, OrderStatus[]> = {
    DRAFT: [],
    SCRIPT_REVIEW: ['SCRIPT_REVIEW'],
    AWAITING_PAYMENT: ['SCRIPT_REVIEW', 'AWAITING_PAYMENT'],
    CANCELLED: ['CANCELLED'],
    EXPIRED: ['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'EXPIRED'],
  };
  for (const s of path[to]) await h.gateway.transition(o.id, s);
  await h.gateway.update(o.id, { invoiceSentAt: new Date(h.now.value) });
  return o.id;
}
const pay = (orderId: string, over: Record<string, unknown> = {}) => ({
  tgUserId: TG, payload: `o:${orderId}`, currency: 'XTR', totalAmount: 330, chargeId: 'charge-1', providerChargeId: 'p-1', ...over,
});
const pre = (orderId: string, over: Record<string, unknown> = {}) => ({ tgUserId: TG, payload: `o:${orderId}`, currency: 'XTR', totalAmount: 330, ...over });
const status = (h: H, id: string) => h.gateway.orders.get(id)!.status;

describe('invoice', () => {
  it('payload is opaque (order id only) and within Telegram limits', async () => {
    const h = makeHarness();
    const id = await order(h);
    const inv = h.payments.buildInvoice({ id, priceStars: 330, childName: 'Անի' });
    expect(inv.payload).toBe(`o:${id}`);
    expect(Buffer.byteLength(inv.payload)).toBeLessThanOrEqual(128);
    expect(inv.payload).not.toContain('Անի');
    expect(inv.title.length).toBeLessThanOrEqual(32);
    expect(inv.description.length).toBeLessThanOrEqual(255);
    expect(inv.priceStars).toBe(330);
  });
});

describe('pre-checkout', () => {
  it('approves a valid, current invoice using ONE plain read (no transaction)', async () => {
    const h = makeHarness();
    const id = await order(h);
    const before = h.payRepo.txCount;
    expect(await h.payments.preCheckout(pre(id))).toEqual({ ok: true });
    expect(h.payRepo.txCount).toBe(before);
  });

  it.each([
    ['wrong amount', { totalAmount: 1 }],
    ['wrong currency', { currency: 'USD' }],
    ['someone else paying', { tgUserId: '999' }],
    ['garbage payload', { payload: 'hello' }],
    ['unknown order', { payload: 'o:00000000-0000-0000-0000-000000000000' }],
    ['payload with injection', { payload: "o:1' OR '1'='1" }],
  ])('rejects %s with an Armenian message', async (_n, over) => {
    const h = makeHarness();
    const id = await order(h);
    const r = await h.payments.preCheckout(pre(id, over));
    expect(r).toEqual({ ok: false, error: h.t('pay_error_unavailable') });
  });

  it.each(['DRAFT', 'SCRIPT_REVIEW', 'CANCELLED'] as const)('rejects an order in %s', async (st) => {
    const h = makeHarness();
    const id = await order(h, st);
    expect((await h.payments.preCheckout(pre(id))).ok).toBe(false);
  });

  it('rejects an expired order and a stale invoice (TTL), even before the sweeper runs', async () => {
    const h = makeHarness({ env: { INVOICE_TTL_MINUTES: '60' } });
    const expired = await order(h, 'EXPIRED');
    expect(await h.payments.preCheckout(pre(expired))).toEqual({ ok: false, error: h.t('pay_error_expired') });
    const fresh = await order(h);
    h.now.value = new Date(h.now.value.getTime() + 61 * 60_000);
    expect(await h.payments.preCheckout(pre(fresh))).toEqual({ ok: false, error: h.t('pay_error_expired') });
  });

  it('rejects an already paid order', async () => {
    const h = makeHarness();
    const id = await order(h);
    await h.payments.onSuccessfulPayment(pay(id));
    expect(await h.payments.preCheckout(pre(id))).toEqual({ ok: false, error: h.t('pay_error_already_paid') });
  });

  it('never throws: a DB failure becomes a polite temporary error', async () => {
    const h = makeHarness();
    const id = await order(h);
    jest.spyOn(h.payRepo, 'readOrder').mockRejectedValueOnce(new Error('db down'));
    expect(await h.payments.preCheckout(pre(id))).toEqual({ ok: false, error: h.t('pay_error_temporary') });
  });
});

describe('successful payment', () => {
  it('moves the order to PAID, stores the charge id, creates exactly one job and one enqueue', async () => {
    const h = makeHarness();
    const id = await order(h);
    const out = await h.payments.onSuccessfulPayment(pay(id));
    expect(out).toMatchObject({ kind: 'paid', orderId: id });
    expect(status(h, id)).toBe('PAID');
    expect(h.payRepo.payments).toHaveLength(1);
    expect(h.payRepo.payments[0]).toMatchObject({ chargeId: 'charge-1', status: 'ACCEPTED', amountStars: 330, currency: 'XTR', payerTgId: TG });
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.jobs.size).toBe(1);
    expect(h.bridge.texts).toEqual([{ to: TG, text: h.t('payment_success') }]);
    expect(h.gateway.events.map((e) => e.to)).toEqual(['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'PAID']);
  });

  it('IDEMPOTENT: replaying the same update many times changes nothing', async () => {
    const h = makeHarness();
    const id = await order(h);
    const first = await h.payments.onSuccessfulPayment(pay(id));
    for (let i = 0; i < 5; i++) expect(await h.payments.onSuccessfulPayment(pay(id))).toEqual({ kind: 'duplicate' });
    expect(first.kind).toBe('paid');
    expect(h.payRepo.payments).toHaveLength(1);
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.adds).toBe(1);
    expect(h.bridge.texts).toHaveLength(1);
    expect(h.bridge.refunds).toHaveLength(0);
    expect(h.gateway.events.filter((e) => e.to === 'PAID')).toHaveLength(1);
  });

  it('layer 1 of idempotency works on its own: a known charge id never even tries to create a payment', async () => {
    const h = makeHarness();
    const id = await order(h);
    await h.payments.onSuccessfulPayment(pay(id));
    h.payRepo.createPaymentHook = () => { throw new Error('must not be reached'); }; // the DB backstop is disabled
    expect(await h.payments.onSuccessfulPayment(pay(id))).toEqual({ kind: 'duplicate' });
  });

  it('IDEMPOTENT under concurrency: 8 simultaneous deliveries create one payment and one job', async () => {
    const h = makeHarness();
    const id = await order(h);
    const results = await Promise.all(Array.from({ length: 8 }, () => h.payments.onSuccessfulPayment(pay(id))));
    expect(results.filter((r) => r.kind === 'paid')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'duplicate')).toHaveLength(7);
    expect(h.payRepo.payments).toHaveLength(1);
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.adds).toBe(1);
  });

  it('unique-constraint backstop: a lost race on the charge id is a duplicate, not an error or a double grant', async () => {
    const h = makeHarness();
    const id = await order(h);
    h.payRepo.createPaymentHook = () => { throw new UniqueViolationError(); };
    expect(await h.payments.onSuccessfulPayment(pay(id))).toEqual({ kind: 'duplicate' });
    expect(status(h, id)).toBe('AWAITING_PAYMENT'); // rolled back, nothing granted by this delivery
    expect(h.payRepo.jobs.size).toBe(0);
  });

  it('the order is only granted after the payment update, never by pre-checkout alone', async () => {
    const h = makeHarness();
    const id = await order(h);
    await h.payments.preCheckout(pre(id));
    expect(status(h, id)).toBe('AWAITING_PAYMENT');
    expect(h.payRepo.jobs.size).toBe(0);
    expect(h.payRepo.payments).toHaveLength(0);
  });

  it('retries a transient DB failure and then succeeds exactly once', async () => {
    const h = makeHarness();
    const id = await order(h);
    h.payRepo.failNextTx.push(new Error('connection reset'), new Error('connection reset'));
    expect((await h.payments.onSuccessfulPayment(pay(id))).kind).toBe('paid');
    expect(h.sleeps).toEqual([250, 1000]);
    expect(h.payRepo.payments).toHaveLength(1);
    expect(h.queue.adds).toBe(1);
  });

  it('if recording keeps failing: alerts admins with the charge id and throws (money is never silently lost)', async () => {
    const h = makeHarness();
    const id = await order(h);
    h.payRepo.failNextTx.push(new Error('x'), new Error('x'), new Error('x'));
    await expect(h.payments.onSuccessfulPayment(pay(id))).rejects.toBeInstanceOf(PaymentRecordingError);
    expect(h.bridge.alerts[0]).toContain('PAYMENT NOT RECORDED');
    expect(h.bridge.alerts[0]).toContain('charge-1');
    // A later redelivery still works (nothing was half-applied).
    expect((await h.payments.onSuccessfulPayment(pay(id))).kind).toBe('paid');
  });

  it('a failed queue enqueue does not lose the payment; the sweeper can requeue the committed job', async () => {
    const h = makeHarness();
    const id = await order(h);
    h.queue.failNext = 1;
    expect((await h.payments.onSuccessfulPayment(pay(id))).kind).toBe('paid');
    expect(status(h, id)).toBe('PAID');
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.jobs.size).toBe(0);
    expect(h.bridge.texts[0].text).toBe(h.t('payment_success'));
  });
});

describe('payments that must be refunded', () => {
  it.each(['CANCELLED', 'EXPIRED'] as const)('late payment on a %s order: no job, order -> REFUND_PENDING -> REFUNDED', async (st) => {
    const h = makeHarness();
    const id = await order(h, st);
    const out = await h.payments.onSuccessfulPayment(pay(id));
    expect(out).toMatchObject({ kind: 'refund', reason: 'late_payment' });
    expect(h.payRepo.jobs.size).toBe(0);
    expect(h.queue.adds).toBe(0);
    expect(h.bridge.refunds).toEqual([{ payer: TG, charge: 'charge-1' }]);
    expect(status(h, id)).toBe('REFUNDED');
    expect(h.payRepo.payments[0].status).toBe('REFUNDED');
    expect(h.bridge.texts.map((t) => t.text)).toEqual([h.t('payment_refunding'), h.t('refund_done')]);
  });

  it('a second charge for an already paid order is refunded; the order and its single job are untouched', async () => {
    const h = makeHarness();
    const id = await order(h);
    await h.payments.onSuccessfulPayment(pay(id));
    const out = await h.payments.onSuccessfulPayment(pay(id, { chargeId: 'charge-2' }));
    expect(out).toMatchObject({ kind: 'refund', reason: 'duplicate_charge' });
    expect(status(h, id)).toBe('PAID');
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.adds).toBe(1);
    expect(h.payRepo.payments.map((p) => [p.chargeId, p.status])).toEqual([['charge-1', 'ACCEPTED'], ['charge-2', 'REFUNDED']]);
    expect(h.bridge.refunds).toEqual([{ payer: TG, charge: 'charge-2' }]);
  });

  it('two different charges racing for one order: exactly one wins, the other is refunded', async () => {
    const h = makeHarness();
    const id = await order(h);
    const [a, b] = await Promise.all([h.payments.onSuccessfulPayment(pay(id, { chargeId: 'A' })), h.payments.onSuccessfulPayment(pay(id, { chargeId: 'B' }))]);
    expect([a.kind, b.kind].sort()).toEqual(['paid', 'refund']);
    expect(h.payRepo.payments.filter((p) => p.status === 'ACCEPTED')).toHaveLength(1);
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.bridge.refunds).toHaveLength(1);
  });

  it('wrong amount or currency is recorded and refunded, never granted', async () => {
    const h = makeHarness();
    const id = await order(h);
    const out = await h.payments.onSuccessfulPayment(pay(id, { totalAmount: 5 }));
    expect(out).toMatchObject({ kind: 'refund', reason: 'amount_mismatch' });
    expect(status(h, id)).toBe('AWAITING_PAYMENT');
    expect(h.payRepo.jobs.size).toBe(0);
  });

  it('a payment for an unknown order is refunded without a DB row and admins are alerted', async () => {
    const h = makeHarness();
    const out = await h.payments.onSuccessfulPayment(pay('x', { payload: 'o:00000000-0000-0000-0000-000000000000', chargeId: 'ghost' }));
    expect(out.kind).toBe('orphan');
    expect(h.bridge.refunds).toEqual([{ payer: TG, charge: 'ghost' }]);
    expect(h.bridge.alerts[0]).toContain('unknown order');
    expect(h.payRepo.payments).toHaveLength(0);
  });
});

describe('refund processing', () => {
  async function lateOrder(h: H) {
    const id = await order(h, 'CANCELLED');
    h.bridge.refundErrors.push(new RefundError('TRANSIENT'));
    await h.payments.onSuccessfulPayment(pay(id));
    return id;
  }

  it('a transient Telegram failure leaves the payment REFUND_PENDING and counts the attempt', async () => {
    const h = makeHarness();
    const id = await lateOrder(h);
    expect(h.payRepo.payments[0]).toMatchObject({ status: 'REFUND_PENDING', refundAttempts: 1 });
    expect(status(h, id)).toBe('REFUND_PENDING');
    expect(h.bridge.refunds).toHaveLength(0);
  });

  it('the sweeper retries it later and finishes the refund', async () => {
    const h = makeHarness();
    const id = await lateOrder(h);
    const { MaintenanceService } = await import('../src/payments/maintenance.service');
    const m = new MaintenanceService(h.payRepo, h.payments, h.queue, h.cfg);
    const later = new Date(Date.now() + 10 * 60_000);
    h.payRepo.payments.forEach((p) => (p.updatedAt = new Date(0)));
    await m.retryRefunds(later);
    expect(h.bridge.refunds).toHaveLength(1);
    expect(status(h, id)).toBe('REFUNDED');
  });

  it('gives up after REFUND_MAX_ATTEMPTS: REFUND_FAILED, admins alerted, user told', async () => {
    const h = makeHarness({ env: { REFUND_MAX_ATTEMPTS: '2' } });
    const id = await order(h, 'CANCELLED');
    h.bridge.refundErrors.push(new RefundError('TRANSIENT'), new RefundError('TRANSIENT'));
    await h.payments.onSuccessfulPayment(pay(id));
    await h.payments.processRefund(h.payRepo.payments[0].id);
    expect(h.payRepo.payments[0].status).toBe('REFUND_FAILED');
    expect(h.bridge.alerts.some((a) => a.includes('REFUND FAILED'))).toBe(true);
    expect(h.bridge.texts.some((t) => t.text === h.t('refund_failed_user'))).toBe(true);
    expect(status(h, id)).toBe('REFUND_PENDING'); // never marked REFUNDED when it was not
  });

  it('a permanent error fails immediately', async () => {
    const h = makeHarness();
    const id = await order(h, 'CANCELLED');
    h.bridge.refundErrors.push(new RefundError('PERMANENT'));
    await h.payments.onSuccessfulPayment(pay(id));
    expect(h.payRepo.payments[0].status).toBe('REFUND_FAILED');
  });

  it('"already refunded" from Telegram counts as success', async () => {
    const h = makeHarness();
    const id = await order(h, 'CANCELLED');
    h.bridge.alreadyRefunded.add('charge-1');
    await h.payments.onSuccessfulPayment(pay(id));
    expect(h.payRepo.payments[0].status).toBe('REFUNDED');
    expect(status(h, id)).toBe('REFUNDED');
  });

  it('processing the same refund concurrently refunds once and finishes once', async () => {
    const h = makeHarness();
    const id = await order(h, 'CANCELLED');
    h.bridge.refundErrors.push(new RefundError('TRANSIENT'));
    await h.payments.onSuccessfulPayment(pay(id));
    h.bridge.refundDelayMs = 5;
    const pid = h.payRepo.payments[0].id;
    await Promise.all([h.payments.processRefund(pid), h.payments.processRefund(pid), h.payments.processRefund(pid)]);
    expect(h.bridge.refunds).toHaveLength(1);
    expect(h.payRepo.payments[0].status).toBe('REFUNDED');
    expect(h.bridge.texts.filter((t) => t.text === h.t('refund_done'))).toHaveLength(1);
    expect(h.gateway.events.filter((e) => e.to === 'REFUNDED')).toHaveLength(1);
    expect(status(h, id)).toBe('REFUNDED');
  });

  it('does nothing for payments that are not pending', async () => {
    const h = makeHarness();
    const id = await order(h);
    await h.payments.onSuccessfulPayment(pay(id));
    expect(await h.payments.processRefund(h.payRepo.payments[0].id)).toBe('noop');
    expect(await h.payments.processRefund('missing')).toBe('noop');
    expect(h.bridge.refunds).toHaveLength(0);
  });
});

describe('order refunds (failed generation, support)', () => {
  async function paid(h: H) {
    const id = await order(h);
    await h.payments.onSuccessfulPayment(pay(id));
    return id;
  }

  it('FAILED order -> REFUND_PENDING -> REFUNDED, charge refunded once', async () => {
    const h = makeHarness();
    const id = await paid(h);
    await h.gateway.transition(id, 'GENERATING');
    await h.gateway.transition(id, 'FAILED');
    expect(await h.payments.refundOrder(id)).toMatchObject({ ok: true });
    expect(status(h, id)).toBe('REFUNDED');
    expect(h.bridge.refunds).toEqual([{ payer: TG, charge: 'charge-1' }]);
    expect((await h.payments.refundOrder(id))).toMatchObject({ ok: false }); // second call: nothing left to refund
    expect(h.bridge.refunds).toHaveLength(1);
  });

  it('refuses orders without a payment (admin-comped) or in the wrong state', async () => {
    const h = makeHarness();
    const user = await h.gateway.ensureUser(TG);
    const comped = await h.gateway.createDraft(user.id, 330);
    h.gateway.orders.get(comped.id)!.source = 'ADMIN_COMP';
    expect(await h.payments.refundOrder(comped.id)).toEqual({ ok: false, reason: 'no_payment' });
    expect(await h.payments.refundOrder('missing')).toEqual({ ok: false, reason: 'not_found' });
    const draft = await order(h, 'DRAFT');
    expect(await h.payments.refundOrder(draft)).toEqual({ ok: false, reason: 'no_payment' });
  });

  it('READY orders can be refunded too (support case)', async () => {
    const h = makeHarness();
    const id = await paid(h);
    await h.gateway.transition(id, 'GENERATING');
    await h.gateway.transition(id, 'READY');
    expect(await h.payments.refundOrder(id)).toMatchObject({ ok: true });
    expect(status(h, id)).toBe('REFUNDED');
  });

  it("user refund button: owner only, FAILED only; retries when Telegram failed before", async () => {
    const h = makeHarness();
    const id = await paid(h);
    expect(await h.payments.refundByUser(id, TG)).toBe('not_available'); // PAID, not failed
    await h.gateway.transition(id, 'GENERATING');
    await h.gateway.transition(id, 'FAILED');
    expect(await h.payments.refundByUser(id, '999')).toBe('not_available'); // someone else
    h.bridge.refundErrors.push(new RefundError('TRANSIENT'));
    expect(await h.payments.refundByUser(id, TG)).toBe('pending');
    expect(status(h, id)).toBe('REFUND_PENDING');
    expect(await h.payments.refundByUser(id, TG)).toBe('refunded'); // press again: retried
    expect(status(h, id)).toBe('REFUNDED');
    expect(h.bridge.refunds).toHaveLength(1);
  });
});
