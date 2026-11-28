import { UnrecoverableError } from 'bullmq';
import { handleGenerationJob } from './generation.worker';
import { RetryableGenerationError } from './generation-pipeline.service';

const ID = '11111111-2222-3333-4444-555555555555';
const job = (over: object = {}) => ({ data: { orderId: ID }, attemptsMade: 0, opts: { attempts: 5 }, ...over });

describe('handleGenerationJob', () => {
  it('passes 1-based attempt numbers and the job attempt limit to the pipeline', async () => {
    const run = jest.fn(async (_i: unknown) => ({ status: 'done' as const }));
    await handleGenerationJob({ run }, job({ attemptsMade: 2 }), 3);
    expect(run).toHaveBeenCalledWith({ orderId: ID, attempt: 3, maxAttempts: 5 });
  });

  it('falls back to the configured attempts when the job has none', async () => {
    const run = jest.fn(async (_i: unknown) => ({ status: 'done' as const }));
    await handleGenerationJob({ run }, job({ opts: {} }), 4);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ maxAttempts: 4 }));
  });

  it('lets a retryable failure through, so BullMQ schedules a retry with backoff', async () => {
    const run = jest.fn(async (_i: unknown) => { throw new RetryableGenerationError('TTS_NETWORK'); });
    await expect(handleGenerationJob({ run }, job(), 3)).rejects.toBeInstanceOf(RetryableGenerationError);
  });

  it('turns a recorded final failure into UnrecoverableError (no more retries)', async () => {
    const run = jest.fn(async (_i: unknown) => ({ status: 'failed_final' as const, code: 'TTS_AUTH' }));
    await expect(handleGenerationJob({ run }, job(), 3)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('skipped orders complete quietly', async () => {
    const run = jest.fn(async (_i: unknown) => ({ status: 'skipped' as const, reason: 'ALREADY_DONE' }));
    await expect(handleGenerationJob({ run }, job(), 3)).resolves.toEqual({ status: 'skipped', reason: 'ALREADY_DONE' });
  });

  it.each([{}, { orderId: 5 }, { orderId: 'not-a-uuid' }, { orderId: "x'; DROP TABLE" }])('rejects malformed job data %p without calling the pipeline', async (data) => {
    const run = jest.fn();
    await expect(handleGenerationJob({ run } as any, job({ data }), 3)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(run).not.toHaveBeenCalled();
  });
});
