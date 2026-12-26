import { Injectable } from '@nestjs/common';
import { runExclusively } from '../db/advisory-lock.js';
import { PrismaService } from '../db/prisma.service.js';

/** Per table, so a run deletes at most 10,000 rows and no table can hold up another. */
const MAX_ROWS = 2500;

/**
 * Deletes published outbox events and processed inbound events after 90 days, sessions once they
 * expire, and failed logins, which count for 15 minutes, after a day.
 */
@Injectable()
export class Cleanup {
  constructor(private readonly db: PrismaService) {}

  /** Returns how many rows it deleted. */
  async runOnce(): Promise<number> {
    const deleted = await runExclusively(this.db, 'cleanup', async (tx) => {
      const [row] = await tx.$queryRaw<{ count: number }[]>`
        WITH outbox AS (
          DELETE FROM "OutboxEvent" WHERE id IN (
            SELECT id FROM "OutboxEvent" WHERE "publishedAt" < now() - interval '90 days'
            ORDER BY "publishedAt" LIMIT ${MAX_ROWS})
          RETURNING id
        ), inbound AS (
          DELETE FROM "InboundEvent" WHERE id IN (
            SELECT id FROM "InboundEvent" WHERE "processedAt" < now() - interval '90 days'
            ORDER BY "processedAt" LIMIT ${MAX_ROWS})
          RETURNING id
        ), sessions AS (
          DELETE FROM "Session" WHERE id IN (
            SELECT id FROM "Session" WHERE "expiresAt" < now()
            ORDER BY "expiresAt" LIMIT ${MAX_ROWS})
          RETURNING id
        ), logins AS (
          DELETE FROM "LoginFailure" WHERE id IN (
            SELECT id FROM "LoginFailure" WHERE "createdAt" < now() - interval '1 day'
            ORDER BY "createdAt" LIMIT ${MAX_ROWS})
          RETURNING id
        )
        SELECT ((SELECT count(*) FROM outbox) + (SELECT count(*) FROM inbound)
          + (SELECT count(*) FROM sessions) + (SELECT count(*) FROM logins))::int AS count`;
      return row!.count;
    });
    return deleted ?? 0;
  }
}
