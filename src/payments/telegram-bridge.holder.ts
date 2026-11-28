import { Injectable, Logger } from '@nestjs/common';
import { BridgeButton, DeliveryError, RefundError, TelegramBridge } from './types';

/** Late-bound bridge. TelegramService calls bind() once the bot exists. */
@Injectable()
export class TelegramBridgeHolder implements TelegramBridge {
  private readonly log = new Logger('TelegramBridge');
  private impl: TelegramBridge | null = null;

  bind(impl: TelegramBridge) {
    this.impl = impl;
  }

  async refundStarPayment(payerTgId: string, chargeId: string) {
    if (!this.impl) throw new RefundError('UNAVAILABLE', 'Telegram bot is not running');
    return this.impl.refundStarPayment(payerTgId, chargeId);
  }

  async sendText(tgUserId: string, text: string, buttons?: BridgeButton[][]) {
    if (!this.impl) return;
    await this.impl.sendText(tgUserId, text, buttons).catch(() => undefined); // notifications are best-effort
  }

  async sendVideo(tgUserId: string, video: Buffer, opts: { caption: string; filename: string; durationSeconds?: number }) {
    if (!this.impl) throw new DeliveryError('UNAVAILABLE', 'Telegram bot is not running');
    return this.impl.sendVideo(tgUserId, video, opts);
  }

  async alertAdmins(text: string) {
    if (!this.impl) {
      this.log.error(`ADMIN ALERT (bot not running): ${text}`);
      return;
    }
    await this.impl.alertAdmins(text).catch(() => undefined);
  }
}
