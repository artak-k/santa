import { classifyFailure, RetryableGenerationError } from '../src/generation/generation-pipeline.service';
import { RenderError } from '../src/generation/providers/ffmpeg-renderer';
import { StorageError } from '../src/generation/providers/s3-storage.provider';
import { TtsError } from '../src/generation/providers/tts.provider';
import { OrderStatus } from '../src/orders/order-status';
import { DeliveryError } from '../src/payments/types';
import { makeHarness } from './support/harness';
import { makePipeline } from './support/memory-generation';

type H = ReturnType<typeof makeHarness>;
const USER = '1001';
const ADMIN = '9001';
const SCRIPT = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շնորհավոր Նոր տարի։';

function setup(env: Record<string, string> = {}) {
  const h = makeHarness({ env });
  return { h, ...makePipeline(h) };
}

/** A real paid order: AWAITING_PAYMENT -> successful payment -> PAID + job (through the real PaymentsService). */
async function paidOrder(h: H, tg = USER) {
  const u = await h.gateway.ensureUser(tg);
  const o = await h.gateway.createDraft(u.id, 330);
  await h.gateway.update(o.id, { childName: 'Անի', script: SCRIPT });
  await h.gateway.transition(o.id, 'SCRIPT_REVIEW');
  await h.gateway.transition(o.id, 'AWAITING_PAYMENT');
  await h.payments.onSuccessfulPayment({ tgUserId: tg, payload: `o:${o.id}`, currency: 'XTR', totalAmount: 330, chargeId: `ch-${o.id}` });
  h.bridge.texts.length = 0; // ignore the "payment received" message
  return o.id;
}
async function freeOrder(h: H, tg: string) {
  const c = h.chat(tg);
  await c.command('start');
  await c.press(h.t('start.button_create'));
  await c.say('Անի');
  await c.press(h.t('button_skip'));
  await c.press(h.t('button_skip'));
  await c.press(h.t('button_write_own'));
  await c.say(SCRIPT);
  await c.press(h.t('button_confirm'));
  const o = [...h.gateway.orders.values()].find((x) => h.gateway.users.get(tg) === x.userId)!;
  h.bridge.texts.length = 0;
  return o.id;
}
const status = (h: H, id: string) => h.gateway.orders.get(id)!.status;
const job = (h: H, id: string) => [...h.payRepo.jobs.values()].find((j: any) => j.orderId === id)!;
const run = (p: ReturnType<typeof makePipeline>, id: string, attempt = 1, max = 3) => p.pipeline.run({ orderId: id, attempt, maxAttempts: max });

