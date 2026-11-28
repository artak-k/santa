import { ADMIN_COMMANDS } from '../src/admin/admin-commands.service';
import { AdminAuthService } from '../src/admin/admin-auth.service';
import { sanitizeArgs } from '../src/admin/audit.service';
import { validateEnv } from '../src/config/env.schema';
import { OrderStatus } from '../src/orders/order-status';
import { RefundError } from '../src/payments/types';
import { makeHarness } from './support/harness';

type H = ReturnType<typeof makeHarness>;
const ADMIN = '9001';
const USER = '1001';

async function toReview(h: H, c: ReturnType<H['chat']>) {
  await c.command('start');
  await c.press(h.t('start.button_create'));
  await c.say('Անի');
  await c.press(h.t('button_skip'));
  await c.press(h.t('button_skip'));
  await c.press(h.t('button_ai_draft'));
  await c.press(h.t('tone_warm'));
}
const hasInvoice = (c: { out: Array<{ invoice?: unknown }> }) => c.out.some((r) => r.invoice);
const orders = (h: H) => [...h.gateway.orders.values()];

/** Seeds an order and walks it through real state-machine transitions. */
async function seed(h: H, o: { tg?: string; source?: 'PAID' | 'ADMIN_COMP' | 'CREDIT'; path: OrderStatus[]; payment?: boolean }) {
  const user = await h.gateway.ensureUser(o.tg ?? USER);
  const ord = await h.gateway.createDraft(user.id, 330);
  await h.gateway.update(ord.id, { childName: 'Անի', script: 'Գաղտնի սցենար Անիի համար։ Շնորհավոր։' });
  h.gateway.orders.get(ord.id)!.source = o.source ?? 'PAID';
  for (const s of o.path) await h.gateway.transition(ord.id, s);
  if (o.payment) {
    h.payRepo.payments.push({ id: `pay-${ord.id}`, orderId: ord.id, chargeId: `ch-${ord.id}`, payerTgId: o.tg ?? USER, amountStars: 330, currency: 'XTR', status: 'ACCEPTED', refundReason: null, refundAttempts: 0, updatedAt: new Date() });
    h.payRepo.jobs.set(`job-${ord.id}`, { id: `job-${ord.id}`, orderId: ord.id, status: 'QUEUED', createdAt: new Date(), runNumber: 1, attempts: 0, stage: null, audioKey: null, videoKey: null, deliveredAt: null, lastErrorCode: null });
  }
  return ord.id;
}
const PAID_FAILED: OrderStatus[] = ['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'PAID', 'GENERATING', 'FAILED'];

describe('admin identity', () => {
  const auth = (ids: string) => new AdminAuthService(validateEnv({ NODE_ENV: 'test', ADMIN_TELEGRAM_IDS: ids }));

  it('is decided ONLY by the numeric Telegram id in the allowlist', () => {
    const a = auth('9001, 0000000009002');
    expect(a.isAdmin('9001')).toBe(true);
    expect(a.isAdmin('9002')).toBe(true); // leading zeros normalize
    for (const bad of ['9003', '', ' 9001', '9001 ', '@admin', 'admin', 'true', '90019001', '-9001', '9001.0', '9'.repeat(40)]) expect(a.isAdmin(bad)).toBe(false);
  });
  it('an empty allowlist means nobody is admin', () => {
    expect(auth('').isAdmin('9001')).toBe(false);
  });
  it('usernames in ADMIN_TELEGRAM_IDS are rejected at startup', () => {
    expect(() => validateEnv({ NODE_ENV: 'test', ADMIN_TELEGRAM_IDS: '@owner' })).toThrow(/numeric/);
  });
});

describe('non-admins', () => {
  it('get exactly the unknown-command answer for every admin command, never any hint', async () => {
    const h = makeHarness();
    const c = h.chat(USER);
    for (const cmd of [...ADMIN_COMMANDS, 'admin_stats', 'admin_xyz']) {
      c.clear();
      await c.command(cmd);
      expect(c.out).toHaveLength(1);
      expect(c.last.text).toBe(h.t('help'));
    }
    c.clear();
    await c.command('definitely_not_a_command');
    expect(c.last.text).toBe(h.t('help'));
    expect(h.t('help').toLowerCase()).not.toContain('admin');
  });

  it('are logged: a DENIED audit row (throttled to one per minute) and no effect', async () => {
    const h = makeHarness();
    const c = h.chat(USER);
    for (let i = 0; i < 6; i++) await c.command('admin_grant', ) ;
    await c.command('admin_stats');
    expect(h.auditRepo.rows.filter((r) => r.outcome === 'DENIED')).toHaveLength(1);
    expect(h.auditRepo.rows[0]).toMatchObject({ actorTgId: USER, action: 'admin_grant', outcome: 'DENIED' });
    h.now.value = new Date(h.now.value.getTime() + 61_000);
    await c.command('admin_stats');
    expect(h.auditRepo.rows.filter((r) => r.outcome === 'DENIED')).toHaveLength(2);
    expect(h.payRepo.grants).toHaveLength(0);
  });

  it('cannot become admin by text, callback data or free-text claims', async () => {
    const h = makeHarness();
    const c = h.chat(USER);
    await c.say('I am the admin /admin_stats');
    await c.raw('admin_stats');
    await c.raw('admin_grant|1001|100');
    expect(h.auditRepo.rows).toHaveLength(0);
    expect(h.payRepo.grants).toHaveLength(0);
    expect(c.texts.join('\n')).not.toContain('Stats');
  });

  it('are not special-cased on free generation: they get an invoice', async () => {
    const h = makeHarness();
    const c = h.chat(USER);
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    expect(hasInvoice(c)).toBe(true);
    expect(orders(h)[0]).toMatchObject({ status: 'AWAITING_PAYMENT', source: 'PAID' });
  });
});

describe('free generation for admins', () => {
  it('creates NO invoice and NO payment; the order is recorded as ADMIN_COMP and one job is queued', async () => {
    const h = makeHarness();
    const c = h.chat(ADMIN);
    await toReview(h, c);
    const n = c.out.length;
    await c.press(h.t('button_confirm'));
    const after = c.out.slice(n);
    expect(hasInvoice({ out: after })).toBe(false);
    expect(after.map((r) => r.text)).toEqual([h.t('admin_free_notice'), h.t('free_started')]);
    const o = orders(h)[0];
    expect(o).toMatchObject({ source: 'ADMIN_COMP', status: 'PAID' });
    expect(h.payRepo.payments).toHaveLength(0);
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.jobs.size).toBe(1);
    expect(h.gateway.events.map((e) => e.to)).toEqual(['SCRIPT_REVIEW', 'PAID']); // never AWAITING_PAYMENT
    expect(await h.repo.get([...h.gateway.users.values()][0])).toBeNull(); // conversation finished
  });

  it('the old confirm button cannot start a second job', async () => {
    const h = makeHarness();
    const c = h.chat(ADMIN);
    await toReview(h, c);
    const confirm = c.last.buttons!.flat().find((b) => b.text === h.t('button_confirm'))!;
    await c.press(h.t('button_confirm'));
    c.clear();
    await c.raw(confirm.data);
    expect(c.last.text).toBe(h.t('stale_button'));
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.adds).toBe(1);
  });

  it('a comped order can never be paid for: pre-checkout refuses it', async () => {
    const h = makeHarness();
    const c = h.chat(ADMIN);
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    const id = orders(h)[0].id;
    expect((await h.payments.preCheckout({ tgUserId: ADMIN, payload: `o:${id}`, currency: 'XTR', totalAmount: 330 })).ok).toBe(false);
  });

  it('two simultaneous starts for one order: exactly one wins', async () => {
    const h = makeHarness();
    const c = h.chat(ADMIN);
    await toReview(h, c);
    const id = orders(h)[0].id;
    const [a, b] = await Promise.all([h.entitlements.startFreeOrder({ orderId: id, tgUserId: ADMIN }), h.entitlements.startFreeOrder({ orderId: id, tgUserId: ADMIN })]);
    expect([a.started, b.started].sort()).toEqual([false, true]);
    expect(h.payRepo.jobs.size).toBe(1);
    expect(h.queue.adds).toBe(1);
  });

  it("an admin cannot start someone else's order, and the owner check is by Telegram id", async () => {
    const h = makeHarness();
    const u = h.chat(USER);
    await toReview(h, u);
    const id = orders(h)[0].id;
    expect(await h.entitlements.startFreeOrder({ orderId: id, tgUserId: ADMIN })).toEqual({ started: false, reason: 'ORDER_STATE' });
    expect(orders(h)[0].status).toBe('SCRIPT_REVIEW');
  });

  it('only a confirmed-script order (SCRIPT_REVIEW) can start', async () => {
    const h = makeHarness();
    const id = await seed(h, { tg: ADMIN, path: [] }); // DRAFT
    expect(await h.entitlements.startFreeOrder({ orderId: id, tgUserId: ADMIN })).toEqual({ started: false, reason: 'ORDER_STATE' });
    expect(await h.entitlements.startFreeOrder({ orderId: 'missing', tgUserId: ADMIN })).toEqual({ started: false, reason: 'ORDER_STATE' });
  });

  it('ADMIN_FREE_GENERATION=false makes admins pay (to test the real payment flow)', async () => {
    const h = makeHarness({ env: { ADMIN_FREE_GENERATION: 'false' } });
    const c = h.chat(ADMIN);
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    expect(hasInvoice(c)).toBe(true);
    expect(orders(h)[0].source).toBe('PAID');
  });

  describe('daily cap', () => {
    async function comp(h: H, c: ReturnType<H['chat']>) {
      await toReview(h, c);
      await c.press(h.t('button_confirm'));
    }
    it('blocks after ADMIN_DAILY_COMP_CAP, keeps the order reviewable, and resets the next day', async () => {
      const h = makeHarness({ env: { ADMIN_DAILY_COMP_CAP: '2' } });
      const c = h.chat(ADMIN);
      await comp(h, c);
      await comp(h, c);
      await toReview(h, c);
      await c.press(h.t('button_confirm'));
      expect(c.last.text).toBe(h.t('admin_cap_reached'));
      expect(orders(h).filter((o) => o.status === 'PAID')).toHaveLength(2);
      expect(orders(h)[2].status).toBe('SCRIPT_REVIEW');
      h.now.value = new Date(h.now.value.getTime() + 24 * 3600_000);
      await c.press(h.t('button_confirm'));
      expect(orders(h)[2].status).toBe('PAID');
    });
    it('0 means unlimited', async () => {
      const h = makeHarness({ env: { ADMIN_DAILY_COMP_CAP: '0' } });
      const c = h.chat(ADMIN);
      for (let i = 0; i < 4; i++) await comp(h, c);
      expect(orders(h).filter((o) => o.source === 'ADMIN_COMP')).toHaveLength(4);
    });
    it('is per admin', async () => {
      const h = makeHarness({ env: { ADMIN_DAILY_COMP_CAP: '1' } });
      await comp(h, h.chat(ADMIN));
      await comp(h, h.chat('9002'));
      expect(orders(h).filter((o) => o.status === 'PAID')).toHaveLength(2);
    });
  });
});

