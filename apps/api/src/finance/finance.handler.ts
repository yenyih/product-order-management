import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { Clock, ClockModule } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { SWEEP_ROWS, Sweeper } from '../outbox/sweeper.js';
import { FinanceModule, FinanceService } from './finance.service.js';
import { SettlementModule, SettlementService } from './settlement.service.js';

/** The sweeps leave an order alone for this long after its last event. */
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
    this.sweeper.register('finances', {
      type: 'finance.stale',
      due: async () => lostEvents(await this.clock.now(this.db)),
    });
  }

  private async handle(orderId: string, eventId: string): Promise<void> {
    const read = await this.settlements.readIfDue(orderId);
    if (!read) await this.finance.recompute([orderId]);
    const failure = read?.failure;
    if (!failure) return;
    if (await hasNewerEvent(this.db, 'finance.stale', orderId, eventId)) return;
    throw failure;
  }
}

const sweptBefore = (now: Date) => new Date(now.getTime() - SWEEP_AFTER_MS);

/**
 * Orders whose settlement is due, without an event since then. The longest due first, so that a sweep
 * reads no more than it needs when very many are. None can stay in front: a read moves its order on.
 */
const dueSettlements = (now: Date) => Prisma.sql`
  SELECT s."orderId"::text AS "entityId" FROM "OrderSettlement" s
  WHERE s."nextReadAt" <= ${now}::timestamptz AND NOT EXISTS (
    SELECT 1 FROM "OutboxEvent" recent
    WHERE recent."entityId" = s."orderId"::text AND recent.type = 'finance.stale'
      AND recent."createdAt" > ${sweptBefore(now)}::timestamptz)
  ORDER BY s."nextReadAt" LIMIT ${SWEEP_ROWS}`;

/**
 * Orders with an event that no calculation has taken care of, though its job was sent, and without
 * another one since then. By the newest event of each: NOT EXISTS would read the whole table.
 */
const lostEvents = (now: Date) => Prisma.sql`
  SELECT lost."entityId" FROM (
    SELECT DISTINCT "entityId" FROM "OutboxEvent"
    WHERE type = 'finance.stale' AND "handledAt" IS NULL
      AND "publishedAt" < ${sweptBefore(now)}::timestamptz) lost
  WHERE (
    SELECT max(any_event."createdAt") FROM "OutboxEvent" any_event
    WHERE any_event."entityId" = lost."entityId" AND any_event.type = 'finance.stale'
  ) <= ${sweptBefore(now)}::timestamptz`;

/** For the worker only. */
@Module({
  imports: [ClockModule, OutboxModule, FinanceModule, SettlementModule],
  providers: [FinanceHandler],
})
export class FinanceJobsModule {}