describe('happy path', () => {
  it('PAID -> GENERATING -> READY: speech, video, one delivery with the support caption, media recorded', async () => {
    const { h, pipeline, tts, renderer, storage } = setup({ MEDIA_RETENTION_DAYS: '10' });
    const id = await paidOrder(h);
    expect(await pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 })).toEqual({ status: 'done' });

    expect(status(h, id)).toBe('READY');
    expect(h.gateway.events.map((e) => e.to)).toEqual(['SCRIPT_REVIEW', 'AWAITING_PAYMENT', 'PAID', 'GENERATING', 'READY']);
    expect(tts.calls).toHaveLength(1);
    expect(tts.calls[0].text).toBe(SCRIPT);
    expect(renderer.calls).toHaveLength(1);
    expect(renderer.calls[0]).toMatchObject({ childName: 'Անի', audioMimeType: 'audio/mpeg' });
    expect(h.bridge.videos).toEqual([{ to: USER, bytes: 2048, caption: h.t('ready'), filename: 'dzmer-pap.mp4' }]);
    expect(h.t('ready')).toContain('/paysupport');
    const j = job(h, id);
    expect(j).toMatchObject({ status: 'SUCCEEDED', stage: 'DONE', attempts: 1, lastErrorCode: null });
    expect(j.deliveredAt).toBeInstanceOf(Date);
    expect(await storage.get(`orders/${id}/voice.mp3`)).toBeNull(); // raw voice deleted after delivery
    expect(j.audioKey).toBeNull();
    expect(await storage.get(`orders/${id}/video.mp4`)).not.toBeNull();
    const media = h.payRepo.media.get(id)!;
    expect(media.key).toBe(`orders/${id}/video.mp4`);
    expect(media.expiresAt.getTime()).toBe(h.now.value.getTime() + 10 * 86_400_000);
  });

  it('normalizes only whitespace in the approved script (no rewriting)', async () => {
    const { h, pipeline, tts } = setup();
    const id = await paidOrder(h);
    await h.gateway.update(id, { script: '  Բարև,\n\n  Անի։   Շնորհավոր։  ' });
    await pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 });
    expect(tts.calls[0].text).toBe('Բարև, Անի։ Շնորհավոր։');
  });

  it('never touches payments: no new payments, no refunds', async () => {
    const { h, pipeline } = setup();
    const id = await paidOrder(h);
    const before = JSON.stringify(h.payRepo.payments);
    await pipeline.run({ orderId: id, attempt: 1, maxAttempts: 3 });
    expect(JSON.stringify(h.payRepo.payments)).toBe(before);
    expect(h.bridge.refunds).toHaveLength(0);
  });

  it('running a finished job again does nothing (no second video, no second TTS call)', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    await run(p, id);
    expect(await run(p, id)).toEqual({ status: 'skipped', reason: 'ALREADY_DONE' });
    expect(p.tts.calls).toHaveLength(1);
    expect(p.h.bridge.videos).toHaveLength(1);
  });
});

describe('retries are safe', () => {
  it('a temporary TTS failure is retried: user gets ONE "retrying" note, then the video, with no failure message', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('busy', 'RATE_LIMITED', true, 429));
    await expect(run(p, id, 1)).rejects.toBeInstanceOf(RetryableGenerationError);
    expect(status(p.h, id)).toBe('GENERATING'); // not FAILED
    expect(job(p.h, id).lastErrorCode).toBe('TTS_RATE_LIMITED');
    expect(p.h.bridge.texts.map((t) => t.text)).toEqual([p.h.t('generation_retrying')]);
    expect(await run(p, id, 2)).toEqual({ status: 'done' });
    expect(status(p.h, id)).toBe('READY');
    expect(p.h.bridge.videos).toHaveLength(1);
    expect(p.h.bridge.texts.map((t) => t.text)).toEqual([p.h.t('generation_retrying')]);
    expect(p.h.payRepo.payments).toHaveLength(1);
  });

  it('the "retrying" note is sent only after the FIRST failed attempt', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('x', 'PROVIDER_UNAVAILABLE', true), new TtsError('x', 'PROVIDER_UNAVAILABLE', true));
    await expect(run(p, id, 1, 4)).rejects.toBeInstanceOf(RetryableGenerationError);
    await expect(run(p, id, 2, 4)).rejects.toBeInstanceOf(RetryableGenerationError);
    expect(p.h.bridge.texts).toHaveLength(1);
  });

  it('RESUME: if speech succeeded and the render fails, the next attempt does NOT call TTS again', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.renderer.errors.push(new RenderError('FFMPEG_TIMEOUT', true));
    await expect(run(p, id, 1)).rejects.toBeInstanceOf(RetryableGenerationError);
    expect(p.tts.calls).toHaveLength(1);
    expect(job(p.h, id).audioKey).toBe(`orders/${id}/voice.mp3`);
    expect(await run(p, id, 2)).toEqual({ status: 'done' });
    expect(p.tts.calls).toHaveLength(1); // the paid-for speech was reused
    expect(p.renderer.calls).toHaveLength(2);
  });

  it('RESUME: if the video was rendered but delivery failed, the next attempt neither re-renders nor re-synthesizes', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.h.bridge.videoErrors.push(new DeliveryError('TRANSIENT'));
    await expect(run(p, id, 1)).rejects.toBeInstanceOf(RetryableGenerationError);
    expect(await run(p, id, 2)).toEqual({ status: 'done' });
    expect(p.tts.calls).toHaveLength(1);
    expect(p.renderer.calls).toHaveLength(1);
    expect(p.h.bridge.videos).toHaveLength(1);
  });

  it('a retry after the video was already sent (crash before READY) never sends it again', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    await run(p, id);
    // simulate: everything was sent and stored, but the order never reached READY
    p.h.gateway.orders.get(id)!.status = 'GENERATING';
    job(p.h, id).status = 'RUNNING';
    expect(await run(p, id, 2)).toEqual({ status: 'done' });
    expect(p.h.bridge.videos).toHaveLength(1);
    expect(p.tts.calls).toHaveLength(1);
    expect(status(p.h, id)).toBe('READY');
  });

  it('if stored speech disappeared, it is regenerated (and only then)', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.renderer.errors.push(new RenderError('FFMPEG_KILLED', true));
    await expect(run(p, id, 1)).rejects.toBeInstanceOf(RetryableGenerationError);
    await p.storage.delete(`orders/${id}/voice.mp3`);
    expect(await run(p, id, 2)).toEqual({ status: 'done' });
    expect(p.tts.calls).toHaveLength(2);
  });

  it('retry attempts keep the same order and never create payments, jobs or refunds', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('x', 'NETWORK', true), new TtsError('x', 'NETWORK', true));
    await expect(run(p, id, 1)).rejects.toThrow();
    await expect(run(p, id, 2)).rejects.toThrow();
    await run(p, id, 3);
    expect(p.h.payRepo.payments).toHaveLength(1);
    expect(p.h.payRepo.jobs.size).toBe(1);
    expect(p.h.bridge.refunds).toHaveLength(0);
  });
});

