import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { ClockModule } from '../clock.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { ProviderModule } from '../provider/provider.module.js';
import { RefundsModule } from '../refunds/refund.service.js';
import { LatePurchaseService } from './late-purchase.service.js';
import { OrderPageLinks } from './page-links.js';
import { PurchaseService } from './purchase.service.js';

/** The part of fulfilment that staff use too. It runs no jobs and sends no messages. */
@Module({
  imports: [ClockModule, OutboxModule, ProviderModule, AuditModule, RefundsModule],
  providers: [LatePurchaseService, PurchaseService, OrderPageLinks],
  exports: [LatePurchaseService, PurchaseService, OrderPageLinks],
})
export class PurchasesModule {}