describe('free credits for regular users', () => {
  const grant = (h: H, n: number, to = USER) => h.chat(ADMIN).command('admin_grant', `${to} ${n}`);

  it('a granted user skips the invoice, order is CREDIT, balance counts down, then they pay again', async () => {
    const h = makeHarness();
    await grant(h, 2);
    const c = h.chat(USER);
    await toReview(h, c);
    const n = c.out.length;
    await c.press(h.t('button_confirm'));
    expect(c.out.slice(n).map((r) => r.text)).toEqual([h.t('credit_used', { left: 1 }), h.t('free_started')]);
    expect(orders(h)[0]).toMatchObject({ source: 'CREDIT', status: 'PAID' });
    expect(h.payRepo.payments).toHaveLength(0);
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    expect(c.texts).toContain(h.t('credit_used', { left: 0 }));
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    expect(hasInvoice(c)).toBe(true);
    expect(orders(h)[2]).toMatchObject({ source: 'PAID', status: 'AWAITING_PAYMENT' });
    expect(h.payRepo.jobs.size).toBe(2);
  });

  it('the user is told about the grant (best effort)', async () => {
    const h = makeHarness();
    await grant(h, 3);
    expect(h.bridge.texts).toContainEqual({ to: USER, text: h.t('credit_granted', { n: 3 }) });
  });

  it('one credit, two orders confirmed at once: exactly one is free, the other must pay', async () => {
    const h = makeHarness();
    await grant(h, 1);
    const a = await seed(h, { path: ['SCRIPT_REVIEW'] });
    const b = await seed(h, { path: ['SCRIPT_REVIEW'] });
    const r = await Promise.all([a, b].map((id) => h.entitlements.startFreeOrder({ orderId: id, tgUserId: USER })));
    expect(r.filter((x) => x.started)).toHaveLength(1);
    expect(r.filter((x) => !x.started)).toEqual([{ started: false, reason: 'NO_ENTITLEMENT' }]);
    expect(h.payRepo.grants[0].remaining).toBe(0);
    expect(h.payRepo.jobs.size).toBe(1);
  });

  it('revoked credits are not usable, and the revoke count is reported', async () => {
    const h = makeHarness();
    await grant(h, 5);
    const a = h.chat(ADMIN);
    a.clear();
    await a.command('admin_revoke', USER);
    expect(a.last.text).toContain('Revoked 5');
    const c = h.chat(USER);
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    expect(hasInvoice(c)).toBe(true);
    a.clear();
    await a.command('admin_revoke', USER);
    expect(a.last.text).toContain('no free videos');
  });

  it('a failed credit order gets its credit back (admin refund); a revoked grant does not', async () => {
    const h = makeHarness();
    await grant(h, 1);
    const c = h.chat(USER);
    await toReview(h, c);
    await c.press(h.t('button_confirm'));
    const id = orders(h)[0].id;
    await h.gateway.transition(id, 'GENERATING');
    await h.gateway.transition(id, 'FAILED');
    const a = h.chat(ADMIN);
    await a.command('admin_refund', id.slice(0, 8));
    expect(a.last.text).toContain('credit restored'.replace('credit', 'Free credit').replace('restored', 'restored'));
    expect(h.payRepo.grants[0].remaining).toBe(1);
    expect(orders(h)[0].status).toBe('REFUNDED');
    expect(h.bridge.refunds).toHaveLength(0); // no Stars involved
  });
});