describe('final failure', () => {
  it('a NON-retryable error fails immediately: FAILED, refund button for the payer, admins alerted, no further TTS calls', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('bad request', 'INVALID_REQUEST', false, 422));
    expect(await run(p, id, 1)).toEqual({ status: 'failed_final', code: 'TTS_INVALID_REQUEST' });
    expect(status(p.h, id)).toBe('FAILED');
    expect(job(p.h, id)).toMatchObject({ status: 'FAILED', lastErrorCode: 'TTS_INVALID_REQUEST' });
    const msg = p.h.bridge.texts.at(-1)!;
    expect(msg.text).toBe(p.h.t('generation_failed'));
    expect(msg.buttons).toEqual([[{ text: p.h.t('button_request_refund'), data: `refund|${id}` }]]);
    expect(p.h.bridge.alerts[0]).toContain('GENERATION FAILED');
    expect(p.h.bridge.alerts[0]).toContain('TTS_INVALID_REQUEST');
    expect(p.h.bridge.alerts[0]).not.toContain('Անի');
    expect(p.tts.calls).toHaveLength(1);
    expect(p.h.bridge.videos).toHaveLength(0);
    expect(p.h.bridge.refunds).toHaveLength(0); // the user decides: refund is one tap away, never automatic
  });

  it('exhausting the attempts on a retryable error ends in the same FAILED state', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('x', 'PROVIDER_UNAVAILABLE', true));
    expect(await run(p, id, 3, 3)).toMatchObject({ status: 'failed_final', code: 'TTS_PROVIDER_UNAVAILABLE' });
    expect(status(p.h, id)).toBe('FAILED');
  });

  it('the refund button the user receives actually works end to end', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('x', 'INVALID_REQUEST', false));
    await run(p, id);
    const c = p.h.chat(USER);
    await c.raw(p.h.bridge.texts.at(-1)!.buttons![0][0].data);
    expect(c.last.text).toBe(p.h.t('refund_done'));
    expect(status(p.h, id)).toBe('REFUNDED');
    expect(p.h.bridge.refunds).toHaveLength(1);
  });

  it('an admin can retry the failed order and it completes with no new payment', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.errors.push(new TtsError('x', 'INVALID_REQUEST', false));
    await run(p, id);
    await p.h.chat(ADMIN).command('admin_retry', id.slice(0, 8));
    expect(status(p.h, id)).toBe('GENERATING');
    expect(job(p.h, id)).toMatchObject({ status: 'QUEUED', runNumber: 2 });
    expect(await run(p, id)).toEqual({ status: 'done' });
    expect(status(p.h, id)).toBe('READY');
    expect(p.h.payRepo.payments).toHaveLength(1);
  });

  it.each([
    ['empty script', async (p: ReturnType<typeof setup>, id: string) => void (await p.h.gateway.update(id, { script: '   ' })), 'EMPTY_SCRIPT'],
    ['video over the Telegram limit', async (p: ReturnType<typeof setup>) => void (p.renderer.bytes = 60 * 1024 * 1024), 'VIDEO_TOO_LARGE'],
  ])('%s is a final failure', async (_n, arrange, code) => {
    const p = setup();
    const id = await paidOrder(p.h);
    await arrange(p, id);
    expect(await run(p, id)).toEqual({ status: 'failed_final', code });
    expect(p.h.bridge.videos).toHaveLength(0);
  });

  it('a user who blocked the bot cannot be delivered to: final failure, admins alerted', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.h.bridge.videoErrors.push(new DeliveryError('BLOCKED'));
    expect(await run(p, id)).toEqual({ status: 'failed_final', code: 'DELIVERY_BLOCKED' });
    expect(p.h.bridge.alerts[0]).toContain('DELIVERY_BLOCKED');
    expect(status(p.h, id)).toBe('FAILED');
  });
});

