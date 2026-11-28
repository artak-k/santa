import { RetryableGenerationError } from '../../src/generation/generation-pipeline.service';
import { RenderError } from '../../src/generation/providers/ffmpeg-renderer';
import { TtsError } from '../../src/generation/providers/tts.provider';
import { createTestDb, dbDescribe, TestDb } from './db';
import { ADMIN, buildStack, SCRIPT, Stack } from './stack';

const DAY = 86_400_000;

dbDescribe('whole flows on a real database', () => {
  let db: TestDb;
  let s: Stack;
  beforeAll(async () => (db = await createTestDb()));
  afterAll(async () => db?.drop());
  beforeEach(async () => {
    await db.reset();
    s = buildStack(db);
  });

  const job = (orderId: string) => db.prisma.generationJob.findUniqueOrThrow({ where: { orderId } });
  const order = (id: string) => db.prisma.order.findUniqueOrThrow({ where: { id } });
  const paid = async (tg = '1001') => {
    const id = await s.seed({ tg, path: s.AWAITING });
    await s.payments.onSuccessfulPayment(s.pay(id, { tgUserId: tg }));
    s.bridge.texts.length = 0;
    return id;
  };
  async function flowToReview(c: ReturnType<Stack['chat']>) {
    await c.command('start');
    await c.press(s.t('start.button_create'));
    await c.say('Անի');
    await c.press(s.t('button_skip'));
    await c.press(s.t('button_skip'));
    await c.press(s.t('button_ai_draft'));
    await c.press(s.t('tone_warm'));
  }

  describe('conversation with the real Prisma adapters', () => {
    it('parent: chat -> invoice -> pay -> pipeline -> video, all persisted', async () => {
      const c = s.chat('1001');
      await flowToReview(c);
      await c.press(s.t('button_confirm'));
      const inv = c.last.invoice!;
      expect(inv.payload).toMatch(/^o:[0-9a-f-]{36}$/);
      const orderId = inv.payload.slice(2);
      expect(await order(orderId)).toMatchObject({ status: 'AWAITING_PAYMENT', childName: 'Անի', tone: 'warm' });
      expect((await order(orderId)).invoiceSentAt).toBeInstanceOf(Date);
      expect(await s.payments.preCheckout({ tgUserId: '1001', payload: inv.payload, currency: 'XTR', totalAmount: inv.priceStars })).toEqual({ ok: true });
      await s.payments.onSuccessfulPayment(s.pay(orderId, { chargeId: 'real-charge' }));
      expect(await s.pipeline.run({ orderId, attempt: 1, maxAttempts: 3 })).toEqual({ status: 'done' });
      expect(await order(orderId)).toMatchObject({ status: 'READY', mediaKey: `orders/${orderId}/video.mp4` });
      expect(await job(orderId)).toMatchObject({ status: 'SUCCEEDED', stage: 'DONE', audioKey: null });
      expect((await job(orderId)).deliveredAt).toBeInstanceOf(Date);
      expect(s.bridge.videos).toHaveLength(1);
    });

    it('resume after a restart: a NEW service instance continues from the persisted conversation state', async () => {
      const a = s.chat('1001');
      await a.command('start');
      await a.press(s.t('start.button_create'));
      await a.say('Անի');
      const fresh = buildStack(db); // simulates a process restart: nothing in memory survives
      const b = fresh.chat('1001');
      await b.command('start');
      expect(b.last.text).toBe(s.t('resume_prompt'));
      await b.press(s.t('button_resume'));
      expect(b.last.text).toBe(s.t('ask_pronunciation'));
    });

    it('the update-dedupe claims an update id once (second claim hits the primary key)', async () => {
      expect(await s.deduper.claim(777)).toBe(true);
      expect(await s.deduper.claim(777)).toBe(false);
      expect(await s.deduper.claim(778)).toBe(true);
      expect(await db.prisma.processedUpdate.count()).toBe(2);
    });

    it('/start twice and users are isolated; ensureUser is idempotent and clears deletedAt', async () => {
      const u1 = await s.gateway.ensureUser('555');
      expect((await s.gateway.ensureUser('555')).id).toBe(u1.id);
      await db.prisma.user.update({ where: { id: u1.id }, data: { deletedAt: new Date() } });
      await s.gateway.ensureUser('555');
      expect((await db.prisma.user.findUniqueOrThrow({ where: { id: u1.id } })).deletedAt).toBeNull();
      const a = await s.seed({ tg: '1', path: [] });
      expect(await s.gateway.findOpenOrder((await s.gateway.ensureUser('2')).id)).toBeNull();
      expect((await s.gateway.findOpenOrder((await s.gateway.ensureUser('1')).id))!.id).toBe(a);
    });

    it('state transitions race safely: only one of two simultaneous transitions wins', async () => {
      // From AWAITING_PAYMENT, PAID and EXPIRED exclude each other in either order, so exactly one can win.
      const id = await s.seed({ path: s.AWAITING });
      const r = await Promise.allSettled([s.orders.transition(id, 'PAID'), s.orders.transition(id, 'EXPIRED')]);
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await db.prisma.orderEvent.count({ where: { orderId: id, from: 'AWAITING_PAYMENT' } })).toBe(1);
    });
  });

  describe('free generation (admin and credits)', () => {
    it('admin: no invoice, no payment row, ADMIN_COMP order, one job', async () => {
      const c = s.chat(ADMIN);
      await flowToReview(c);
      const n = c.out.length;
      await c.press(s.t('button_confirm'));
      expect(c.out.slice(n).some((r) => r.invoice)).toBe(false);
      const o = await db.prisma.order.findFirstOrThrow();
      expect(o).toMatchObject({ source: 'ADMIN_COMP', status: 'PAID' });
      expect(await db.prisma.payment.count()).toBe(0);
      expect(await db.prisma.generationJob.count()).toBe(1);
      expect((await db.prisma.orderEvent.findMany({ where: { orderId: o.id } })).map((e) => e.to)).toEqual(['SCRIPT_REVIEW', 'PAID']);
    });

    it('REAL CONCURRENCY: one credit, six orders confirmed at once -> exactly one is free', async () => {
      await s.adminCommands.handle({ tgUserId: ADMIN }, 'admin_grant', '1001 1', async () => undefined);
      const ids = await Promise.all(Array.from({ length: 6 }, () => s.seed({ path: ['SCRIPT_REVIEW'] })));
      const res = await Promise.all(ids.map((id) => s.entitlements.startFreeOrder({ orderId: id, tgUserId: '1001' })));
      expect(res.filter((r) => r.started)).toHaveLength(1);
      const g = await db.prisma.creditGrant.findFirstOrThrow();
      expect(g.remaining).toBe(0);
      expect(await db.prisma.generationJob.count()).toBe(1);
    });

    it('REAL CONCURRENCY: two simultaneous free starts for one admin order -> one job', async () => {
      const id = await s.seed({ tg: ADMIN, path: ['SCRIPT_REVIEW'] });
      const r = await Promise.all([s.entitlements.startFreeOrder({ orderId: id, tgUserId: ADMIN }), s.entitlements.startFreeOrder({ orderId: id, tgUserId: ADMIN })]);
      expect(r.map((x) => x.started).sort()).toEqual([false, true]);
      expect(await db.prisma.generationJob.count()).toBe(1);
    });

    it('failed credit order: credit comes back once; an admin refund cannot return it twice', async () => {
      await s.adminCommands.handle({ tgUserId: ADMIN }, 'admin_grant', '1001 1', async () => undefined);
      const id = await s.seed({ path: ['SCRIPT_REVIEW'] });
      expect(await s.entitlements.startFreeOrder({ orderId: id, tgUserId: '1001' })).toMatchObject({ started: true, source: 'CREDIT' });
      s.tts.errors.push(new TtsError('x', 'INVALID_REQUEST', false));
      expect(await s.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 })).toMatchObject({ status: 'failed_final' });
      expect((await db.prisma.creditGrant.findFirstOrThrow()).remaining).toBe(1);
      await s.adminCommands.handle({ tgUserId: ADMIN }, 'admin_refund', id, async () => undefined);
      expect((await db.prisma.creditGrant.findFirstOrThrow()).remaining).toBe(1);
      expect((await order(id)).status).toBe('REFUNDED');
    });

    it('a revoked grant is not usable and not restorable', async () => {
      await s.adminCommands.handle({ tgUserId: ADMIN }, 'admin_grant', '1001 2', async () => undefined);
      await s.adminCommands.handle({ tgUserId: ADMIN }, 'admin_revoke', '1001', async () => undefined);
      const id = await s.seed({ path: ['SCRIPT_REVIEW'] });
      expect(await s.entitlements.startFreeOrder({ orderId: id, tgUserId: '1001' })).toEqual({ started: false, reason: 'NO_ENTITLEMENT' });
    });
  });

  describe('pipeline persistence', () => {
    it('resume: speech survives a render failure in the database and is not requested again', async () => {
      const id = await paid();
      s.renderer.errors.push(new RenderError('FFMPEG_TIMEOUT', true));
      await expect(s.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 })).rejects.toBeInstanceOf(RetryableGenerationError);
      expect(await job(id)).toMatchObject({ status: 'RUNNING', stage: 'AUDIO', audioKey: `orders/${id}/voice.mp3`, lastErrorCode: 'RENDER_FFMPEG_TIMEOUT', attempts: 1 });
      expect(await order(id)).toMatchObject({ status: 'GENERATING' });
      expect(await s.pipeline.run({ orderId: id, attempt: 2, maxAttempts: 3 })).toEqual({ status: 'done' });
      expect(s.tts.calls).toHaveLength(1);
      expect(await job(id)).toMatchObject({ status: 'SUCCEEDED', attempts: 2, lastErrorCode: null });
    });

    it('final failure persists FAILED + error code; admin retry re-runs with a new run number and completes', async () => {
      const id = await paid();
      s.tts.errors.push(new TtsError('x', 'AUTH', false, 401));
      await s.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 });
      expect(await order(id)).toMatchObject({ status: 'FAILED' });
      expect(await job(id)).toMatchObject({ status: 'FAILED', lastErrorCode: 'TTS_AUTH' });
      await s.adminCommands.handle({ tgUserId: ADMIN }, 'admin_retry', id.slice(0, 8), async () => undefined);
      expect(await job(id)).toMatchObject({ status: 'QUEUED', runNumber: 2, attempts: 0, lastErrorCode: null });
      expect([...s.queue.jobs.keys()].some((k) => k.endsWith('-r2'))).toBe(true);
      expect(await s.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 })).toEqual({ status: 'done' });
      expect(await order(id)).toMatchObject({ status: 'READY' });
      expect(await db.prisma.payment.count()).toBe(1);
    });

    it('a refunded order is never generated or delivered', async () => {
      const id = await paid();
      await s.orders.transition(id, 'REFUND_PENDING');
      expect(await s.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 })).toEqual({ status: 'skipped', reason: 'ORDER_REFUND_PENDING' });
      expect(s.tts.calls).toHaveLength(0);
      expect(s.bridge.videos).toHaveLength(0);
    });
  });

  describe('admin tools on real data', () => {
    const run = async (cmd: string, args = '') => {
      const out: string[] = [];
      await s.adminCommands.handle({ tgUserId: ADMIN }, cmd, args, async (r) => void out.push(r.text));
      return out.join('\n');
    };

    it('/admin_order shows the timeline and never the child text; prefixes resolve', async () => {
      const id = await paid();
      const t = await run('admin_order', id.slice(0, 8));
      expect(t).toContain(`Order ${id}`);
      expect(t).toContain('payment: ACCEPTED');
      expect(t).toContain('AWAITING_PAYMENT -> PAID');
      expect(t).not.toContain('Անի');
      expect(t).not.toContain(SCRIPT.slice(0, 10));
      expect(await run('admin_order', 'ffffffff')).toBe('No order matches that id.');
    });

    it('/admin_failed and /admin_stats read the real tables', async () => {
      const failed = await paid();
      s.tts.errors.push(new TtsError('x', 'INVALID_REQUEST', false));
      await s.pipeline.run({ orderId: failed, attempt: 1, maxAttempts: 3 });
      await paid('2');
      expect(await run('admin_failed')).toContain(failed.slice(0, 8));
      const stats = await run('admin_stats');
      expect(stats).toContain('Paid orders: 2 (660 Stars)');
      expect(stats).toContain('FAILED 1');
    });

    it('grant/revoke work, and the audit trail has one finished row per command (and DENIED for strangers)', async () => {
      await run('admin_grant', '777 3');
      await run('admin_grant', 'bad');
      await run('admin_revoke', '777');
      await s.adminCommands.handle({ tgUserId: '4242' }, 'admin_stats', '', async () => undefined);
      const rows = await db.prisma.adminAction.findMany({ orderBy: { createdAt: 'asc' } });
      expect(rows.map((r) => [r.action, r.outcome])).toEqual([['admin_grant', 'OK'], ['admin_grant', 'INVALID'], ['admin_revoke', 'OK'], ['admin_stats', 'DENIED']]);
      expect(rows[0]).toMatchObject({ actorTgId: BigInt(ADMIN) });
      expect(rows[0].finishedAt).toBeInstanceOf(Date);
      expect(JSON.stringify(rows.map((r) => r.meta))).not.toContain('bad');
      const g = await db.prisma.creditGrant.findFirstOrThrow();
      expect(g.revokedAt).toBeInstanceOf(Date);
    });
  });

  describe('retention and /deleteme', () => {
    it('text is erased after the retention period but only for orders not in flight; payment rows stay', async () => {
      const done = await paid();
      await s.pipeline.run({ orderId: done, attempt: 1, maxAttempts: 3 });
      const inflight = await paid('2');
      const fresh = await paid('3');
      await s.pipeline.run({ orderId: fresh, attempt: 1, maxAttempts: 3 });
      await s.backdate(done, new Date(Date.now() - 40 * DAY));
      await s.backdate(inflight, new Date(Date.now() - 400 * DAY));
      s.now.value = new Date();
      await s.retention.runOnce();
      expect(await order(done)).toMatchObject({ script: null, childName: null, details: null, pronunciation: null, tone: null });
      expect((await order(done)).textScrubbedAt).toBeInstanceOf(Date);
      expect((await order(inflight)).script).toBe(SCRIPT); // in flight: untouched
      expect((await order(fresh)).script).toBe(SCRIPT); // not old enough
      expect(await db.prisma.payment.count()).toBe(3);
    });

    it('stored media is deleted after MEDIA_RETENTION_DAYS and the keys are cleared', async () => {
      const id = await paid();
      await s.pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 });
      expect(await s.storage.get(`orders/${id}/video.mp4`)).not.toBeNull();
      s.now.value = new Date(Date.now() + 20 * DAY);
      await db.prisma.order.update({ where: { id }, data: { mediaExpiresAt: new Date(Date.now() + 14 * DAY) } });
      await s.retention.runOnce();
      expect(await s.storage.get(`orders/${id}/video.mp4`)).toBeNull();
      expect(await order(id)).toMatchObject({ mediaKey: null, mediaExpiresAt: null });
      expect(await job(id)).toMatchObject({ videoKey: null, audioKey: null });
    });

    it('abandoned drafts expire; invoices are left to their own sweeper', async () => {
      const draft = await s.seed({ path: [] });
      const awaiting = await s.seed({ tg: '2', path: s.AWAITING });
      await s.backdate(draft, new Date(Date.now() - 10 * DAY));
      await s.backdate(awaiting, new Date(Date.now() - 10 * DAY));
      s.now.value = new Date();
      await s.retention.runOnce();
      expect(await s.status(draft)).toBe('EXPIRED');
      expect(await s.status(awaiting)).toBe('AWAITING_PAYMENT');
    });

    it('prunes old processed updates and stale conversation state', async () => {
      await s.deduper.claim(1);
      await s.deduper.claim(2);
      await db.query(`UPDATE "ProcessedUpdate" SET "createdAt" = now() - interval '9 days' WHERE "updateId" = 1`);
      const u = await s.gateway.ensureUser('42');
      await s.convRepo.save(u.id, { step: 'AWAIT_NAME', orderId: null, data: {} });
      await db.query(`UPDATE "ConversationState" SET "updatedAt" = now() - interval '20 days'`);
      s.now.value = new Date();
      const r = await s.retention.runOnce();
      expect(r!.rowsPruned).toBe(2);
      expect(await db.prisma.processedUpdate.count()).toBe(1);
      expect(await s.convRepo.get(u.id)).toBeNull();
    });

    it('/deleteme: erases finished orders at once, cancels open ones (late payment refunded), defers in-flight ones until delivery', async () => {
      const ready = await paid();
      await s.pipeline.run({ orderId: ready, attempt: 1, maxAttempts: 3 });
      const open = await s.seed({ path: s.AWAITING });
      const inflight = await paid();
      const c = s.chat('1001');
      await c.command('deleteme');
      await c.press(s.t('button_yes'));
      expect(c.texts).toContain(s.t('deleteme_done'));
      expect(c.texts).toContain(s.t('deleteme_deferred'));

      expect(await order(ready)).toMatchObject({ script: null, childName: null, mediaKey: null, scrubRequested: false });
      expect(await s.storage.get(`orders/${ready}/video.mp4`)).toBeNull();
      expect(await order(open)).toMatchObject({ status: 'CANCELLED', script: null });
      expect(await order(inflight)).toMatchObject({ script: SCRIPT, scrubRequested: true }); // still needed by the worker
      expect((await db.prisma.user.findFirstOrThrow({ where: { telegramUserId: BigInt(1001) } })).deletedAt).toBeInstanceOf(Date);
      expect(await db.prisma.conversationState.count()).toBe(0);

      expect(await s.payments.onSuccessfulPayment(s.pay(open, { chargeId: 'after-delete' }))).toMatchObject({ kind: 'refund', reason: 'late_payment' });

      expect(await s.pipeline.run({ orderId: inflight, attempt: 1, maxAttempts: 3 })).toEqual({ status: 'done' });
      await s.retention.runOnce();
      expect(await order(inflight)).toMatchObject({ script: null, childName: null, mediaKey: null, scrubRequested: false, status: 'READY' });
      expect(s.bridge.videos).toHaveLength(2); // both paid videos were still delivered
      expect(await db.prisma.payment.count()).toBeGreaterThanOrEqual(3); // accounting records stay
    });

    it('/deleteme touches only the requesting user', async () => {
      const mine = await paid('1001');
      const theirs = await paid('2002');
      await s.pipeline.run({ orderId: mine, attempt: 1, maxAttempts: 3 });
      await s.pipeline.run({ orderId: theirs, attempt: 1, maxAttempts: 3 });
      await s.retention.eraseUser((await s.gateway.ensureUser('1001')).id);
      expect((await order(mine)).script).toBeNull();
      expect((await order(theirs)).script).toBe(SCRIPT);
      expect(await s.storage.get(`orders/${theirs}/video.mp4`)).not.toBeNull();
    });
  });
});
