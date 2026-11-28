import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { AppConfig, validateEnv } from '../../src/config/env.schema';
import { PrismaService } from '../../src/database/prisma.service';

/**
 * Real-database tests. Set TEST_DATABASE_URL to a SUPERUSER connection (for example
 *   postgresql://dzmer:dzmer@localhost:5432/postgres   with   docker compose up -d postgres ).
 * Every test FILE gets its own throw-away database, so files can run in parallel. Without the variable
 * these suites are skipped (not failed).
 */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const REDIS_URL = process.env.TEST_REDIS_URL;
export const dbDescribe = ADMIN_URL ? describe : describe.skip;
export const redisDescribe = REDIS_URL ? describe : describe.skip;

jest.setTimeout(60_000);

let counter = 0;
export interface TestDb {
  url: string;
  prisma: PrismaService;
  config: AppConfig;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  reset(): Promise<void>;
  drop(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const name = `dzmer_t_${process.pid}_${Date.now()}_${counter++}`;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();

  const url = new URL(ADMIN_URL as string);
  url.pathname = `/${name}`;
  const direct = new Client({ connectionString: url.toString() });
  await direct.connect();
  const dir = join(process.cwd(), 'prisma', 'migrations');
  for (const m of readdirSync(dir).filter((d) => /^\d/.test(d)).sort()) await direct.query(readFileSync(join(dir, m, 'migration.sql'), 'utf8'));

  const config = validateEnv({ NODE_ENV: 'test', DATABASE_URL: url.toString() });
  const prisma = new PrismaService(config);
  await prisma.$connect();
  return {
    url: url.toString(),
    prisma,
    config,
    query: async (sql, params) => (await direct.query(sql, params as unknown[])).rows,
    reset: async () => {
      await direct.query(`TRUNCATE "AdminAction","ConversationState","CreditGrant","GenerationJob","OrderEvent","Order","Payment","ProcessedUpdate","User" RESTART IDENTITY CASCADE`);
    },
    drop: async () => {
      await prisma.$disconnect();
      await direct.end();
      const a = new Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await a.end();
    },
  };
}