describe('free orders', () => {
  it('CREDIT order that fails for good: credit restored once, free-order message, no refund button, admin refund cannot double-restore', async () => {
    const p = setup();
    await p.h.chat(ADMIN).command('admin_grant', `${USER} 1`);
    const id = await freeOrder(p.h, USER);
    expect(p.h.payRepo.grants[0].remaining).toBe(0);
    p.tts.errors.push(new TtsError('x', 'INVALID_REQUEST', false));
    expect(await run(p, id)).toMatchObject({ status: 'failed_final' });
    expect(p.h.payRepo.grants[0].remaining).toBe(1);
    expect(p.h.bridge.texts.at(-1)).toMatchObject({ text: p.h.t('generation_failed_free') });
    expect(p.h.bridge.texts.at(-1)!.buttons).toBeUndefined();
    expect(p.h.bridge.alerts[0]).toContain('credit restored');
    await p.h.chat(ADMIN).command('admin_refund', id);
    expect(p.h.payRepo.grants[0].remaining).toBe(1); // NOT 2
    expect(status(p.h, id)).toBe('REFUNDED');
  });

  it('ADMIN_COMP order: runs the same pipeline, delivers to the admin, no payment anywhere', async () => {
    const p = setup();
    const id = await freeOrder(p.h, ADMIN);
    expect(await run(p, id)).toEqual({ status: 'done' });
    expect(p.h.bridge.videos).toEqual([expect.objectContaining({ to: ADMIN })]);
    expect(p.h.payRepo.payments).toHaveLength(0);
  });

  it('a failed ADMIN_COMP order gets the free message and no refund button', async () => {
    const p = setup();
    const id = await freeOrder(p.h, ADMIN);
    p.tts.errors.push(new TtsError('x', 'AUTH', false, 401));
    await run(p, id);
    expect(p.h.bridge.texts.at(-1)).toMatchObject({ text: p.h.t('generation_failed_free') });
    expect(p.h.bridge.texts.at(-1)!.buttons).toBeUndefined();
  });
});