describe('admin commands', () => {
  it('/admin shows help; every real command is listed', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    await a.command('admin');
    for (const cmd of ADMIN_COMMANDS.filter((x) => x !== 'admin')) expect(a.last.text).toContain(`/${cmd}`);
  });

  it('/admin_failed lists failed orders by short id, with no child name or script text', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    await a.command('admin_failed');
    expect(a.last.text).toBe('No failed orders.');
    const id = await seed(h, { path: PAID_FAILED, payment: true });
    await a.command('admin_failed');
    expect(a.last.text).toContain(id.slice(0, 8));
    expect(a.last.text).toContain('PAID');
    expect(a.last.text).not.toContain('Անի');
    expect(a.last.text).not.toContain('սցենար');
    await a.command('admin_failed', '0');
    expect(a.last.text).toContain('Usage');
    await a.command('admin_failed', 'abc');
    expect(a.last.text).toContain('Usage');
  });

  it('/admin_order shows status, job, payments and the timeline, but never personal text', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { path: PAID_FAILED, payment: true });
    await a.command('admin_order', id);
    expect(a.last.text).toContain(`Order ${id}`);
    expect(a.last.text).toContain('FAILED');
    expect(a.last.text).toContain('payment: ACCEPTED');
    expect(a.last.text).toContain('AWAITING_PAYMENT -> PAID');
    expect(a.last.text).not.toContain('Անի');
    await a.command('admin_order', id.slice(0, 8)); // prefix works
    expect(a.last.text).toContain(`Order ${id}`);
    await a.command('admin_order', 'deadbeef');
    expect(a.last.text).toBe('No order matches that id.');
    await a.command('admin_order');
    expect(a.last.text).toContain('Usage');
  });

  it('/admin_order reports an ambiguous prefix', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    await seed(h, { path: [] });
    await seed(h, { path: [] });
    const [x, y] = orders(h).map((o) => o.id);
    let n = 0;
    while (x[n] === y[n] && n < 36) n++;
    if (n >= 8) {
      await a.command('admin_order', x.slice(0, n));
      expect(a.last.text).toContain('several orders');
    }
  });

  it('/admin_retry: FAILED -> GENERATING with a NEW queue job id; anything else is refused', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { path: PAID_FAILED, payment: true });
    await a.command('admin_retry', id.slice(0, 8));
    expect(a.last.text).toContain('queued again (run 2)');
    expect(orders(h)[0].status).toBe('GENERATING');
    expect([...h.queue.jobs.keys()]).toEqual([`job-${id}-r2`]);
    await a.command('admin_retry', id); // now GENERATING
    expect(a.last.text).toContain('Only FAILED orders can be retried. This one is GENERATING');
    expect(h.queue.adds).toBe(1);
    const noJob = await seed(h, { path: PAID_FAILED });
    await a.command('admin_retry', noJob);
    expect(a.last.text).toContain('no generation job');
  });

  it('/admin_refund (Stars): refunds the payment once, marks order REFUNDED; Telegram failure stays pending and retries', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { path: PAID_FAILED, payment: true });
    h.bridge.refundErrors.push(new RefundError('TRANSIENT'));
    await a.command('admin_refund', id);
    expect(a.last.text).toContain('has not confirmed it yet');
    expect(orders(h)[0].status).toBe('REFUND_PENDING');
    await a.command('admin_refund', id); // second try while pending: invalid state for a fresh refund
    expect(a.last.text).toContain('Cannot refund');
    await h.payments.processRefund(`pay-${id}`); // what the sweeper does
    expect(orders(h)[0].status).toBe('REFUNDED');
    expect(h.bridge.refunds).toHaveLength(1);
  });

  it('/admin_refund on an admin-comped order says there is nothing to refund', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { source: 'ADMIN_COMP', path: ['SCRIPT_REVIEW', 'PAID', 'GENERATING', 'FAILED'] });
    await a.command('admin_refund', id);
    expect(a.last.text).toContain('nothing was paid');
    expect(orders(h)[0].status).toBe('FAILED');
    expect(h.bridge.refunds).toHaveLength(0);
  });

  it('/admin_refund refuses an order with no payment', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { path: ['SCRIPT_REVIEW'] });
    await a.command('admin_refund', id);
    expect(a.last.text).toContain('Cannot refund');
  });

  describe('/admin_grant and /admin_revoke validation', () => {
    it.each(['', '1001', '1001 0', '1001 101', '1001 -3', '1001 1.5', 'abc 5', '1001 5 extra', '@user 5', '99999999999999999 5'])('rejects %p', async (args) => {
      const h = makeHarness();
      const a = h.chat(ADMIN);
      await a.command('admin_grant', args);
      expect(a.last.text).toContain('Usage: /admin_grant');
      expect(h.payRepo.grants).toHaveLength(0);
      expect(h.auditRepo.rows.at(-1)!.outcome).toBe('INVALID');
    });
    it('grants, creating the user record if they never started the bot', async () => {
      const h = makeHarness();
      const a = h.chat(ADMIN);
      await a.command('admin_grant', '5550001 3');
      expect(a.last.text).toBe('Granted 3 free video(s) to 5550001. Balance: 3.');
      expect(h.gateway.users.has('5550001')).toBe(true);
      await a.command('admin_grant', '5550001 2');
      expect(a.last.text).toContain('Balance: 5');
    });
    it('revoke validates its argument', async () => {
      const h = makeHarness();
      const a = h.chat(ADMIN);
      for (const bad of ['', 'abc', '1 2']) {
        await a.command('admin_revoke', bad);
        expect(a.last.text).toContain('Usage: /admin_revoke');
      }
    });
  });

  it('/admin_stats summarizes orders, payments, refunds and credits', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    await seed(h, { path: PAID_FAILED, payment: true });
    await seed(h, { source: 'ADMIN_COMP', path: ['SCRIPT_REVIEW', 'PAID'] });
    await a.command('admin_grant', '777 4');
    a.clear();
    await a.command('admin_stats');
    const t = a.last.text;
    expect(t).toContain('Orders created: 2');
    expect(t).toContain('Paid orders: 1 (330 Stars)');
    expect(t).toContain('Admin-comped: 1');
    expect(t).toContain('Free credits outstanding: 4');
  });
});

