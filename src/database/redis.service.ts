import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: Redis;
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    // BullMQ requires maxRetriesPerRequest = null on its connections.
    this.client = new Redis(config.REDIS_URL as string, { maxRetriesPerRequest: null, lazyConnect: false });
  }
  async ping(): Promise<string> {
    return this.client.ping();
  }
  async onModuleDestroy() {
    await this.client.quit().catch(() => this.client.disconnect());
  }
}
