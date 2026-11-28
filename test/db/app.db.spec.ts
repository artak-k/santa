import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { createTestDb, ADMIN_URL, REDIS_URL, TestDb } from './db';

const both = ADMIN_URL && REDIS_URL ? describe : describe.skip;

both('the whole application against real PostgreSQL and Redis', () => {
  let db: TestDb;
  let app: INestApplication;
  const saved = { ...process.env };

  beforeAll(async () => {
    db = await createTestDb();
    Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: db.url, REDIS_URL, USE_MOCK_PROVIDERS: 'true', TELEGRAM_BOT_TOKEN: '', ADMIN_TELEGRAM_IDS: '9001' });
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    app.enableShutdownHooks();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
    await db?.drop();
    process.env = saved;
  });

  it('boots with every real provider wired and /health reports the real database and Redis as up', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.info).toMatchObject({ database: { status: 'up' }, redis: { status: 'up' } });
  });

  it('the webhook route is closed while the bot is disabled and HTTP limits apply', async () => {
    expect((await request(app.getHttpServer()).post('/telegram/webhook').send({ update_id: 1 })).status).toBe(404);
    expect((await request(app.getHttpServer()).post('/telegram/webhook').send({ pad: 'x'.repeat(300_000) })).status).toBe(413);
  });

  it('shuts down cleanly (workers, queues, pools closed)', async () => {
    await expect(app.close()).resolves.toBeUndefined();
  });
});
