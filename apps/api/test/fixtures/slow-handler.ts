// Preloaded into the real worker process: adds a handler that is still busy when SIGTERM arrives.
import 'reflect-metadata';
import { once } from 'node:events';
import { setTimeout as work } from 'node:timers/promises';
import { Module, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../src/db/prisma.service.js';
import { OutboxHandlers } from '../../src/outbox/handlers.js';
import { OutboxModule } from '../../src/outbox/outbox.module.js';
import { InboundModule } from '../../src/webhooks/inbound.handler.js';
import { WorkerModule } from '../../src/worker.module.js';

@Module({ imports: [OutboxModule] })
class SlowHandlerModule implements OnModuleInit {
  constructor(
    private readonly handlers: OutboxHandlers,
    private readonly db: PrismaService,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('inbound.received', async (id) => {
      const stopping = once(process, 'SIGTERM');
      process.send!('started');
      await stopping;
      // Long enough for a shutdown that doesn't wait to close the database first.
      await work(500);
      await this.db.inboundEvent.update({ where: { id }, data: { processedAt: new Date() } });
    });
  }
}

const imports = Reflect.getMetadata('imports', WorkerModule) as unknown[];
// Without the module whose handler this one replaces.
const others = imports.filter((each) => each !== InboundModule);
Reflect.defineMetadata('imports', [...others, SlowHandlerModule], WorkerModule);
