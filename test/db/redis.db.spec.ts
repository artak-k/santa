import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { validateEnv } from '../../src/config/env.schema';
import { RedisService } from '../../src/database/redis.service';
import { RedisCounterStore } from '../../src/database/redis-counter.store';
import { RetryableGenerationError } from '../../src/generation/generation-pipeline.service';
import { GenerationWorkerService } from '../../src/generation/generation.worker';
import { BullGenerationQueue, GENERATION_QUEUE_NAME } from '../../src/payments/generation-queue';
import { redisDescribe, REDIS_URL } from './db';

const ID = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const cfg = (extra: Record<string, string> = {}) => validateEnv({ NODE_ENV: 'test', REDIS_URL, DATABASE_URL: 'postgresql://x:x@localhost/x', JOB_BACKOFF_MS: '50', JOB_MAX_ATTEMPTS: '3', ...extra });

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

redisDescribe('Redis and BullMQ (real Redis)', () => {
  let redis: RedisService;
  let raw: Redis;
  let queue: BullGenerationQueue;
  const conns: Redis[] = [];
  const readQueue = () => {
    const c = raw.duplicate();
    conns.push(c);
    return new Queue(GENERATION_QUEUE_NAME, { connection: c });
  };

  beforeAll(() => {
    redis = new RedisService(cfg());
    raw = new Redis(REDIS_URL as string);
  });
  afterAll(async () => {
    await redis.onModuleDestroy();
    raw.disconnect();
  });
  beforeEach(async () => {
    await raw.flushdb();
    queue = new BullGenerationQueue(redis, cfg());
  });
  afterEach(async () => {
    await queue.onModuleDestroy();
    for (const c of conns.splice(0)) c.disconnect();
  });

  it('RedisService answers ping', async () => {
    expect(await redis.ping()).toBe('PONG');
  });

  describe('RedisCounterStore (rate limits, caps)', () => {
    it('counts up, reads back, and sets the expiry only once (EXPIRE ... NX)', async () => {
      const c = new RedisCounterStore(redis);
      expect(await c.get('k')).toBe(0);
      expect(await c.incr('k', 100)).toBe(1);
      const ttl1 = await raw.ttl('k');
      expect(ttl1).toBeGreaterThan(90);
      await new Promise((r) => setTimeout(r, 1100));
      expect(await c.incr('k', 100)).toBe(2);
      expect(await raw.ttl('k')).toBeLessThanOrEqual(ttl1 - 1); // the second incr did NOT push the expiry out
      expect(await c.get('k')).toBe(2);
    });
    it('is atomic under concurrency', async () => {
      const c = new RedisCounterStore(redis);
      await Promise.all(Array.from({ length: 50 }, () => c.incr('burst', 60)));
      expect(await c.get('burst')).toBe(50);
    });
    it('keys expire', async () => {
      const c = new RedisCounterStore(redis);
      await c.incr('short', 1);
      await new Promise((r) => setTimeout(r, 1500));
      expect(await c.get('short')).toBe(0);
    });
  });

  describe('queue producer', () => {
    it('enqueueing the same job id twice creates ONE job; a retry run id creates another', async () => {
      await queue.enqueue({ jobId: ID(1), orderId: ID(1) });
      await queue.enqueue({ jobId: ID(1), orderId: ID(1) });
      await queue.enqueue({ jobId: `${ID(1)}-r2`, orderId: ID(1) });
      const q = readQueue();
      expect((await q.getJobCounts('waiting', 'delayed', 'active')).waiting).toBe(2);
      expect((await q.getJob(ID(1)))!.data).toEqual({ orderId: ID(1), jobId: ID(1) });
      await q.close();
    });

    it('jobs carry the configured attempts and exponential backoff', async () => {
      await queue.enqueue({ jobId: ID(2), orderId: ID(2) });
      const q = readQueue();
      const job = (await q.getJob(ID(2)))!;
      expect(job.opts.attempts).toBe(3);
      expect(job.opts.backoff).toEqual({ type: 'exponential', delay: 50 });
      await q.close();
    });
  });

  describe('worker (the real GenerationWorkerService on real BullMQ)', () => {
    const start = async (run: jest.Mock) => {
      const worker = new GenerationWorkerService({ run } as any, redis, cfg({ NODE_ENV: 'development', WORKER_CONCURRENCY: '2' }));
      await worker.onApplicationBootstrap();
      return worker;
    };
    const state = async (id: string) => {
      const q = readQueue();
      const j = await q.getJob(id);
      const out = { state: await j?.getState(), attemptsMade: j?.attemptsMade, failedReason: j?.failedReason };
      await q.close();
      return out;
    };

    it('processes a job and passes 1-based attempt numbers', async () => {
      const run = jest.fn(async () => ({ status: 'done' as const }));
      const w = await start(run);
      await queue.enqueue({ jobId: ID(10), orderId: ID(10) });
      await waitFor(async () => (await state(ID(10))).state === 'completed');
      expect(run).toHaveBeenCalledWith({ orderId: ID(10), attempt: 1, maxAttempts: 3 });
      await w.onModuleDestroy();
    });

    it('RETRY: a retryable failure is retried with backoff and then succeeds (attempt 3)', async () => {
      const run = jest.fn()
        .mockRejectedValueOnce(new RetryableGenerationError('TTS_NETWORK'))
        .mockRejectedValueOnce(new RetryableGenerationError('TTS_NETWORK'))
        .mockResolvedValueOnce({ status: 'done' });
      const w = await start(run);
      await queue.enqueue({ jobId: ID(11), orderId: ID(11) });
      await waitFor(async () => (await state(ID(11))).state === 'completed');
      expect(run.mock.calls.map((c) => c[0].attempt)).toEqual([1, 2, 3]);
      expect((await state(ID(11))).attemptsMade).toBe(3);
      await w.onModuleDestroy();
    });

    it('a final failure is NOT retried again (UnrecoverableError)', async () => {
      const run = jest.fn(async () => ({ status: 'failed_final' as const, code: 'TTS_AUTH' }));
      const w = await start(run);
      await queue.enqueue({ jobId: ID(12), orderId: ID(12) });
      await waitFor(async () => (await state(ID(12))).state === 'failed');
      await new Promise((r) => setTimeout(r, 400)); // give a (wrong) retry time to happen
      expect(run).toHaveBeenCalledTimes(1);
      expect((await state(ID(12))).failedReason).toBe('TTS_AUTH');
      await w.onModuleDestroy();
    });

    it('retryable failures stop after the maximum attempts', async () => {
      const run = jest.fn(async () => { throw new RetryableGenerationError('X'); });
      const w = await start(run);
      await queue.enqueue({ jobId: ID(13), orderId: ID(13) });
      await waitFor(async () => (await state(ID(13))).state === 'failed');
      expect(run).toHaveBeenCalledTimes(3);
      await w.onModuleDestroy();
    });

    it('malformed job data is rejected without calling the pipeline', async () => {
      const run = jest.fn();
      const w = await start(run);
      const q = readQueue();
      await q.add('generate', { orderId: 'not-a-uuid' }, { jobId: 'bad-1' });
      await q.close();
      await waitFor(async () => (await state('bad-1')).state === 'failed');
      expect(run).not.toHaveBeenCalled();
      await w.onModuleDestroy();
    });

    it('graceful shutdown waits for the running job to finish', async () => {
      let finished = false;
      const run = jest.fn(async () => { await new Promise((r) => setTimeout(r, 400)); finished = true; return { status: 'done' as const }; });
      const w = await start(run);
      await queue.enqueue({ jobId: ID(14), orderId: ID(14) });
      await waitFor(() => run.mock.calls.length > 0);
      await w.onModuleDestroy(); // must not cut the job off
      expect(finished).toBe(true);
    });

    it('the worker stays off when WORKER_ENABLED=false or in tests', async () => {
      for (const extra of [{ NODE_ENV: 'development', WORKER_ENABLED: 'false' }, { NODE_ENV: 'test' }] as Array<Record<string, string>>) {
        const run = jest.fn(async () => ({ status: 'done' as const }));
        const w = new GenerationWorkerService({ run } as any, redis, cfg(extra));
        await w.onApplicationBootstrap();
        await queue.enqueue({ jobId: ID(15), orderId: ID(15) });
        await new Promise((r) => setTimeout(r, 200));
        expect(run).not.toHaveBeenCalled();
        await w.onModuleDestroy();
        await raw.flushdb();
      }
    });
  });
});
