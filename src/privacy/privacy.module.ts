import { Module } from '@nestjs/common';
import { GenerationModule } from '../generation/generation.module';
import { PaymentsModule } from '../payments/payments.module';
import { PrismaRetentionRepo } from './prisma-retention.repo';
import { RetentionService } from './retention.service';
import { DATA_ERASER, RETENTION_REPO } from './types';

@Module({
  imports: [GenerationModule, PaymentsModule],
  providers: [RetentionService, { provide: RETENTION_REPO, useClass: PrismaRetentionRepo }, { provide: DATA_ERASER, useExisting: RetentionService }],
  exports: [DATA_ERASER, RetentionService],
})
export class PrivacyModule {}
