import { Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { IntegrationSource } from '../generated/prisma/client.js';
import { OutboxService } from '../outbox/outbox.service.js';

/** NUL and halves of characters: JSON can hold them, and PostgreSQL's jsonb refuses them. */
const UNSTORABLE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f])/;

/** Keeps what others send us, so that a worker can handle it after we have replied. */
@Injectable()
export class InboundService {
  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Stores the event and queues it. A repeat, known by its `dedupeKey`, is queued again for as
   * long as the first is not handled, and does nothing after that. It needs only the database. An
   * event that the database can't store is kept without its content, which the worker then marks as
   * malformed: refused, it would only be sent again.
   */
  async record(source: IntegrationSource, dedupeKey: string, payload: unknown): Promise<void> {
    const json = JSON.stringify(payload);
    const stored = UNSTORABLE.test(json) ? 'null' : json;
    await this.db.runInTransaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "InboundEvent" AS event (source, "dedupeKey", payload)
        VALUES (${source}::"IntegrationSource", ${dedupeKey}, ${stored}::jsonb)
        ON CONFLICT (source, "dedupeKey") DO UPDATE SET "updatedAt" = now()
          WHERE event."processedAt" IS NULL
        RETURNING id`;
      await this.outbox.add(
        tx,
        rows.map(({ id }) => ({ type: 'inbound.received', entityId: id })),
      );
    });
  }
}
