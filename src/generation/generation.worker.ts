import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { UnrecoverableError, Worker } from 'bullmq';
import type Redis from 'ioredis';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { resolveProviders } from '../config/env.schema';
import { RedisService } from '../database/redis.service';
import { GENERATION_QUEUE_NAME } from '../payments/generation-queue';
import { GenerationPipelineService } from './generation-pipeline.service';
import { FfmpegRenderer } from './providers/ffmpeg-renderer';
import { VIDEO_RENDERER, VideoRenderer } from './providers/renderer.provider';

/** The slice of a BullMQ job the handler needs (so it can be tested without Redis). */
export interface JobLike {
  data: { orderId?: unknown };
  attemptsMade: number;
  opts: { attempts?: number };
}

/**
 * Runs one job. A retryable failure is rethrown so BullMQ schedules the next attempt with backoff.
 * A final failure has already been recorded by the pipeline (order FAILED, user told); it is turned
 * into an UnrecoverableError so BullMQ does not retry it again.
 */
export async function handleGenerationJob(pipeline: Pick<GenerationPipelineService, 'run'>, job: JobLike, defaultAttempts: number) {
  const orderId = job.data.orderId;
  if (typeof orderId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(orderId)) throw new UnrecoverableError('BAD_JOB_DATA');
  const outcome = await pipeline.run({ orderId, attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? defaultAttempts });
  if (outcome.status === 'failed_final') throw new UnrecoverableError(outcome.code);
  return outcome;
}

@Injectable()
export class GenerationWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(GenerationWorkerService.name);
  private worker: Worker | null = null;
  private conn: Redis | null = null;

  constructor(
    @Inject(GenerationPipelineService) private readonly pipeline: GenerationPipelineService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Optional() @Inject(VIDEO_RENDERER) private readonly renderer?: VideoRenderer,
  ) {}

  async onApplicationBootstrap() {
    if (this.cfg.NODE_ENV === 'test' || !this.cfg.WORKER_ENABLED) {
      this.log.log('Generation worker is disabled');
      return;
    }
    if (resolveProviders(this.cfg).renderer === 'ffmpeg' && this.renderer instanceof FfmpegRenderer) {
      await this.renderer.preflight().catch((e: Error) => this.log.error(`FFmpeg preflight failed: ${e.message}. Videos cannot be rendered until this is fixed.`));
    }
    this.conn = this.redis.client.duplicate();
    this.worker = new Worker(GENERATION_QUEUE_NAME, (job) => handleGenerationJob(this.pipeline, job, this.cfg.JOB_MAX_ATTEMPTS), {
      connection: this.conn,
      concurrency: this.cfg.WORKER_CONCURRENCY,
    });
    this.worker.on('error', (e) => this.log.error(`worker error: ${e.name}`));
    this.worker.on('failed', (job, e) => this.log.warn(`job ${job?.id ?? '?'} failed: ${e.name}`));
    this.log.log(`Generation worker started (concurrency ${this.cfg.WORKER_CONCURRENCY})`);
  }

  /** Graceful shutdown: finish the running jobs, accept no new ones. */
  async onModuleDestroy() {
    await this.worker?.close();
    await this.conn?.quit().catch(() => this.conn?.disconnect());
  }
}