describe('orders that must not be generated', () => {
  it.each(['REFUND_PENDING', 'REFUNDED', 'CANCELLED', 'FAILED', 'AWAITING_PAYMENT', 'DRAFT'] as OrderStatus[])('skips an order in %s without calling any provider', async (st) => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.h.gateway.orders.get(id)!.status = st;
    expect(await run(p, id)).toEqual({ status: 'skipped', reason: `ORDER_${st}` });
    expect(p.tts.calls).toHaveLength(0);
    expect(p.h.bridge.videos).toHaveLength(0);
    expect(status(p.h, id)).toBe(st);
  });

  it('skips unknown orders and orders without a job', async () => {
    const p = setup();
    expect(await run(p, '00000000-0000-0000-0000-000000000000')).toEqual({ status: 'skipped', reason: 'ORDER_MISSING' });
    const u = await p.h.gateway.ensureUser(USER);
    const o = await p.h.gateway.createDraft(u.id, 330);
    expect(await run(p, o.id)).toEqual({ status: 'skipped', reason: 'NO_JOB' });
  });

  it('REFUND DURING GENERATION: if the order is refunded while we work, the video is never delivered', async () => {
    const p = setup();
    const id = await paidOrder(p.h);
    p.tts.hook = () => { p.h.gateway.orders.get(id)!.status = 'REFUND_PENDING'; }; // admin refunds mid-run
    expect(await run(p, id)).toEqual({ status: 'skipped', reason: 'ORDER_CHANGED' });
    expect(p.h.bridge.videos).toHaveLength(0);
    expect(status(p.h, id)).toBe('REFUND_PENDING');
  });
});

describe('error classification', () => {
  it('maps provider errors to retryable / final with stable codes', () => {
    const c = (e: unknown) => { const f = classifyFailure(e); return [f.code, f.retryable]; };
    expect(c(new TtsError('x', 'RATE_LIMITED', true))).toEqual(['TTS_RATE_LIMITED', true]);
    expect(c(new TtsError('x', 'INVALID_REQUEST', false))).toEqual(['TTS_INVALID_REQUEST', false]);
    expect(c(new RenderError('FFMPEG_FAILED', false))).toEqual(['RENDER_FFMPEG_FAILED', false]);
    expect(c(new RenderError('FFMPEG_TIMEOUT', true))).toEqual(['RENDER_FFMPEG_TIMEOUT', true]);
    expect(c(new StorageError('AccessDenied', false))).toEqual(['STORAGE_AccessDenied', false]);
    expect(c(new DeliveryError('TRANSIENT'))).toEqual(['DELIVERY_TRANSIENT', true]);
    expect(c(new DeliveryError('BLOCKED'))).toEqual(['DELIVERY_BLOCKED', false]);
    expect(c(new DeliveryError('TOO_LARGE'))).toEqual(['DELIVERY_TOO_LARGE', false]);
    expect(c(new Error('db connection lost'))).toEqual(['UNEXPECTED', true]);
  });
});

describe('end to end through the whole system (no network)', () => {
  it('parent: chat -> invoice -> payment -> generation -> video in chat', async () => {
    const p = setup();
    const c = p.h.chat(USER);
    await c.command('start');
    await c.press(p.h.t('start.button_create'));
    await c.say('Անի');
    await c.press(p.h.t('button_skip'));
    await c.press(p.h.t('button_skip'));
    await c.press(p.h.t('button_ai_draft'));
    await c.press(p.h.t('tone_warm'));
    await c.press(p.h.t('button_confirm'));
    const inv = c.last.invoice!;
    await p.h.payments.preCheckout({ tgUserId: USER, payload: inv.payload, currency: 'XTR', totalAmount: inv.priceStars });
    await p.h.payments.onSuccessfulPayment({ tgUserId: USER, payload: inv.payload, currency: 'XTR', totalAmount: inv.priceStars, chargeId: 'real-1' });
    const jobId = p.h.queue.jobs.values().next().value!;
    expect(await run(p, jobId.orderId)).toEqual({ status: 'done' });
    expect(p.h.bridge.videos).toHaveLength(1);
    expect(status(p.h, jobId.orderId)).toBe('READY');
  });
});
