import { Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { ProviderModule } from '../provider/provider.module.js';
import { PurchaseHandler } from './purchase.handler.js';
import { PurchaseService } from './purchase.service.js';

@Module({
  imports: [ClockModule, OutboxModule, ProviderModule],
  providers: [PurchaseService, PurchaseHandler],
  exports: [PurchaseService],
})
export class FulfilmentModule {}
