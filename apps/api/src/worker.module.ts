import { Module } from '@nestjs/common';
import { CatalogueSyncModule } from './catalogue/admin-catalogue.controller.js';
import { ChannelJobsModule } from './channels/channel-jobs.module.js';
import { DbModule } from './db/db.module.js';
import { FinanceJobsModule } from './finance/finance.handler.js';
import { FulfilmentModule } from './fulfilment/fulfilment.module.js';
import { PublishModule } from './listings/publish.handler.js';
import { LoggingModule } from './logging/logging.module.js';
import { Cleanup } from './outbox/cleanup.js';
import { JobConsumer } from './outbox/consumer.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { OutboxWorker } from './outbox/outbox-worker.js';
import { JobQueues } from './outbox/queues.js';
import { OutboxRelay } from './outbox/relay.js';
import { PricePushModule } from './pricing/price-push.handler.js';
import { RefundJobsModule } from './refunds/refund.handler.js';
import { ValkeyModule } from './valkey/valkey.module.js';
import { InboundModule } from './webhooks/inbound.handler.js';

@Module({
  imports: [
    LoggingModule,
    DbModule.forRoot({ statementTimeoutMs: 30_000 }),
    ValkeyModule,
    OutboxModule,
    CatalogueSyncModule,
    FulfilmentModule,
    InboundModule,
    ChannelJobsModule,
    RefundJobsModule,
    FinanceJobsModule,
    PricePushModule,
    PublishModule,
  ],
  // Here rather than in OutboxModule, so the API can't end up with queue connections. On
  // shutdown Nest stops the root module first, so jobs finish before anything they use closes.
  providers: [JobQueues, OutboxRelay, JobConsumer, Cleanup, OutboxWorker],
})
export class WorkerModule {}
