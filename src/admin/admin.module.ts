import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module';
import { AdminAuthService } from './admin-auth.service';
import { AdminCommandsService } from './admin-commands.service';
import { AuditService } from './audit.service';
import { EntitlementsService } from './entitlements.service';
import { PrismaAdminRepo, PrismaAuditRepo } from './prisma-admin.repo';
import { ADMIN_PORT, ADMIN_REPO, AUDIT_REPO, ENTITLEMENT_PORT } from './types';

@Module({
  imports: [PaymentsModule],
  providers: [
    AdminAuthService,
    AuditService,
    AdminCommandsService,
    EntitlementsService,
    { provide: ADMIN_REPO, useClass: PrismaAdminRepo },
    { provide: AUDIT_REPO, useClass: PrismaAuditRepo },
    { provide: ADMIN_PORT, useExisting: AdminCommandsService },
    { provide: ENTITLEMENT_PORT, useExisting: EntitlementsService },
  ],
  exports: [ADMIN_PORT, ENTITLEMENT_PORT, AdminAuthService],
})
export class AdminModule {}
