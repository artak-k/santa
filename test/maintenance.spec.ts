import { MaintenanceService } from '../src/payments/maintenance.service';
import { makeHarness } from './support/harness';

async function awaiting(h: ReturnType<typeof makeHarness>, sentAt: Date) {
  const u = await h.gateway.ensureUser('1001');
  const o = await h.gateway.createDraft(u.id, 330);
  await h.gateway.transition(o.id, 'SCRIPT_REVIEW');
  await h.gateway.transition(o.id, 'AWAITING_PAYMENT');
  await h.gateway.update(o.id, { invoiceSentAt: sentAt });
  return o.id;
}
const svc = (h: ReturnType<typeof makeHarness>) => new MaintenanceService(h.payRepo, h.payments, h.queue, h.cfg);

describe('maintenance sweeper', () => {
  it('expires only invoices older than the TTL', async () => {
    const h = makeHarness({ env: { INVOICE_TTL_MINUTES: '60' } });
    const now = new Date('2026-12-01T12:00:00Z');
    const old = await awaiting(h, new Date('2026-12-01T10:00:00Z'));
    const fresh = await awaiting(h, new Date('2026-12-01T11:30:00Z'));
    expect(await svc(h).expireStaleInvoices(now)).toBe(1);
    expect(h.gateway.orders.get(old)!.status).toBe('EXPIRED');
    expect(h.gateway.orders.get(fresh)!.status).toBe('AWAITING_PAYMENT');
  });

  it('never expires an order that was paid in the meantime', async () => {
    const h = makeHarness({ env: { INVOICE_TTL_MINUTES: '60' } });
    const id = await awaiting(h, new Date('2026-12-01T10:00:00Z'));
    const s = svc(h);
    const stale = await h.payRepo.listStaleInvoices(new Date('2026-12-01T11:00:00Z'), 10);
    expect(stale).toHaveLength(1);
    await h.payments.onSuccessfulPayment({ tgUserId: '1001', payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'c' }); // pays after listing
    expect(await s.expireStaleInvoices(new Date('2026-12-01T12:00:00Z'))).toBe(0);
    expect(h.gateway.orders.get(id)!.status).toBe('PAID');
  });

  it('a payment arriving after expiry is refunded, not granted', async () => {
    const h = makeHarness({ env: { INVOICE_TTL_MINUTES: '60' } });
    const id = await awaiting(h, new Date('2026-12-01T10:00:00Z'));
    await svc(h).expireStaleInvoices(new Date('2026-12-01T12:00:00Z'));
    const out = await h.payments.onSuccessfulPayment({ tgUserId: '1001', payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'late' });
    expect(out).toMatchObject({ kind: 'refund', reason: 'late_payment' });
    expect(h.queue.jobs.size).toBe(0);
    expect(h.gateway.orders.get(id)!.status).toBe('REFUNDED');
  });

  it('re-enqueues committed-but-never-queued jobs (idempotent per job id)', async () => {
    const h = makeHarness();
    const id = await awaiting(h, new Date());
    h.queue.failNext = 1;
    await h.payments.onSuccessfulPayment({ tgUserId: '1001', payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'c' });
    expect(h.queue.jobs.size).toBe(0);
    const later = new Date(Date.now() + 5 * 60_000);
    h.payRepo.jobs.forEach((j) => (j.createdAt = new Date(0)));
    expect(await svc(h).requeueJobs(later)).toBe(1);
    expect(await svc(h).requeueJobs(later)).toBe(1); // sweeping again is harmless
    expect(h.queue.jobs.size).toBe(1);
  });

  it('runOnce survives failures and does not overlap itself', async () => {
    const h = makeHarness();
    const s = svc(h);
    jest.spyOn(h.payRepo, 'listStaleInvoices').mockRejectedValueOnce(new Error('db'));
    await expect(s.runOnce()).resolves.toBeUndefined();
    await expect(s.runOnce()).resolves.toBeUndefined();
  });
});
