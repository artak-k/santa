import { Controller, Get, Inject } from '@nestjs/common';
import { HealthCheck, HealthCheckError, HealthCheckService, HealthIndicatorResult } from '@nestjs/terminus';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../database/redis.service';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(HealthCheckService) private readonly health: HealthCheckService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    return this.health.check([() => this.database(), () => this.cache()]);
  }

  /** Terminus turns a HealthCheckError into HTTP 503 with per-component details (plain errors become 500). */
  private async probe(name: string, fn: () => Promise<unknown>): Promise<HealthIndicatorResult> {
    try {
      await fn();
      return { [name]: { status: 'up' } };
    } catch {
      // Deliberately no error message: it can contain connection strings.
      throw new HealthCheckError(`${name} check failed`, { [name]: { status: 'down' } });
    }
  }

  private database() {
    return this.probe('database', () => this.prisma.$queryRaw`SELECT 1`);
  }

  private cache() {
    return this.probe('redis', async () => {
      if ((await this.redis.ping()) !== 'PONG') throw new Error('unexpected ping reply');
    });
  }
}
