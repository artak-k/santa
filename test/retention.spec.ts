import { TtsError } from '../src/generation/providers/tts.provider';
import { makeHarness } from './support/harness';
import { makePipeline } from './support/memory-generation';

type H = ReturnType<typeof makeHarness>;
const USER = '1001';
const DAY = 86_400_000;
const SCRIPT = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շնորհավոր Նոր տարի։';

async function order(h: H, path: string[], tg = USER) {
  const u = await h.gateway.ensureUser(tg);
  const o = await h.gateway.createDraft(u.id, 330);
  await h.gateway.update(o.id, { childName: 'Անի', pronunciation: 'Անիի', details: 'սիրում է նկարել', tone: 'warm', script: SCRIPT });
  for (const s of path) await h.gateway.transition(o.id, s as any);
  return o.id;
}
const READY = ['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'PAID', 'GENERATING', 'READY'];
const age = (h: H, id: string, days: number) => h.gateway.updatedAt.set(id, new Date(h.now.value.getTime() - days * DAY));
const o = (h: H, id: string) => h.gateway.orders.get(id)!;

/** A delivered order with stored media, as the pipeline leaves it. */
async function deliveredOrder(h: H) {
  const id = await order(h, ['SCRIPT_REVIEW', 'AWAITING_PAYMENT']);
  await h.payments.onSuccessfulPayment({ tgUserId: USER, payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: `c-${id}` });
  const p = makePipeline(h);
  await p.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 });
  return { id, ...p };
}

