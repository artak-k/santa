import { Global, Module } from '@nestjs/common';
import { COUNTER_STORE } from '../common/counter';
import { PrismaService } from './prisma.service';
import { RedisCounterStore } from './redis-counter.store';
import { RedisService } from './redis.service';

@Global()
@Module({ providers: [PrismaService, RedisService, { provide: COUNTER_STORE, useClass: RedisCounterStore }],
  exports: [PrismaService, RedisService, COUNTER_STORE] })
export class DatabaseModule {}
