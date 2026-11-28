import { AdminAuthService } from '../../src/admin/admin-auth.service';
import { AdminCommandsService } from '../../src/admin/admin-commands.service';
import { AuditService } from '../../src/admin/audit.service';
import { EntitlementsService } from '../../src/admin/entitlements.service';
import { PrismaAdminRepo, PrismaAuditRepo } from '../../src/admin/prisma-admin.repo';
import { validateEnv } from '../../src/config/env.schema';
import { ConversationService } from '../../src/conversation/conversation.service';
import { PrismaConversationRepo, PrismaOrderGateway, PrismaUpdateDeduper } from '../../src/conversation/prisma-adapters';
import { Reply } from '../../src/conversation/types';
import { GenerationPipelineService } from '../../src/generation/generation-pipeline.service';
import { MemoryStorageProvider } from '../../src/generation/providers/memory-storage.provider';
import { MockScriptProvider } from '../../src/generation/providers/mock-script.provider';
import { MockTtsProvider } from '../../src/generation/providers/mock-tts.provider';
import { PrismaGenerationReadRepo } from '../../src/generation/prisma-generation.repo';
import { I18nService } from '../../src/locales/i18n.service';
import { OrderStatus } from '../../src/orders/order-status';
import { OrdersService } from '../../src/orders/orders.service';
import { MaintenanceService } from '../../src/payments/maintenance.service';
import { PaymentsService } from '../../src/payments/payments.service';
import { PrismaPaymentsRepo } from '../../src/payments/prisma-payments.repo';
import { PrismaRetentionRepo } from '../../src/privacy/prisma-retention.repo';
import { RetentionService } from '../../src/privacy/retention.service';
import { MemoryCounterStore } from '../support/memory';
import { FakeBridge, FakeQueue } from '../support/memory-payments';
import { FakeRenderer, FakeTts } from '../support/memory-generation';
import { TestDb } from './db';

export const ADMIN = '9001';
export const SCRIPT = 'Բարև, սիրելի Անի։ Ես Ձմեռ պապն եմ։ Շնորհավոր Նոր տարի։';

/** The production services wired to a REAL database. Only Telegram, the queue, storage and the providers are fakes. */
export function buildStack(db: TestDb, env: Record<string, string> = {}) {
  const cfg = validateEnv({ NODE_ENV: 'test', DATABASE_URL: db.url, ADMIN_TELEGRAM_IDS: `${ADMIN},9002`, RATE_LIMIT_MAX: '100000', ...env });
  const prisma = db.prisma;
  const i18n = new I18nService();
  const clock = { now: () => new Date(now.value) };
  const now = { value: new Date() };
  const orders = new OrdersService(prisma);
  const payRepo = new PrismaPaymentsRepo(prisma, orders);
  const gateway = new PrismaOrderGateway(prisma, orders);
  const convRepo = new PrismaConversationRepo(prisma);
  const deduper = new PrismaUpdateDeduper(prisma);
  const bridge = new FakeBridge();
  const queue = new FakeQueue();
  const counters = new MemoryCounterStore();
  const storage = new MemoryStorageProvider();
  const payments = new PaymentsService(payRepo, bridge, queue, i18n, cfg, clock, async () => undefined);
  const auth = new AdminAuthService(cfg);
  const auditRepo = new PrismaAuditRepo(prisma);
  const audit = new AuditService(auditRepo);
  const adminRepo = new PrismaAdminRepo(prisma);
  const entitlements = new EntitlementsService(payRepo, queue, counters, auth, cfg, clock);
  const adminCommands = new AdminCommandsService(auth, audit, adminRepo, payRepo, payments, queue, bridge, counters, i18n, cfg, clock);
  const retentionRepo = new PrismaRetentionRepo(prisma);
  const retention = new RetentionService(retentionRepo, payRepo, storage, cfg, clock);
  const tts = new FakeTts();
  const renderer = new FakeRenderer();
  const pipeline = new GenerationPipelineService(payRepo, new PrismaGenerationReadRepo(prisma), tts, renderer, storage, bridge, i18n, cfg, clock);
  const maintenance = new MaintenanceService(payRepo, payments, queue, cfg);
  const conversation = new ConversationService(gateway, convRepo, counters, new MockScriptProvider(), new MockTtsProvider(), i18n, cfg, payments, adminCommands, entitlements, retention, clock);

  class Chat {
    out: Reply[] = [];
    constructor(readonly tg: string) {}
    private send = async (r: Reply) => { this.out.push(r); };
    get last() { return this.out[this.out.length - 1]; }
    get texts() { return this.out.map((r) => r.text); }
    command(c: string, args = '') { return conversation.handle({ tgUserId: this.tg }, { kind: 'command', command: c, args }, this.send); }
    say(text: string) { return conversation.handle({ tgUserId: this.tg }, { kind: 'text', text }, this.send); }
    raw(data: string) { return conversation.handle({ tgUserId: this.tg }, { kind: 'callback', data }, this.send); }
    press(label: string) {
      const b = [...this.out].reverse().flatMap((r) => (r.buttons ?? []).flat()).find((x) => x.text === label);
      if (!b) throw new Error(`No button "${label}"`);
      return conversation.handle({ tgUserId: this.tg }, { kind: 'callback', data: b.data }, this.send);
    }
  }

  /** Creates an order for a Telegram user and walks it through REAL transitions (written to the database). */
  async function seed(o: { tg?: string; path?: OrderStatus[]; source?: 'PAID' | 'ADMIN_COMP' | 'CREDIT'; script?: string | null; name?: string | null }) {
    const user = await gateway.ensureUser(o.tg ?? '1001');
    const ord = await gateway.createDraft(user.id, 330);
    await prisma.order.update({ where: { id: ord.id }, data: { childName: o.name === undefined ? 'Անի' : o.name, script: o.script === undefined ? SCRIPT : o.script, details: 'սիրում է նկարել', pronunciation: 'Անիի', tone: 'warm', source: o.source ?? 'PAID' } });
    for (const s of o.path ?? []) await orders.transition(ord.id, s);
    return ord.id;
  }
  const AWAITING: OrderStatus[] = ['SCRIPT_REVIEW', 'AWAITING_PAYMENT'];
  const pay = (id: string, over: Record<string, unknown> = {}) => ({ tgUserId: '1001', payload: `o:${id}`, currency: 'XTR', totalAmount: 330, chargeId: `ch-${id}`, ...over });
  const status = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id } })).status;
  const backdate = (id: string, d: Date) => prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = ${d} WHERE id = ${id}`;

  return { cfg, prisma, i18n, now, orders, payRepo, gateway, convRepo, deduper, bridge, queue, counters, storage, payments, auth, auditRepo, adminRepo, entitlements, adminCommands, retentionRepo, retention, tts, renderer, pipeline, maintenance, conversation, chat: (tg: string) => new Chat(tg), seed, AWAITING, pay, status, backdate, t: (k: string, p?: Record<string, string | number>) => i18n.t(k, p ?? {}) };
}
export type Stack = ReturnType<typeof buildStack>;
