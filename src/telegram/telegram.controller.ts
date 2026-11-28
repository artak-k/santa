import { Body, Controller, ForbiddenException, Headers, HttpCode, Inject, Logger, NotFoundException, Post } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { TelegramService } from './telegram.service';

/** Minimal shape check; grammY handles the rest. Unknown fields pass through untouched. */
const updateShape = z.object({ update_id: z.number().int().nonnegative() }).passthrough();

export function secretsMatch(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Controller('telegram')
export class TelegramController {
  private readonly log = new Logger(TelegramController.name);

  constructor(
    @Inject(TelegramService) private readonly telegram: TelegramService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  @Post('webhook')
  @HttpCode(200)
  webhook(@Headers('x-telegram-bot-api-secret-token') secret: string | undefined, @Body() body: unknown) {
    if (!this.telegram.enabled || this.cfg.TELEGRAM_MODE !== 'webhook') throw new NotFoundException();
    if (!secretsMatch(secret, this.cfg.TELEGRAM_WEBHOOK_SECRET)) throw new ForbiddenException();
    const parsed = updateShape.safeParse(body);
    if (!parsed.success) return { ok: true }; // ignore junk quietly; 200 prevents Telegram retry storms
    // Respond immediately; slow work (AI draft, TTS) happens after the HTTP response.
    void this.telegram.handleUpdate(parsed.data as never).catch((e: Error) => this.log.error(`update failed: ${e.name}`));
    return { ok: true };
  }
}
