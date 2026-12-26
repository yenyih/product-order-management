// Preloaded into the real worker process: handlers that log, so the output can be read.
import 'reflect-metadata';
import { Logger, Module, type OnModuleInit } from '@nestjs/common';
import { PublishModule } from '../../src/listings/publish.handler.js';
import { OutboxHandlers } from '../../src/outbox/handlers.js';
import { OutboxModule } from '../../src/outbox/outbox.module.js';
import { InboundModule } from '../../src/webhooks/inbound.handler.js';
import { WorkerModule } from '../../src/worker.module.js';

/** Stands for a service that a handler calls, which knows nothing about jobs. */
class SomeService {
  private readonly logger = new Logger(SomeService.name);

  use(entityId: string): void {
    this.logger.log(`service used for ${entityId}`);
  }
}

@Module({ imports: [OutboxModule] })
class LoggingHandlersModule implements OnModuleInit {
  private readonly logger = new Logger('LoggingHandler');

  constructor(private readonly handlers: OutboxHandlers) {}

  onModuleInit(): void {
    const service = new SomeService();
    let started = 0;
    let bothStarted = () => {};
    const both = new Promise<void>((resolve) => (bothStarted = resolve));
    this.handlers.registerHandler('inbound.received', async (entityId) => {
      this.logger.log(`handling ${entityId}`);
      // Holds each job until the other one runs too.
      if (++started === 2) bothStarted();
      await both;
      service.use(entityId);
    });
    this.handlers.registerHandler('listing.publish_requested', async () => {
      throw new Error('LPA:1$smdp.example.com$hide-me');
    });
    // An error nothing catches, as from a stray callback.
    process.on('SIGUSR2', () => {
      throw Object.assign(new Error('crashed on LPA:1$smdp.example.com$hide-me'), {
        password: 'hide-me',
      });
    });
    this.logger.log('ready to crash');
  }
}

const imports = Reflect.getMetadata('imports', WorkerModule) as unknown[];
// Without the modules whose handlers this one replaces.
const others = imports.filter((each) => each !== InboundModule && each !== PublishModule);
Reflect.defineMetadata('imports', [...others, LoggingHandlersModule], WorkerModule);
