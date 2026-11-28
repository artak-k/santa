import { RefundError, UniqueViolationError } from '../../src/payments/types';
import { createTestDb, dbDescribe, TestDb } from './db';
import { buildStack, Stack } from './stack';

dbDescribe('payments on a real database', () => {
  let db: TestDb;
  let s: Stack;
  beforeAll(async () => (db = await createTestDb()));
  afterAll(async () => db?.drop());
  beforeEach(async () => {
    await db.reset();
    s = buildStack(db);
  });

  const counts = async () => ({
    payments: await db.prisma.payment.count(),
    jobs: await db.prisma.generationJob.count(),
    paidEvents: await db.prisma.orderEvent.count({ where: { to: 'PAID' } }),
  });

  it('a successful payment: PAID, one ACCEPTED payment with the charge id, one job, events recorded', async () => {
    const id = await s.seed({ path: s.AWAITING });
    const out = await s.payments.onSuccessfulPayment(s.pay(id));
    expect(out.kind).toBe('paid');
    expect(await s.status(id)).toBe('PAID');
    const p = await db.prisma.payment.findFirstOrThrow({ where: { orderId: id } });
    expect(p).toMatchObject({ telegramPaymentChargeId: `ch-${id}`, status: 'ACCEPTED', amountStars: 330, currency: 'XTR', payerTelegramUserId: BigInt(1001) });
    expect(await counts()).toEqual({ payments: 1, jobs: 1, paidEvents: 1 });
    const events = await db.prisma.orderEvent.findMany({ where: { orderId: id }, orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => e.to)).toEqual(['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'PAID']);
    expect(s.queue.adds).toBe(1);
  });

  it('REAL CONCURRENCY: 12 simultaneous deliveries of the same payment update create exactly one payment, one job, one PAID event', async () => {
    const id = await s.seed({ path: s.AWAITING });
    const results = await Promise.all(Array.from({ length: 12 }, () => s.payments.onSuccessfulPayment(s.pay(id))));
    expect(results.filter((r) => r.kind === 'paid')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'duplicate')).toHaveLength(11);
    expect(await counts()).toEqual({ payments: 1, jobs: 1, paidEvents: 1 });
    expect(s.queue.adds).toBe(1);
    expect(s.bridge.texts.filter((t) => t.text === s.t('payment_success'))).toHaveLength(1);
  });

  it('REAL CONCURRENCY: two different charges for one order: one wins, the other is refunded, one job', async () => {
    const id = await s.seed({ path: s.AWAITING });
    const [a, b] = await Promise.all([s.payments.onSuccessfulPayment(s.pay(id, { chargeId: 'A' })), s.payments.onSuccessfulPayment(s.pay(id, { chargeId: 'B' }))]);
    expect([a.kind, b.kind].sort()).toEqual(['paid', 'refund']);
    const rows = await db.prisma.payment.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.filter((r) => r.status === 'ACCEPTED')).toHaveLength(1);
    expect(rows.filter((r) => r.status === 'REFUNDED')).toHaveLength(1);
    expect((await counts()).jobs).toBe(1);
    expect(await s.status(id)).toBe('PAID');
    expect(s.bridge.refunds).toHaveLength(1);
  });

  it('the unique charge-id constraint is the last line of defense: a raw duplicate insert maps to UniqueViolationError', async () => {
    const id = await s.seed({ path: s.AWAITING });
    await s.payments.onSuccessfulPayment(s.pay(id));
    await expect(
      s.payRepo.tx((tx) => tx.createPayment({ orderId: id, chargeId: `ch-${id}`, payerTgId: '1001', amountStars: 330, currency: 'XTR', status: 'ACCEPTED' })),
    ).rejects.toBeInstanceOf(UniqueViolationError);
    expect((await counts()).payments).toBe(1);
  });

  it('a failed transaction rolls back completely (no payment row without the PAID transition)', async () => {
    const id = await s.seed({ path: s.AWAITING });
    const spy = jest.spyOn(s.orders, 'transitionWithin').mockRejectedValueOnce(new Error('boom'));
    await expect(s.payments.onSuccessfulPayment(s.pay(id))).resolves.toMatchObject({ kind: 'paid' }); // retried after the transient failure
    spy.mockRestore();
    expect((await counts()).payments).toBe(1);

    const id2 = await s.seed({ path: s.AWAITING });
    jest.spyOn(s.orders, 'transitionWithin').mockRejectedValue(new Error('boom'));
    await expect(s.payments.onSuccessfulPayment(s.pay(id2, { chargeId: 'x2' }))).rejects.toThrow();
    jest.restoreAllMocks();
    expect(await db.prisma.payment.count({ where: { telegramPaymentChargeId: 'x2' } })).toBe(0);
    expect(await s.status(id2)).toBe('AWAITING_PAYMENT');
    expect(await s.payments.onSuccessfulPayment(s.pay(id2, { chargeId: 'x2' }))).toMatchObject({ kind: 'paid' }); // redelivery works
  });

  it.each(['CANCELLED', 'EXPIRED'] as const)('late payment on a %s order: refunded, order REFUNDED, no job', async (st) => {
    const id = await s.seed({ path: st === 'CANCELLED' ? ['CANCELLED'] : [...s.AWAITING, 'EXPIRED'] });
    expect(await s.payments.onSuccessfulPayment(s.pay(id))).toMatchObject({ kind: 'refund', reason: 'late_payment' });
    expect(await s.status(id)).toBe('REFUNDED');
    expect(await db.prisma.generationJob.count()).toBe(0);
    expect(await db.prisma.payment.findFirstOrThrow({ where: { orderId: id } })).toMatchObject({ status: 'REFUNDED' });
  });

  it('refund of a FAILED order, retries on a Telegram error, and "already refunded" counts as success', async () => {
    const id = await s.seed({ path: [...s.AWAITING] });
    await s.payments.onSuccessfulPayment(s.pay(id));
    await s.orders.transition(id, 'GENERATING');
    await s.orders.transition(id, 'FAILED');
    s.bridge.refundErrors.push(new RefundError('TRANSIENT'));
    expect(await s.payments.refundByUser(id, '1001')).toBe('pending');
    expect(await s.status(id)).toBe('REFUND_PENDING');
    expect((await db.prisma.payment.findFirstOrThrow({ where: { orderId: id } })).refundAttempts).toBe(1);
    s.bridge.alreadyRefunded.add(`ch-${id}`);
    expect(await s.payments.refundByUser(id, '1001')).toBe('refunded');
    expect(await s.status(id)).toBe('REFUNDED');
    expect(await s.payments.refundByUser(id, '1001')).toBe('not_available');
  });

  it('refunds are concurrency-safe: 5 parallel processRefund calls finish the refund once', async () => {
    const id = await s.seed({ path: ['CANCELLED'] });
    s.bridge.refundErrors.push(new RefundError('TRANSIENT'));
    await s.payments.onSuccessfulPayment(s.pay(id));
    const p = await db.prisma.payment.findFirstOrThrow({ where: { orderId: id } });
    s.bridge.refundDelayMs = 10;
    await Promise.all(Array.from({ length: 5 }, () => s.payments.processRefund(p.id)));
    expect(s.bridge.refunds).toHaveLength(1);
    expect(await s.status(id)).toBe('REFUNDED');
    expect(await db.prisma.orderEvent.count({ where: { orderId: id, to: 'REFUNDED' } })).toBe(1);
  });

  it('pre-checkout is a single read and honours status, owner, amount, TTL', async () => {
    const id = await s.seed({ path: s.AWAITING });
    await db.prisma.order.update({ where: { id }, data: { invoiceSentAt: new Date() } });
    const q = { tgUserId: '1001', payload: `o:${id}`, currency: 'XTR', totalAmount: 330 };
    expect(await s.payments.preCheckout(q)).toEqual({ ok: true });
    expect((await s.payments.preCheckout({ ...q, totalAmount: 5 })).ok).toBe(false);
    expect((await s.payments.preCheckout({ ...q, tgUserId: '2' })).ok).toBe(false);
    s.now.value = new Date(Date.now() + 2 * 86_400_000);
    expect(await s.payments.preCheckout(q)).toEqual({ ok: false, error: s.t('pay_error_expired') });
  });

  it('sweeper: expires stale invoices (never a paid one), retries refunds, re-enqueues committed jobs', async () => {
    const stale = await s.seed({ path: s.AWAITING });
    const paid = await s.seed({ tg: '2', path: s.AWAITING });
    await db.prisma.order.updateMany({ where: { id: { in: [stale, paid] } }, data: { invoiceSentAt: new Date(Date.now() - 3 * 86_400_000) } });
    await s.payments.onSuccessfulPayment(s.pay(paid, { tgUserId: '2' }));
    expect(await s.maintenance.expireStaleInvoices(new Date())).toBe(1);
    expect(await s.status(stale)).toBe('EXPIRED');
    expect(await s.status(paid)).toBe('PAID');
    await db.prisma.generationJob.updateMany({ data: { updatedAt: new Date(Date.now() - 600_000) } });
    s.queue.adds = 0;
    expect(await s.maintenance.requeueJobs(new Date())).toBe(1);
    expect(s.queue.adds).toBe(1);
  });
});
