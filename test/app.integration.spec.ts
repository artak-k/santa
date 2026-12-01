import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/database/prisma.service';
import { RedisService } from '../src/database/redis.service';
import { TelegramService } from '../src/telegram/telegram.service';
import { ConversationService } from '../src/conversation/conversation.service';
import { OrdersService } from '../src/orders/orders.service';

/**
 * Boots the WHOLE dependency-injection graph (only DB/Redis are stubbed).
 * Regression test for "Cannot read properties of undefined (reading 'check')":
 * a service whose constructor dependencies were not injected.
 */
describe('application wiring', () => {
  let app: INestApplication;
  let redisUp = true;
  let dbUp = true;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({ $connect: async () => undefined, $disconnect: async () => undefined, $queryRaw: async () => { if (!dbUp) throw new Error('db down'); return [{ '?column?': 1 }]; } })
      .overrideProvider(RedisService)
      .useValue({ ping: async () => { if (!redisUp) throw new Error('redis down'); return 'PONG'; } })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });
  afterAll(async () => app?.close());

  it('resolves every provider with its dependencies', () => {
    for (const token of [TelegramService, ConversationService, OrdersService]) {
      const instance = app.get(token) as any;
      expect(instance).toBeDefined();
      for (const [key, value] of Object.entries(instance)) {
        expect({ [key]: value === undefined }).toEqual({ [key]: false });
      }
    }
  });

  it('GET /health is 200 when DB and Redis are up', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.info).toMatchObject({ database: { status: 'up' }, redis: { status: 'up' } });
  });

  it('GET /health is 503 when a dependency is down', async () => {
    redisUp = false;
    const res = await request(app.getHttpServer()).get('/health');
    redisUp = true;
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ redis: { status: 'down' } });
    dbUp = false;
    const res2 = await request(app.getHttpServer()).get('/health');
    dbUp = true;
    expect(res2.status).toBe(503);
    expect(res2.body.error).toMatchObject({ database: { status: 'down' } });
    expect(JSON.stringify(res2.body)).not.toContain('db down');
  });

  it('HTTP hardening: oversized bodies are refused, no x-powered-by, safe headers', async () => {
    const big = await request(app.getHttpServer()).post('/telegram/webhook').send({ update_id: 1, pad: 'x'.repeat(300_000) });
    expect(big.status).toBe(413);
    const gz = await request(app.getHttpServer()).post('/telegram/webhook').set('Content-Encoding', 'gzip').set('Content-Type', 'application/json').send('{}');
    expect(gz.status).toBe(415);
    const ok = await request(app.getHttpServer()).get('/health');
    expect(ok.headers['x-powered-by']).toBeUndefined();
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['cache-control']).toContain('no-store');
  });

  it('the Telegram bot stays disabled without a token and the webhook route 404s', async () => {
    expect(app.get(TelegramService).enabled).toBe(false);
    const res = await request(app.getHttpServer()).post('/telegram/webhook').send({ update_id: 1 });
    expect(res.status).toBe(404);
  });
});
