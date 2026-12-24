import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module.js';
import { ClockModule } from '../clock.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { ProviderModule } from '../provider/provider.module.js';
import { DeliveryHandler } from './delivery.handler.js';
import { DeliveryService } from './delivery.service.js';
import { EsimStatusService } from './esim-status.service.js';
import { IssueService } from './issue.service.js';
import { LatePurchaseService } from './late-purchase.service.js';
import { HttpMailer, Mailer } from './mailer.js';
import { PurchaseHandler } from './purchase.handler.js';
import { PurchaseService } from './purchase.service.js';
import { ReconcileService } from './reconcile.service.js';

@Module({
  imports: [ClockModule, OutboxModule, ProviderModule, ChannelsModule],
  providers: [
    LatePurchaseService,
    PurchaseService,
    PurchaseHandler,
    IssueService,
    EsimStatusService,
    ReconcileService,
    DeliveryService,
    DeliveryHandler,
    { provide: Mailer, useClass: HttpMailer },
  ],
  exports: [PurchaseService, IssueService, EsimStatusService, ReconcileService, DeliveryService],
})
export class FulfilmentModule {}
