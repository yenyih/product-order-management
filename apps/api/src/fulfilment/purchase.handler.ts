import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers, RetryLater } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { Sweeper } from '../outbox/sweeper.js';
import { PurchaseService } from './purchase.service.js';

/** The sweep leaves a purchase alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * 60_000;

/** Runs purchase jobs, and brings back those that got lost. */
@Injectable()
export class PurchaseHandler implements OnModuleInit {
  constructor(
    private readonly purchases: PurchaseService,
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly handlers: OutboxHandlers,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('purchase.requested', (id, eventId) => this.handle(id, eventId));
    this.sweeper.register('purchases', {
      type: 'purchase.requested',
      due: async () => {
        const now = await this.clock.now(this.db);
        return unfinishedPurchases(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }

  private async handle(purchaseId: string, eventId: string): Promise<void> {
    try {
      await this.purchases.submit(purchaseId);
    } catch (error) {
      // The newer one goes on in its place. It may have ended already, e.g. because the unit was on
      // hold when it ran.
      if (
        error instanceof RetryLater &&
        (await hasNewerEvent(this.db, 'purchase.requested', purchaseId, eventId))
      ) {
        return;
      }
      throw error;
    }
  }
}

/**
 * Purchases that were never sent, or whose outcome is unknown. An accepted one waits for its
 * webhook, and a unit without a purchase waits for staff: neither belongs here.
 */
const unfinishedPurchases = (lastEventBefore: Date) => Prisma.sql`
  SELECT open.id::text AS "entityId"
  FROM (
    SELECT p.id FROM "EsimPurchase" p JOIN "EsimUnit" u ON u.id = p."unitId"
    WHERE p.status = 'CREATED' AND u.status = 'PENDING' AND NOT u."deliveryHold"
    UNION ALL
    SELECT id FROM "EsimPurchase" WHERE status = 'SUBMITTED' AND "providerOrderNo" IS NULL
  ) open
  WHERE NOT EXISTS (
    SELECT 1 FROM "OutboxEvent" recent
    WHERE recent."entityId" = open.id::text AND recent.type = 'purchase.requested'
      AND recent."createdAt" > ${lastEventBefore}::timestamptz)`;
