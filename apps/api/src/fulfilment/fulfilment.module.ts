import { Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { ProviderModule } from '../provider/provider.module.js';
import { EsimStatusService } from './esim-status.service.js';
import { IssueService } from './issue.service.js';
import { LatePurchaseService } from './late-purchase.service.js';
import { PurchaseHandler } from './purchase.handler.js';
import { PurchaseService } from './purchase.service.js';
import { ReconcileService } from './reconcile.service.js';

@Module({
  imports: [ClockModule, OutboxModule, ProviderModule],
  providers: [
    LatePurchaseService,
    PurchaseService,
    PurchaseHandler,
    IssueService,
    EsimStatusService,
    ReconcileService,
  ],
  exports: [PurchaseService, IssueService, EsimStatusService, ReconcileService],
})
export class FulfilmentModule {}
