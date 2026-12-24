import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { OutboxHandlers } from '../outbox/handlers.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { FinanceModule, FinanceService } from './finance.service.js';

/** Calculates an order's profit again after anything that can change it. */
@Injectable()
export class FinanceHandler implements OnModuleInit {
  constructor(
    private readonly finance: FinanceService,
    private readonly handlers: OutboxHandlers,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('finance.stale', (orderId) => this.finance.recompute([orderId]));
  }
}

/** For the worker only. */
@Module({
  imports: [FinanceModule, OutboxModule],
  providers: [FinanceHandler],
})
export class FinanceJobsModule {}
