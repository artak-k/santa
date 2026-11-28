import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';

/**
 * Admin status = the caller's numeric Telegram user id is in ADMIN_TELEGRAM_IDS. Nothing else.
 * The only input is the id Telegram put in the update's `from` field. Usernames, names, bios,
 * message text and callback data are never consulted.
 */
@Injectable()
export class AdminAuthService implements OnApplicationBootstrap {
  private readonly ids: ReadonlySet<string>;
  private readonly freeForAdmins: boolean;

  constructor(@Inject(APP_CONFIG) cfg: AppConfig) {
    // Normalize so "007" and "7" are the same id.
    this.ids = new Set(cfg.ADMIN_TELEGRAM_IDS.map((id) => BigInt(id).toString()));
    this.freeForAdmins = cfg.ADMIN_FREE_GENERATION;
    this.nodeEnv = cfg.NODE_ENV;
  }

  private readonly nodeEnv: string;

  /** Makes a wrong configuration obvious at startup instead of "why do I still get an invoice?". */
  onApplicationBootstrap() {
    if (this.nodeEnv === 'test') return;
    const log = new Logger('Admins');
    if (this.ids.size === 0) log.warn('ADMIN_TELEGRAM_IDS is empty: nobody can generate for free. Send /myid to the bot, put that number in .env and restart.');
    else log.log(`${this.ids.size} admin(s) configured. Free generation for admins: ${this.freeForAdmins ? 'ON' : 'OFF (ADMIN_FREE_GENERATION=false)'}`);
  }

  isAdmin(tgUserId: string): boolean {
    if (!/^\d{1,15}$/.test(tgUserId)) return false;
    return this.ids.has(BigInt(tgUserId).toString());
  }
}
