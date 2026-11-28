import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { RedisService } from '../database/redis.service';
import { GenerationQueue } from './types';

export const GENERATION_QUEUE_NAME = 'generation';

/** BullMQ producer. The worker that consumes it arrives in Phase 5. Created lazily on first use. */
@Injectable()
export class BullGenerationQueue implements GenerationQueue, OnModuleDestroy {
  private queue: Queue | null = null;
  private conn: Redis | null = null;

  constructor(
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  private get q(): Queue {
    this.conn ??= this.redis.client.duplicate();
    this.queue ??= new Queue(GENERATION_QUEUE_NAME, {
      connection: this.conn,
      defaultJobOptions: {
        attempts: this.cfg.JOB_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: this.cfg.JOB_BACKOFF_MS },
        removeOnComplete: { age: 3600 },
        removeOnFail: false,
      },
    });
    return this.queue;
  }

  async enqueue(job: { jobId: string; orderId: string }) {
    // A fixed BullMQ jobId makes this idempotent: adding an existing id is a no-op.
    await this.q.add('generate', { orderId: job.orderId, jobId: job.jobId }, { jobId: job.jobId });
  }

  async onModuleDestroy() {
    await this.queue?.close();
    // BullMQ does not close a connection it was handed, so close ours or the process cannot exit.
    await this.conn?.quit().catch(() => this.conn?.disconnect());
  }
}
