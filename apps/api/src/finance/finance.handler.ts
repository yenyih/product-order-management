import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { Clock, ClockModule } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers, RetryLater } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { Sweeper } from '../outbox/sweeper.js';
import { FinanceModule, FinanceService } from './finance.service.js';
import { SettlementModule, SettlementService } from './settlement.service.js';

/** The sweep leaves an order alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * 60_000;

/**
 * Calculates an order's profit again after anything that can change it, and first asks the
 * marketplace what it pays, if that is due.
 */
@Injectable()
export class FinanceHandler implements OnModuleInit {
  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly finance: FinanceService,
    private readonly settlements: SettlementService,
    private readonly handlers: OutboxHandlers,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('finance.stale', (id, eventId) => this.handle(id, eventId));
    this.sweeper.register('settlements', {
      type: 'finance.stale',
      due: async () => dueSettlements(await this.clock.now(this.db)),
    });
  }

  private async handle(orderId: string, eventId: string): Promise<void> {
    const failure = await this.settlements.readIfDue(orderId);
    await this.finance.recompute([orderId]);
    if (!failure) return;
    if (
      failure instanceof RetryLater &&
      (await hasNewerEvent(this.db, 'finance.stale', orderId, eventId))
    ) {
      return;
    }
    throw failure;
  }
}

/** Orders whose settlement is due, without an event since then. */
const dueSettlements = (now: Date) => Prisma.sql`
  SELECT s."orderId"::text AS "entityId" FROM "OrderSettlement" s
  WHERE s."nextReadAt" <= ${now}::timestamptz AND NOT EXISTS (
    SELECT 1 FROM "OutboxEvent" recent
    WHERE recent."entityId" = s."orderId"::text AND recent.type = 'finance.stale'
      AND recent."createdAt" > ${new Date(now.getTime() - SWEEP_AFTER_MS)}::timestamptz)`;

/** For the worker only. */
@Module({
  imports: [ClockModule, OutboxModule, FinanceModule, SettlementModule],
  providers: [FinanceHandler],
})
export class FinanceJobsModule {}
