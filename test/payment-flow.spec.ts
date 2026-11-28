import { makeHarness } from './support/harness';

/** Conversation -> invoice -> pre-checkout -> successful payment, on the real services with in-memory storage. */
async function toInvoice(h: ReturnType<typeof makeHarness>, tg = '1001') {
  const c = h.chat(tg);
  await c.command('start');
  await c.press(h.t('start.button_create'));
  await c.say('Անի');
  await c.press(h.t('button_skip'));
  await c.press(h.t('button_skip'));
  await c.press(h.t('button_ai_draft'));
  await c.press(h.t('tone_warm'));
  await c.press(h.t('button_confirm'));
  return { c, invoice: c.last.invoice! };
}

describe('end-to-end payment flow (no Telegram, no database)', () => {
  it('chat -> invoice -> pre-checkout ok -> successful_payment -> PAID with one queued job', async () => {
    const h = makeHarness();
    const { invoice } = await toInvoice(h);
    const q = { tgUserId: '1001', payload: invoice.payload, currency: 'XTR', totalAmount: invoice.priceStars };
    expect(await h.payments.preCheckout(q)).toEqual({ ok: true });
    const out = await h.payments.onSuccessfulPayment({ ...q, chargeId: 'tg-charge-1' });
    expect(out.kind).toBe('paid');
    const order = [...h.gateway.orders.values()][0];
    expect(order.status).toBe('PAID');
    expect(h.queue.jobs.size).toBe(1);
    expect(h.payRepo.payments).toHaveLength(1);
  });

  it('after payment, /start does not offer to resume or pay again (the order is no longer open)', async () => {
    const h = makeHarness();
    const { c, invoice } = await toInvoice(h);
    await h.payments.onSuccessfulPayment({ tgUserId: '1001', payload: invoice.payload, currency: 'XTR', totalAmount: 330, chargeId: 'x1' });
    await c.command('start');
    expect(c.last.text).toBe(h.t('start.text'));
  });

  it('/cancel while awaiting payment cancels the order; the old invoice can no longer be paid and a late payment is refunded', async () => {
    const h = makeHarness();
    const { c, invoice } = await toInvoice(h);
    await c.command('cancel');
    const q = { tgUserId: '1001', payload: invoice.payload, currency: 'XTR', totalAmount: 330 };
    expect((await h.payments.preCheckout(q)).ok).toBe(false);
    const out = await h.payments.onSuccessfulPayment({ ...q, chargeId: 'late' }); // e.g. paid just before cancel
    expect(out).toMatchObject({ kind: 'refund', reason: 'late_payment' });
    expect(h.queue.jobs.size).toBe(0);
    expect(h.bridge.refunds).toHaveLength(1);
  });

  it('editing the script after the invoice invalidates it until the user confirms again', async () => {
    const h = makeHarness();
    const { c, invoice } = await toInvoice(h);
    const q = { tgUserId: '1001', payload: invoice.payload, currency: 'XTR', totalAmount: 330 };
    await c.press(h.t('button_edit')); // AWAITING_PAYMENT -> SCRIPT_REVIEW
    expect((await h.payments.preCheckout(q)).ok).toBe(false);
    await c.say('Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շնորհավոր Նոր տարի։');
    await c.press(h.t('button_confirm'));
    expect((await h.payments.preCheckout(q)).ok).toBe(true); // same order id, valid again
    expect(c.last.invoice!.payload).toBe(invoice.payload);
  });

  it('resuming at the payment step re-sends the invoice and restarts its time-to-live', async () => {
    const h = makeHarness({ env: { INVOICE_TTL_MINUTES: '60' } });
    const { c } = await toInvoice(h);
    h.now.value = new Date(h.now.value.getTime() + 50 * 60_000);
    await c.command('start');
    await c.press(h.t('button_resume'));
    expect(c.last.invoice).toBeDefined();
    const o = [...h.gateway.orders.values()][0];
    expect(o.invoiceSentAt!.getTime()).toBeGreaterThan(h.now.value.getTime() - 60_000);
  });

  it('the refund button works for the owner on a FAILED order and is stale for others', async () => {
    const h = makeHarness();
    const { c, invoice } = await toInvoice(h);
    await h.payments.onSuccessfulPayment({ tgUserId: '1001', payload: invoice.payload, currency: 'XTR', totalAmount: 330, chargeId: 'c1' });
    const id = invoice.payload.slice(2);
    await h.gateway.transition(id, 'GENERATING');
    await h.gateway.transition(id, 'FAILED');
    const other = h.chat('2002');
    await other.raw(`refund|${id}`);
    expect(other.last.text).toBe(h.t('stale_button'));
    await c.raw(`refund|${id}`);
    expect(c.last.text).toBe(h.t('refund_done'));
    expect(h.gateway.orders.get(id)!.status).toBe('REFUNDED');
    await c.raw(`refund|${id}`); // pressing again
    expect(c.last.text).toBe(h.t('refund_not_available'));
    expect(h.bridge.refunds).toHaveLength(1);
  });

  it('refund button on a non-failed order is refused', async () => {
    const h = makeHarness();
    const { c, invoice } = await toInvoice(h);
    await c.raw(`refund|${invoice.payload.slice(2)}`);
    expect(c.last.text).toBe(h.t('refund_not_available'));
    expect(h.bridge.refunds).toHaveLength(0);
  });
});