describe('text retention', () => {
  it('erases child data after ORDER_TEXT_RETENTION_DAYS, keeps the order and its payment record', async () => {
    const h = makeHarness({ env: { ORDER_TEXT_RETENTION_DAYS: '30' } });
    const { id } = await deliveredOrder(h);
    age(h, id, 29);
    await h.retention.runOnce();
    expect(o(h, id).script).not.toBeNull(); // not yet
    age(h, id, 31);
    const r = await h.retention.runOnce();
    expect(r!.textScrubbed).toBe(1);
    expect(o(h, id)).toMatchObject({ childName: null, pronunciation: null, details: null, tone: null, script: null, status: 'READY' });
    expect(h.retentionRepo.scrubbedAt.has(id)).toBe(true);
    expect(h.payRepo.payments).toHaveLength(1); // accounting/refund record stays
    expect(h.payRepo.payments[0].status).toBe('ACCEPTED');
  });

  it('is idempotent: a second sweep finds nothing to do', async () => {
    const h = makeHarness();
    const id = await order(h, READY);
    age(h, id, 100);
    expect((await h.retention.runOnce())!.textScrubbed).toBe(1);
    expect((await h.retention.runOnce())!.textScrubbed).toBe(0);
  });

  it.each(['PAID', 'GENERATING'])('NEVER scrubs an order in flight (%s), however old', async (st) => {
    const h = makeHarness();
    const path = ['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'PAID', ...(st === 'GENERATING' ? ['GENERATING'] : [])];
    const id = await order(h, path);
    age(h, id, 400);
    await h.retention.runOnce();
    expect(o(h, id).script).toBe(SCRIPT);
  });

  it('a failed generation that is old gets scrubbed too (admin retry window is the retention period)', async () => {
    const h = makeHarness();
    const id = await order(h, [...READY.slice(0, 4), 'FAILED']);
    age(h, id, 40);
    await h.retention.runOnce();
    expect(o(h, id).script).toBeNull();
  });
});

describe('media retention', () => {
  it('deletes stored video after MEDIA_RETENTION_DAYS and forgets the key', async () => {
    const h = makeHarness({ env: { MEDIA_RETENTION_DAYS: '14' } });
    const { id, storage } = await deliveredOrder(h);
    const key = `orders/${id}/video.mp4`;
    expect(await storage.get(key)).not.toBeNull();
    h.now.value = new Date(h.now.value.getTime() + 13 * DAY);
    await h.retention.runOnce();
    expect(await storage.get(key)).not.toBeNull();
    h.now.value = new Date(h.now.value.getTime() + 2 * DAY);
    const r = await h.retention.runOnce();
    expect(r!.mediaDeleted).toBe(1);
    expect(await storage.get(key)).toBeNull();
    expect(h.payRepo.media.has(id)).toBe(false);
    expect([...h.payRepo.jobs.values()][0].videoKey).toBeNull();
  });

  it('a failing storage delete keeps the key so the next sweep retries (nothing is silently orphaned)', async () => {
    const h = makeHarness({ env: { MEDIA_RETENTION_DAYS: '1' } });
    const { id, storage } = await deliveredOrder(h);
    h.now.value = new Date(h.now.value.getTime() + 2 * DAY);
    const real = storage.delete.bind(storage);
    let fail = true;
    jest.spyOn(storage, 'delete').mockImplementation(async (k: string) => { if (fail) throw new Error('S3 down'); return real(k); });
    expect((await h.retention.runOnce())!.mediaDeleted).toBe(0);
    expect(h.payRepo.media.has(id)).toBe(true);
    fail = false;
    expect((await h.retention.runOnce())!.mediaDeleted).toBe(1);
    expect(await storage.get(`orders/${id}/video.mp4`)).toBeNull();
  });

  it('does not delete media of an order in flight', async () => {
    const h = makeHarness({ env: { MEDIA_RETENTION_DAYS: '1' } });
    const { id, storage } = await deliveredOrder(h);
    h.gateway.orders.get(id)!.status = 'GENERATING'; // e.g. an admin retry is running
    h.now.value = new Date(h.now.value.getTime() + 5 * DAY);
    await h.retention.runOnce();
    expect(await storage.get(`orders/${id}/video.mp4`)).not.toBeNull();
  });

  it('the raw voice file is already gone right after delivery', async () => {
    const h = makeHarness();
    const { id, storage } = await deliveredOrder(h);
    expect(await storage.get(`orders/${id}/voice.mp3`)).toBeNull();
  });
});

describe('abandoned drafts and bookkeeping', () => {
  it('drafts untouched for DRAFT_TTL_HOURS expire (then their text is scrubbed); invoices are not touched here', async () => {
    const h = makeHarness({ env: { DRAFT_TTL_HOURS: '24', ORDER_TEXT_RETENTION_DAYS: '1' } });
    const stale = await order(h, []);
    const staleReview = await order(h, ['SCRIPT_REVIEW']);
    const fresh = await order(h, []);
    const awaiting = await order(h, ['SCRIPT_REVIEW', 'AWAITING_PAYMENT']);
    for (const id of [stale, staleReview, awaiting]) h.gateway.updatedAt.set(id, new Date(h.now.value.getTime() - 30 * 3_600_000));
    h.gateway.updatedAt.set(fresh, new Date(h.now.value)); // the memory gateway stamps real time; align with the test clock
    const r = await h.retention.runOnce();
    expect(r!.draftsExpired).toBe(2);
    expect(o(h, stale).status).toBe('EXPIRED');
    expect(o(h, staleReview).status).toBe('EXPIRED');
    expect(o(h, fresh).status).toBe('DRAFT');
    expect(o(h, awaiting).status).toBe('AWAITING_PAYMENT'); // the invoice sweeper owns this one
    h.gateway.updatedAt.set(stale, new Date(h.now.value.getTime() - 3 * DAY));
    await h.retention.runOnce();
    expect(o(h, stale).script).toBeNull();
  });

  it('a payment that arrives for an expired draft is refunded, not lost', async () => {
    const h = makeHarness({ env: { DRAFT_TTL_HOURS: '1' } });
    const id = await order(h, ['SCRIPT_REVIEW']);
    h.gateway.updatedAt.set(id, new Date(h.now.value.getTime() - 5 * 3_600_000));
    await h.retention.runOnce();
    expect(o(h, id).status).toBe('EXPIRED');
    const out = await h.payments.onSuccessfulPayment({ tgUserId: USER, payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'late' });
    expect(out).toMatchObject({ kind: 'refund', reason: 'late_payment' });
  });

  it('prunes old processed updates (7 days) and stale conversation state (14 days)', async () => {
    const h = makeHarness();
    await h.deduper.claim(1);
    await h.deduper.claim(2);
    h.deduper.at.set(1, new Date(h.now.value.getTime() - 8 * DAY));
    h.deduper.at.set(2, new Date(h.now.value.getTime() - 1 * DAY));
    await h.repo.save('a', { step: 'AWAIT_NAME', orderId: null, data: {} });
    await h.repo.save('b', { step: 'AWAIT_NAME', orderId: null, data: {} });
    (h.repo as any).at.set('a', new Date(h.now.value.getTime() - 15 * DAY));
    const r = await h.retention.runOnce();
    expect(r!.rowsPruned).toBe(2);
    expect([...h.deduper.seen]).toEqual([2]);
    expect(await h.repo.get('a')).toBeNull();
    expect(await h.repo.get('b')).not.toBeNull();
  });

  it('runOnce survives a failing step and does not overlap itself', async () => {
    const h = makeHarness();
    jest.spyOn(h.retentionRepo, 'listExpiredMedia').mockRejectedValueOnce(new Error('db'));
    expect(await h.retention.runOnce()).toBeNull();
    expect(await h.retention.runOnce()).not.toBeNull();
    const slow = jest.spyOn(h.retentionRepo, 'listStaleDrafts').mockImplementation(() => new Promise((r) => setTimeout(() => r([]), 20)));
    const [a, b] = await Promise.all([h.retention.runOnce(), h.retention.runOnce()]);
    expect([a, b].filter((x) => x === null)).toHaveLength(1);
    slow.mockRestore();
  });
});

describe('/deleteme', () => {
  const del = async (h: H, tg = USER) => {
    const c = h.chat(tg);
    await c.command('deleteme');
    await c.press(h.t('button_yes'));
    return c;
  };

  it('erases text and media of finished orders immediately, keeps only the payment record', async () => {
    const h = makeHarness();
    const { id, storage } = await deliveredOrder(h);
    const c = await del(h);
    expect(c.texts.at(-1)).toBe(h.t('deleteme_done'));
    expect(c.texts).not.toContain(h.t('deleteme_deferred'));
    expect(o(h, id)).toMatchObject({ childName: null, script: null, details: null, pronunciation: null });
    expect(await storage.get(`orders/${id}/video.mp4`)).toBeNull();
    expect(h.payRepo.media.has(id)).toBe(false);
    expect(h.payRepo.payments).toHaveLength(1);
    expect(h.retentionRepo.scrubRequested.size).toBe(0);
    expect(h.retentionRepo.deletedUsers.has(h.gateway.users.get(USER)!)).toBe(true);
  });

  it('cancels unfinished orders; an invoice paid afterwards is refunded', async () => {
    const h = makeHarness();
    const id = await order(h, ['SCRIPT_REVIEW', 'AWAITING_PAYMENT']);
    await del(h);
    expect(o(h, id)).toMatchObject({ status: 'CANCELLED', script: null, childName: null });
    const out = await h.payments.onSuccessfulPayment({ tgUserId: USER, payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'after-delete' });
    expect(out).toMatchObject({ kind: 'refund', reason: 'late_payment' });
    expect(h.bridge.refunds).toHaveLength(1);
  });

  it('an order being generated is NOT torn down: the user is told, and it is erased right after delivery', async () => {
    const h = makeHarness();
    const id = await order(h, ['SCRIPT_REVIEW', 'AWAITING_PAYMENT']);
    await h.payments.onSuccessfulPayment({ tgUserId: USER, payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'c1' });
    const c = await del(h);
    expect(c.texts).toContain(h.t('deleteme_deferred'));
    expect(o(h, id).script).toBe(SCRIPT); // the worker still needs it
    expect(h.retentionRepo.scrubRequested.has(id)).toBe(true);

    const p = makePipeline(h);
    expect(await p.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 })).toEqual({ status: 'done' });
    expect(h.bridge.videos).toHaveLength(1); // the paid video is still delivered
    await h.retention.runOnce();
    expect(o(h, id)).toMatchObject({ script: null, childName: null, status: 'READY' });
    expect(await p.storage.get(`orders/${id}/video.mp4`)).toBeNull();
    expect(h.retentionRepo.scrubRequested.size).toBe(0);
  });

  it('is repeatable and also works with nothing to delete', async () => {
    const h = makeHarness();
    await del(h);
    const { id } = await deliveredOrder(h);
    await del(h);
    await del(h);
    expect(o(h, id).script).toBeNull();
  });

  it('only erases the requesting user, never anybody else', async () => {
    const h = makeHarness();
    const mine = await order(h, READY, USER);
    const theirs = await order(h, READY, '2002');
    await del(h, USER);
    expect(o(h, mine).script).toBeNull();
    expect(o(h, theirs).script).toBe(SCRIPT);
    expect(h.retentionRepo.deletedUsers.has(h.gateway.users.get('2002')!)).toBe(false);
  });

  it('wipes the conversation state so nothing can be resumed', async () => {
    const h = makeHarness();
    const c = h.chat();
    await c.command('start');
    await c.press(h.t('start.button_create'));
    await c.say('Անի');
    await del(h);
    expect(await h.repo.get(h.gateway.users.get(USER)!)).toBeNull();
    await c.command('start');
    expect(c.last.text).toBe(h.t('start.text')); // no "resume your draft"
  });

  it('a failed generation does not block erasure: the free-order failure path still works afterwards', async () => {
    const h = makeHarness();
    const id = await order(h, ['SCRIPT_REVIEW', 'AWAITING_PAYMENT']);
    await h.payments.onSuccessfulPayment({ tgUserId: USER, payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: 'c1' });
    await del(h);
    const p = makePipeline(h);
    p.tts.errors.push(new TtsError('x', 'INVALID_REQUEST', false));
    await p.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 });
    await h.retention.runOnce();
    expect(o(h, id)).toMatchObject({ status: 'FAILED', script: null });
  });
});
