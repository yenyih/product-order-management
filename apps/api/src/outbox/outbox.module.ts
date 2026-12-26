import { Module } from '@nestjs/common';
import { OutboxHandlers } from './handlers.js';
import { OutboxService } from './outbox.service.js';
import { Sweeper } from './sweeper.js';

/**
 * What feature modules need: adding events, and registering handlers and sweeps. It needs only
 * the database. The parts that run jobs are in WorkerModule.
 */
@Module({
  providers: [OutboxService, OutboxHandlers, Sweeper],
  exports: [OutboxService, OutboxHandlers, Sweeper],
})
export class OutboxModule {}
