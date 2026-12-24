import { Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { tryLater } from '../channels/try-later.js';
import { Clock, ClockModule } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers, RetryLater } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { Sweeper } from '../outbox/sweeper.js';
import { RefundChecks, RefundChecksModule, type Unanswered } from './refund-checks.service.js';

/** The sweep leaves a refund alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * 60_000;

/** Asks the provider what a refund needs from it, and brings back jobs that got lost. */
@Injectable()
export class RefundHandler implements OnModuleInit {
  private readonly logger = new Logger(RefundHandler.name);

  constructor(
    private readonly checks: RefundChecks,
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly handlers: OutboxHandlers,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('refund.changed', (id, eventId) => this.handle(id, eventId));
    this.sweeper.register('refunds', {
      type: 'refund.changed',
      due: async () => {
        const now = await this.clock.now(this.db);
        return unfinishedRefunds(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }

  /** Throws what makes the job wait or fail, unless another job goes on in its place. */
  private async handle(refundId: string, eventId: string): Promise<void> {
    // First, as it says what the refund was decided on.
    const usage = await this.checks.checkDueUsage(refundId);
    const termination = await this.checks.terminateDue(refundId);
    const failures = await Promise.all([usage, termination].map((left) => this.failure(refundId, left)));
    const later = failures.find((failure) => failure instanceof RetryLater);
    const failure = later ?? failures.find((each) => each !== null);
    if (!failure) return;
    if (later && (await hasNewerEvent(this.db, 'refund.changed', refundId, eventId))) return;
    throw failure;
  }

  /** What to throw for an open question. It is given up after 24 hours, for each eSIM by itself. */
  private async failure(
    refundId: string,
    left: Unanswered | null,
  ): Promise<RetryLater | UnrecoverableError | null> {
    if (!left) return null;
    const { question, lines } = left;
    const now = await this.clock.now(this.db);
    const failures = lines.map((line) => ({
      line,
      failure: tryLater(line.error, now.getTime() - line.dueAt.getTime()),
    }));
    const over = failures.filter(({ failure }) => failure instanceof UnrecoverableError);
    if (over.length > 0) {
      await this.checks.giveUp(refundId, question, over.map(({ line }) => line));
      const { message } = over[0]!.line.error;
      this.logger.error(`Refund ${refundId}: gave up on the ${question}: ${message}`);
    }
    // The one that became due last has waited the least, and is asked about again the soonest.
    const [next] = failures
      .filter(({ failure }) => failure instanceof RetryLater)
      .sort((a, b) => b.line.dueAt.getTime() - a.line.dueAt.getTime());
    if (!next) return over[0]!.failure;
    this.logger.warn(`Refund ${refundId}: the ${question} has to wait: ${next.line.error.message}`);
    return next.failure;
  }
}

/** Refunds with something left to ask, without an event since then. */
const unfinishedRefunds = (lastEventBefore: Date) => Prisma.sql`
  SELECT open.id::text AS "entityId"
  FROM (
    SELECT "refundId" AS id FROM "RefundLine" WHERE "usageDueAt" IS NOT NULL
    UNION
    SELECT "refundId" FROM "RefundLine" WHERE "terminationDueAt" IS NOT NULL
  ) open
  WHERE NOT EXISTS (
    SELECT 1 FROM "OutboxEvent" recent
    WHERE recent."entityId" = open.id::text AND recent.type = 'refund.changed'
      AND recent."createdAt" > ${lastEventBefore}::timestamptz)`;

/** For the worker only. */
@Module({
  imports: [ClockModule, OutboxModule, RefundChecksModule],
  providers: [RefundHandler],
})
export class RefundJobsModule {}
