import { buildInitSql } from '../../scripts/gen-migration-sql';
import { parseSchema } from '../../scripts/schema-parser';
import { readFileSync } from 'fs';
import { createTestDb, dbDescribe, TestDb } from './db';

const PG_TYPE: Record<string, string> = { String: 'text', Int: 'integer', BigInt: 'bigint', DateTime: 'timestamp without time zone', Boolean: 'boolean', Json: 'jsonb' };
const dm = parseSchema();

dbDescribe('migration matches prisma/schema.prisma (real PostgreSQL)', () => {
  let db: TestDb;
  beforeAll(async () => (db = await createTestDb()));
  afterAll(async () => db?.drop());
  beforeEach(() => db.reset());

  it('every model has a table with exactly the schema columns, types and nullability', async () => {
    for (const m of dm.models) {
      const cols = await db.query<{ column_name: string; data_type: string; is_nullable: string; udt_name: string }>(
        `SELECT column_name, data_type, is_nullable, udt_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1`, [m.name]);
      const byName = new Map(cols.map((c) => [c.column_name, c]));
      const fields = m.fields.filter((f) => f.kind !== 'object');
      expect([...byName.keys()].sort()).toEqual(fields.map((f) => f.name).sort());
      for (const f of fields) {
        const c = byName.get(f.name)!;
        expect({ table: m.name, col: f.name, nullable: c.is_nullable === 'YES' }).toEqual({ table: m.name, col: f.name, nullable: f.optional });
        if (f.kind === 'enum') expect(c.udt_name).toBe(f.type);
        else expect({ col: f.name, type: c.data_type }).toEqual({ col: f.name, type: PG_TYPE[f.type] });
      }
    }
  });

  // Only meaningful while the initial migration is the only one (later changes come from `prisma migrate dev`).
  const onlyInit = require('fs').readdirSync(require('path').join(process.cwd(), 'prisma/migrations')).filter((d: string) => /^\d/.test(d)).length === 1;
  (onlyInit ? it : it.skip)('the committed migration is exactly what the generator produces from the current schema (no drift)', () => {
    const file = readFileSync(require('path').join(process.cwd(), 'prisma/migrations/20261201000000_init/migration.sql'), 'utf8');
    expect(file).toBe(buildInitSql());
  });

  it('enums contain exactly the schema values', async () => {
    for (const e of dm.enums) {
      const rows = await db.query<{ enumlabel: string }>(`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname=$1 ORDER BY e.enumsortorder`, [e.name]);
      expect(rows.map((r) => r.enumlabel)).toEqual(e.values);
    }
  });

  it('primary keys, unique indexes and foreign keys exist', async () => {
    const idx = (await db.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE schemaname='public'`)).map((r) => r.indexname);
    for (const m of dm.models) {
      expect(idx).toContain(`${m.name}_pkey`);
      for (const f of m.fields.filter((x) => x.isUnique && !x.isId)) expect(idx).toContain(`${m.name}_${f.name}_key`);
    }
    for (const required of ['Payment_telegramPaymentChargeId_key', 'GenerationJob_orderId_key', 'User_telegramUserId_key', 'Order_userId_status_idx', 'Payment_status_updatedAt_idx']) expect(idx).toContain(required);
    const fks = (await db.query<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE contype='f'`)).map((r) => r.conname);
    for (const f of ['Order_userId_fkey', 'Payment_orderId_fkey', 'GenerationJob_orderId_fkey', 'OrderEvent_orderId_fkey', 'CreditGrant_userId_fkey']) expect(fks).toContain(f);
  });

  it('defaults behave as the schema says', async () => {
    const u = await db.prisma.user.create({ data: { telegramUserId: BigInt(1) } });
    const o = await db.prisma.order.create({ data: { userId: u.id, priceStars: 330 } });
    expect(o).toMatchObject({ status: 'DRAFT', source: 'PAID', regenerations: 0, scrubRequested: false, childName: null });
    expect(o.createdAt).toBeInstanceOf(Date);
    const job = await db.prisma.generationJob.create({ data: { orderId: o.id } });
    expect(job).toMatchObject({ status: 'QUEUED', attempts: 0, runNumber: 1, deliveredAt: null });
  });

  it('the unique charge id and the job-per-order constraints really reject duplicates', async () => {
    const u = await db.prisma.user.create({ data: { telegramUserId: BigInt(2) } });
    const o = await db.prisma.order.create({ data: { userId: u.id, priceStars: 330 } });
    const pay = { orderId: o.id, telegramPaymentChargeId: 'ch1', payerTelegramUserId: BigInt(2), amountStars: 330 };
    await db.prisma.payment.create({ data: pay });
    await expect(db.prisma.payment.create({ data: pay })).rejects.toMatchObject({ code: 'P2002' });
    await db.prisma.generationJob.create({ data: { orderId: o.id } });
    await expect(db.prisma.generationJob.create({ data: { orderId: o.id } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(db.prisma.user.create({ data: { telegramUserId: BigInt(2) } })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('foreign keys block orphans', async () => {
    await expect(db.prisma.order.create({ data: { userId: 'nope', priceStars: 1 } })).rejects.toThrow();
  });

  it('SELECT ... FOR UPDATE works through the client (the payment lock)', async () => {
    const u = await db.prisma.user.create({ data: { telegramUserId: BigInt(3) } });
    const o = await db.prisma.order.create({ data: { userId: u.id, priceStars: 1 } });
    const rows = await db.prisma.$transaction((tx) => tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Order" WHERE id = ${o.id} FOR UPDATE`);
    expect(rows).toEqual([{ id: o.id }]);
  });
});
