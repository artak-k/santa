import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { BullGenerationQueue } from './generation-queue';
import { MaintenanceService } from './maintenance.service';
import { PaymentsService } from './payments.service';
import { PrismaPaymentsRepo } from './prisma-payments.repo';
import { TelegramBridgeHolder } from './telegram-bridge.holder';
import { GENERATION_QUEUE, PAYMENT_PORT, PAYMENTS_REPO, TELEGRAM_BRIDGE } from './types';

@Module({
  imports: [OrdersModule],
  providers: [
    PaymentsService,
    MaintenanceService,
    TelegramBridgeHolder,
    { provide: TELEGRAM_BRIDGE, useExisting: TelegramBridgeHolder },
    { provide: PAYMENTS_REPO, useClass: PrismaPaymentsRepo },
    { provide: GENERATION_QUEUE, useClass: BullGenerationQueue },
    { provide: PAYMENT_PORT, useExisting: PaymentsService },
  ],
  exports: [PaymentsService, PAYMENT_PORT, TelegramBridgeHolder, TELEGRAM_BRIDGE, GENERATION_QUEUE, PAYMENTS_REPO],
})
export class PaymentsModule {}
