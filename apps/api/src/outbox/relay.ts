import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import { type OutboxType, QUEUE_OF } from './events.js';
import { JobQueues } from './queues.js';

interface ClaimedEvent {
  id: string;
  type: OutboxType;
  entityId: string;
}

/** Moves events from the outbox to the queues. Any number of workers can run it at once. */
@Injectable()
export class OutboxRelay {
  private readonly logger = new Logger(OutboxRelay.name);

  constructor(
    private readonly db: PrismaService,
    private readonly queues: JobQueues,
  ) {}

  /**
   * Returns how many events it published. A crash or outage after the claim leaves them
   * unpublished; they are sent again, under the same job ids, once the claim ends.
   */
  async runOnce(limit = 100): Promise<number> {
    // First, so that an outage claims nothing and events go out as soon as it ends.
    await this.queues.ping();

    const claimed = await this.db.$queryRaw<ClaimedEvent[]>`
      UPDATE "OutboxEvent" SET "claimedUntil" = now() + interval '30 seconds', "updatedAt" = now()
      WHERE id IN (SELECT id FROM "OutboxEvent"
        WHERE "publishedAt" IS NULL AND ("claimedUntil" IS NULL OR "claimedUntil" < now())
        ORDER BY "createdAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id, type, "entityId"`;

    // A newer version can add types while this one still runs. Leave those to it.
    const known = claimed.filter(({ type }) => type in QUEUE_OF);
    if (known.length < claimed.length) {
      const unknown = claimed.filter((event) => !known.includes(event));
      const types = new Set(unknown.map((event) => event.type));
      this.logger.error(`Unknown event types: ${[...types].join(', ')}`);
    }
    if (known.length === 0) return 0;

    await this.queues.send(known);
    await this.db.$executeRaw`
      UPDATE "OutboxEvent" SET "publishedAt" = now(), "updatedAt" = now()
      WHERE id = ANY(${known.map((event) => event.id)}::uuid[])`;
    return known.length;
  }
}
