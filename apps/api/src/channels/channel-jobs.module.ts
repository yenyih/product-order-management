import { Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import { OrdersModule } from '../orders/orders.module.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { RefundsModule } from '../refunds/refund.service.js';
import { ChannelsModule } from './channels.module.js';
import { FetchHandler } from './fetch.handler.js';
import { FulfilledHandler } from './fulfilled.handler.js';
import { MarketplacePoller } from './poller.js';

/** For the worker only. */
@Module({
  imports: [ClockModule, OutboxModule, OrdersModule, ChannelsModule, RefundsModule],
  providers: [FetchHandler, FulfilledHandler, MarketplacePoller],
  exports: [MarketplacePoller],
})
export class ChannelJobsModule {}