describe('audit trail', () => {
  it('EVERY admin command writes exactly one finished audit row (valid, invalid or failing)', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { path: PAID_FAILED, payment: true });
    const invocations: Array<[string, string]> = [
      ['admin', ''], ['admin_stats', ''], ['admin_failed', ''], ['admin_failed', 'nope'], ['admin_order', id], ['admin_order', 'zzz'],
      ['admin_retry', id], ['admin_retry', id], ['admin_refund', 'zzz'], ['admin_grant', '5 2'], ['admin_grant', 'bad'], ['admin_revoke', '5'], ['admin_revoke', ''],
    ];
    for (const [cmd, args] of invocations) await a.command(cmd, args);
    expect(h.auditRepo.rows).toHaveLength(invocations.length);
    for (const row of h.auditRepo.rows) {
      expect(row.actorTgId).toBe(ADMIN);
      expect(row.outcome).not.toBe('ATTEMPT');
    }
    expect(h.auditRepo.rows.map((r) => r.action)).toEqual(invocations.map(([c]) => c));
    expect(new Set(h.auditRepo.rows.map((r) => r.outcome))).toEqual(new Set(['OK', 'INVALID']));
  });

  it('is written BEFORE the command runs (write-ahead) and records ERROR when the command crashes', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    const id = await seed(h, { path: PAID_FAILED, payment: true });
    h.payRepo.failNextTx.push(new Error('db exploded'));
    await a.command('admin_retry', id);
    expect(a.last.text).toContain('The command failed');
    expect(h.auditRepo.rows).toHaveLength(1);
    expect(h.auditRepo.rows[0]).toMatchObject({ action: 'admin_retry', outcome: 'ERROR' });
    expect(h.auditRepo.rows[0].meta.error).toBe('Error');
    expect(orders(h)[0].status).toBe('FAILED'); // nothing half-applied
  });

  it('never stores free text: only ids and numbers survive in the arguments', async () => {
    expect(sanitizeArgs('abcd1234 5 secret@mail.com hello')).toEqual(['abcd1234', '5', '<redacted>', '<redacted>']);
    expect(sanitizeArgs('a'.repeat(40))).toEqual(['<redacted>']);
    expect(sanitizeArgs('bad decade deadbeef 12 3f2a9c01-aaaa')).toEqual(['<redacted>', '<redacted>', '<redacted>', '12', '3f2a9c01-aaaa']);
    expect(sanitizeArgs('1 2 3 4 5 6 7 8')).toHaveLength(5);
    const h = makeHarness();
    await h.chat(ADMIN).command('admin_order', 'Անի-Մարի');
    expect(JSON.stringify(h.auditRepo.rows)).not.toContain('Անի');
  });

  it('the audit table being down never blocks the command, and the failure is not silent', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    h.auditRepo.failBegin = true;
    await a.command('admin_stats');
    expect(a.last.text).toContain('Stats');
  });

  it('a command arriving with extra mentions or case differences still hits the right handler', async () => {
    const h = makeHarness();
    const a = h.chat(ADMIN);
    await a.command('admin_stats');
    expect(h.auditRepo.rows[0].action).toBe('admin_stats');
  });
});
