import { validateEnv, AppConfig } from '../../src/config/env.schema';
import { ConversationService } from '../../src/conversation/conversation.service';
import { Reply } from '../../src/conversation/types';
import { MockScriptProvider } from '../../src/generation/providers/mock-script.provider';
import { MockTtsProvider } from '../../src/generation/providers/mock-tts.provider';
import { ScriptProvider } from '../../src/generation/providers/script.provider';
import { TtsProvider } from '../../src/generation/providers/tts.provider';
import { I18nService } from '../../src/locales/i18n.service';
import { AdminAuthService } from '../../src/admin/admin-auth.service';
import { AdminCommandsService } from '../../src/admin/admin-commands.service';
import { AuditService } from '../../src/admin/audit.service';
import { EntitlementsService } from '../../src/admin/entitlements.service';
import { PaymentsService } from '../../src/payments/payments.service';
import { MemoryAdminRepo, MemoryAuditRepo } from './memory-admin';
import { MemoryStorageProvider } from '../../src/generation/providers/memory-storage.provider';
import { RetentionService } from '../../src/privacy/retention.service';
import { MemoryRetentionRepo } from './memory-retention';
import { MemoryDeduper } from './memory';
import { FakeBridge, FakeQueue, MemoryPaymentsRepo } from './memory-payments';
import { MemoryConversationRepo, MemoryCounterStore, MemoryOrderGateway } from './memory';

export function makeHarness(over: { env?: Record<string, string>; script?: ScriptProvider; tts?: TtsProvider } = {}) {
  const cfg: AppConfig = validateEnv({ NODE_ENV: 'test', ADMIN_TELEGRAM_IDS: '9001,9002', RATE_LIMIT_MAX: '10000', ...over.env });
  const gateway = new MemoryOrderGateway();
  const repo = new MemoryConversationRepo();
  const counters = new MemoryCounterStore();
  const i18n = new I18nService();
  const payRepo = new MemoryPaymentsRepo(gateway);
  const bridge = new FakeBridge();
  const queue = new FakeQueue();
  const now = { value: new Date('2026-12-01T10:00:00Z') };
  const sleeps: number[] = [];
  const clock = { now: () => new Date(now.value) };
  const payments = new PaymentsService(payRepo, bridge, queue, i18n, cfg, clock, async (ms) => void sleeps.push(ms));
  const auth = new AdminAuthService(cfg);
  const auditRepo = new MemoryAuditRepo();
  const audit = new AuditService(auditRepo);
  const adminRepo = new MemoryAdminRepo(gateway, payRepo);
  const entitlements = new EntitlementsService(payRepo, queue, counters, auth, cfg, clock);
  const adminCommands = new AdminCommandsService(auth, audit, adminRepo, payRepo, payments, queue, bridge, counters, i18n, cfg, clock);
  const storage = new MemoryStorageProvider();
  const deduper = new MemoryDeduper();
  const retentionRepo = new MemoryRetentionRepo(gateway, payRepo, repo, deduper);
  const retention = new RetentionService(retentionRepo, payRepo, storage, cfg, clock);
  const service = new ConversationService(gateway, repo, counters, over.script ?? new MockScriptProvider(), over.tts ?? new MockTtsProvider(), i18n, cfg, payments, adminCommands, entitlements, retention, clock);

  class Chat {
    out: Reply[] = [];
    constructor(public readonly tg = '1001') {}
    private send = async (r: Reply) => { this.out.push(r); };
    get last() { return this.out[this.out.length - 1]; }
    get texts() { return this.out.map((r) => r.text); }
    clear() { this.out = []; }
    command(c: string, args = '') { return service.handle({ tgUserId: this.tg }, { kind: 'command', command: c, args }, this.send); }
    say(text: string) { return service.handle({ tgUserId: this.tg }, { kind: 'text', text }, this.send); }
    other() { return service.handle({ tgUserId: this.tg }, { kind: 'other' }, this.send); }
    raw(data: string) { return service.handle({ tgUserId: this.tg }, { kind: 'callback', data }, this.send); }
    /** Press a button on the most recent reply that has one, by its (translated) label. */
    press(label: string) {
      const btn = [...this.out].reverse().flatMap((r) => (r.buttons ?? []).flat()).find((b) => b.text === label);
      if (!btn) throw new Error(`No button "${label}" in recent replies`);
      return service.handle({ tgUserId: this.tg }, { kind: 'callback', data: btn.data }, this.send);
    }
  }
  return { cfg, gateway, repo, counters, i18n, service, payments, payRepo, bridge, queue, now, sleeps, auth, auditRepo, adminRepo, adminCommands, entitlements, storage, deduper, retentionRepo, retention, chat: (tg?: string) => new Chat(tg), t: (k: string, p?: Record<string, string | number>) => i18n.t(k, p ?? {}) };
}
