import { Module } from '@nestjs/common';
import { AuditController } from './audit.controller.js';
import { AuditService } from './audit.service.js';

@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}

/** For the API only. */
@Module({ controllers: [AuditController] })
export class AuditListModule {}
