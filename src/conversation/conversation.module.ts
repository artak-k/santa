import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { GenerationModule } from '../generation/generation.module';
import { OrdersModule } from '../orders/orders.module';
import { PaymentsModule } from '../payments/payments.module';
import { PrivacyModule } from '../privacy/privacy.module';
import { ConversationService } from './conversation.service';
import { PrismaConversationRepo, PrismaOrderGateway, PrismaUpdateDeduper } from './prisma-adapters';
import { CONVERSATION_REPO, ORDER_GATEWAY, UPDATE_DEDUPER } from './types';

@Module({
  imports: [OrdersModule, GenerationModule, PaymentsModule, AdminModule, PrivacyModule],
  providers: [
    ConversationService,
    { provide: ORDER_GATEWAY, useClass: PrismaOrderGateway },
    { provide: CONVERSATION_REPO, useClass: PrismaConversationRepo },
    { provide: UPDATE_DEDUPER, useClass: PrismaUpdateDeduper },
  ],
  exports: [ConversationService, UPDATE_DEDUPER],
})
export class ConversationModule {}
