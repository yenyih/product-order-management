import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { Sweeper } from '../outbox/sweeper.js';
import { DeliveryService } from './delivery.service.js';

/** The sweep leaves a unit alone for this long after its last change or try. */
const SWEEP_AFTER_MS = 5 * 60_000;

/** Runs delivery jobs, and brings back those that got lost or used up their tries. */
@Injectable()
export class DeliveryHandler implements OnModuleInit {
  constructor(
    private readonly delivery: DeliveryService,
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly handlers: OutboxHandlers,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('esim.issued', async (unitId) => {
      await this.delivery.deliver(unitId);
    });
    this.sweeper.register('deliveries', {
      type: 'esim.issued',
      due: async () => {
        const now = await this.clock.now(this.db);
        return undelivered(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }
}

/**
 * Ready units whose buyer can be emailed, or else written to in the marketplace's chat. Without
 * either, or once it was refused or given up, they wait for staff and not for a job. The last try is
 * looked up for each unit: NOT EXISTS would read the whole table.
 */
const undelivered = (idleSince: Date) => Prisma.sql`
  SELECT u.id::text AS "entityId" FROM "EsimUnit" u
  JOIN "OrderItem" i ON i.id = u."orderItemId" JOIN "Order" o ON o.id = i."orderId"
  CROSS JOIN LATERAL string_to_array(COALESCE(o."attentionReason", ''), ',') AS reasons
  WHERE u.status = 'ISSUED' AND NOT u."deliveryHold" AND 'DELIVERY_FAILED' <> ALL(reasons)
    AND (COALESCE(o."correctedEmail", o."buyerEmail") IS NOT NULL
      OR (o."buyerExternalId" IS NOT NULL AND 'NO_BUYER_EMAIL' <> ALL(reasons)))
    AND u."updatedAt" < ${idleSince}::timestamptz
    AND COALESCE((
      SELECT max(a."updatedAt") FROM "DeliveryAttempt" a WHERE a."unitId" = u.id
    ), '-infinity') <= ${idleSince}::timestamptz`;
