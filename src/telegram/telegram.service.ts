import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type { Bot } from 'grammy';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/env.schema';
import { PaymentsService } from '../payments/payments.service';
import { TelegramBridgeHolder } from '../payments/telegram-bridge.holder';
import { redactSecrets } from '../common/redact';
import { ConversationService } from '../conversation/conversation.service';
import { UPDATE_DEDUPER, UpdateDeduper } from '../conversation/types';
import { I18nService } from '../locales/i18n.service';
import { InputFile } from 'grammy';
import { ALLOWED_UPDATES, createBot, mapDeliveryError, mapRefundError, processUpdate } from './bot.factory';

@Injectable()
export class TelegramService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TelegramService.name);
  private bot: Bot | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(ConversationService) private readonly conversation: ConversationService,
    @Inject(UPDATE_DEDUPER) private readonly deduper: UpdateDeduper,
    @Inject(I18nService) private readonly i18n: I18nService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(TelegramBridgeHolder) private readonly bridge: TelegramBridgeHolder,
  ) {}

  /** Error messages from HTTP libraries can contain request URLs (which contain the bot token). */
  private scrub(o: Record<string, unknown>) {
    const secrets = [this.cfg.TELEGRAM_BOT_TOKEN, this.cfg.TELEGRAM_WEBHOOK_SECRET, this.cfg.ELEVENLABS_API_KEY, this.cfg.SCRIPT_AI_API_KEY, this.cfg.S3_SECRET_KEY];
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? redactSecrets(v, secrets) : v]));
  }

  get enabled(): boolean {
    return this.bot !== null;
  }

  async onApplicationBootstrap() {
    if (!this.cfg.TELEGRAM_BOT_TOKEN) {
      this.log.warn('TELEGRAM_BOT_TOKEN is not set: Telegram bot is disabled (HTTP API and health still run).');
      return;
    }
    const locale = this.cfg.DEFAULT_LOCALE;
    this.bot = createBot(this.cfg.TELEGRAM_BOT_TOKEN, {
      conversation: this.conversation,
      payments: this.payments,
      deduper: this.deduper,
      genericError: this.i18n.t('generic_error', {}, locale),
      temporaryPayError: this.i18n.t('pay_error_temporary', {}, locale),
      logger: { warn: (o, m) => this.log.warn(this.scrub({ ...o, msg: m })), error: (o, m) => this.log.error(this.scrub({ ...o, msg: m })) },
    }, { environment: this.cfg.TELEGRAM_ENVIRONMENT });
    await this.bot.init();

    const api = this.bot.api;
    this.bridge.bind({
      refundStarPayment: async (uid, chargeId) => {
        try {
          await api.refundStarPayment(Number(uid), chargeId);
        } catch (e) {
          throw mapRefundError(e);
        }
      },
      sendText: async (uid, text, buttons) => {
        await api.sendMessage(Number(uid), text, {
          reply_markup: buttons ? { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } : undefined,
        });
      },
      sendVideo: async (uid, video, opts) => {
        try {
          await api.sendVideo(Number(uid), new InputFile(video, opts.filename), {
            caption: opts.caption,
            supports_streaming: true,
            duration: opts.durationSeconds ? Math.round(opts.durationSeconds) : undefined,
          });
        } catch (e) {
          throw mapDeliveryError(e);
        }
      },
      alertAdmins: async (text) => {
        for (const id of this.cfg.ADMIN_TELEGRAM_IDS) await api.sendMessage(Number(id), `⚠️ ${text}`).catch(() => undefined);
      },
    });

    // Only the public commands are registered in the menu. Admin commands are deliberately NOT advertised.
    const commands = ['start', 'help', 'terms', 'paysupport', 'cancel', 'deleteme', 'myid'].map((c) => ({ command: c, description: this.i18n.t(`commands.${c}`, {}, locale) }));
    await this.bot.api.setMyCommands(commands).catch((e: Error) => this.log.warn(`setMyCommands failed: ${e.message}`));

    if (this.cfg.TELEGRAM_MODE === 'webhook') {
      const url = `${(this.cfg.PUBLIC_BASE_URL as string).replace(/\/$/, '')}/telegram/webhook`;
      await this.bot.api.setWebhook(url, { secret_token: this.cfg.TELEGRAM_WEBHOOK_SECRET, allowed_updates: [...ALLOWED_UPDATES] });
      this.log.log('Telegram webhook registered');
    } else {
      await this.bot.api.deleteWebhook();
      // bot.start() resolves only when stopped, so it is intentionally not awaited.
      void this.bot.start({ allowed_updates: [...ALLOWED_UPDATES], onStart: () => this.log.log('Telegram long polling started') }).catch((e: Error) => this.log.error(`Polling stopped: ${e.message}`));
    }
  }

  /** Called by the webhook controller after the HTTP response is already sent. */
  async handleUpdate(update: Parameters<Bot['handleUpdate']>[0]) {
    if (!this.bot) return;
    await processUpdate(this.bot, update);
  }

  async onModuleDestroy() {
    if (this.bot && this.cfg.TELEGRAM_MODE === 'polling') await this.bot.stop();
  }
}
