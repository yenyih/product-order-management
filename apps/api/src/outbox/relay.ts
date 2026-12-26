import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import { OUTBOX_TYPES, type OutboxType } from './events.js';
import { JobQueues } from './queues.js';

interface ClaimedEvent {
  id: string;
  type: OutboxType;
  entityId: string;
}

/** The most events one run claims. */
export const RELAY_BATCH = 100;

/** Moves events from the outbox to the queues. Any number of workers can run it at once. */
@Injectable()
export class OutboxRelay {
  private readonly logger = new Logger(OutboxRelay.name);

  constructor(
    private readonly db: PrismaService,
    private readonly queues: JobQueues,
  ) {}

  /**
   * Returns how many events it published. It leaves events of types it doesn't know, which a
   * newer version may have added, to the workers that do. A crash or outage after the claim leaves them
   * unpublished; they are sent again, under the same job ids, once the claim ends.
   */
  async runOnce(limit = RELAY_BATCH): Promise<number> {
    // First, so that an outage claims nothing and events go out as soon as it ends.
    await this.queues.ping();

    const claimed = await this.db.$queryRaw<ClaimedEvent[]>`
      UPDATE "OutboxEvent" SET "claimedUntil" = now() + interval '30 seconds', "updatedAt" = now()
      WHERE id IN (SELECT id FROM "OutboxEvent"
        WHERE "publishedAt" IS NULL AND ("claimedUntil" IS NULL OR "claimedUntil" < now())
          AND type = ANY(${OUTBOX_TYPES}::text[])
        ORDER BY "createdAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id, type, "entityId"`;

    if (claimed.length === 0) return 0;

    await this.queues.send(claimed);
    await this.db.$executeRaw`
      UPDATE "OutboxEvent" SET "publishedAt" = now(), "updatedAt" = now()
      WHERE id = ANY(${claimed.map((event) => event.id)}::uuid[])`;
    return claimed.length;
  }

  /** Logs the types that `runOnce` leaves behind, so they can't pile up unnoticed. */
  async reportUnknownTypes(): Promise<void> {
    const unknown = await this.db.$queryRaw<{ type: string }[]>`
      SELECT DISTINCT type FROM "OutboxEvent"
      WHERE "publishedAt" IS NULL AND type <> ALL(${OUTBOX_TYPES}::text[])
      ORDER BY type`;
    if (unknown.length === 0) return;
    this.logger.error(`Unknown event types: ${unknown.map(({ type }) => type).join(', ')}`);
  }
}
