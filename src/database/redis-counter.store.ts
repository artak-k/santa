import { Inject, Injectable } from '@nestjs/common';
import { CounterStore } from '../common/counter';
import { RedisService } from './redis.service';

@Injectable()
export class RedisCounterStore implements CounterStore {
  constructor(@Inject(RedisService) private readonly redis: RedisService) {}

  async get(key: string) {
    return Number((await this.redis.client.get(key)) ?? 0);
  }

  async incr(key: string, ttlSeconds: number) {
    // EXPIRE ... NX needs Redis 7+
    const res = await this.redis.client.multi().incr(key).expire(key, ttlSeconds, 'NX').exec();
    return Number(res?.[0]?.[1] ?? 0);
  }
}
