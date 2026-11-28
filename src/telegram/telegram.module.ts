import { Module } from '@nestjs/common';
import { ConversationModule } from '../conversation/conversation.module';
import { PaymentsModule } from '../payments/payments.module';
import { TelegramController } from './telegram.controller';
import { TelegramService } from './telegram.service';

@Module({ imports: [ConversationModule, PaymentsModule], providers: [TelegramService], controllers: [TelegramController], exports: [TelegramService] })
export class TelegramModule {}
