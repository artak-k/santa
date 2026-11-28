import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { GenerationModule } from './generation/generation.module';
import { HealthModule } from './health/health.module';
import { OrdersModule } from './orders/orders.module';
import { AdminModule } from './admin/admin.module';
import { ClockModule } from './common/clock.module';
import { PaymentsModule } from './payments/payments.module';
import { PrivacyModule } from './privacy/privacy.module';
import { I18nModule } from './locales/i18n.module';
import { TelegramModule } from './telegram/telegram.module';
import { loggerOptions } from './common/logger';

@Module({
  imports: [
    LoggerModule.forRoot({ pinoHttp: loggerOptions() }),
    AppConfigModule,
    ClockModule,
    DatabaseModule,
    I18nModule,
    OrdersModule,
    PaymentsModule,
    AdminModule,
    PrivacyModule,
    GenerationModule,
    TelegramModule,
    HealthModule,
  ],
})
export class AppModule {}
