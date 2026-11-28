import { Inject, Injectable, Logger } from '@nestjs/common';
import { AUDIT_REPO, AuditEntry, AuditOutcome, AuditRepo } from './types';

// Kept: plain numbers (Telegram ids, counts) and id-shaped hex strings (order ids / prefixes, at least 8 chars AND
// containing a digit, so ordinary words made of a-f such as "bad" or "decade" are not mistaken for ids).
const isSafeToken = (a: string) => /^\d{1,15}$/.test(a) || (/^[0-9a-fA-F-]{8,36}$/.test(a) && /\d/.test(a));

/** Only ids and small numbers may be stored from command arguments. Anything else becomes "<redacted>". */
export function sanitizeArgs(args: string): string[] {
  return args
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .map((a) => (isSafeToken(a) ? a : '<redacted>'));
}

@Injectable()
export class AuditService {
  private readonly log = new Logger('AdminAudit');

  constructor(@Inject(AUDIT_REPO) private readonly repo: AuditRepo) {}

  /** Never throws: a broken audit table must not take down support tooling, but it is logged loudly. */
  async begin(entry: AuditEntry): Promise<string | null> {
    try {
      return await this.repo.begin(entry);
    } catch {
      this.log.error(`audit write FAILED (action=${entry.action} actor=${entry.actorTgId})`);
      return null;
    }
  }

  async finish(id: string | null, outcome: AuditOutcome, meta?: Record<string, string | number | boolean | null>) {
    if (!id) return;
    try {
      await this.repo.finish(id, outcome, meta);
    } catch {
      this.log.error(`audit finish FAILED (id=${id} outcome=${outcome})`);
    }
  }
}
