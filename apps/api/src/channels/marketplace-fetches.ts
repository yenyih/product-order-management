import { Injectable } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { type FetchKind, Prisma } from '../generated/prisma/client.js';
import { OutboxService } from '../outbox/outbox.service.js';
import type { Marketplace } from './channel-adapter.js';

/** One try, and the request it answers. */
export interface StartedFetch {
  id: string;
  requestedAt: Date;
  firstTriedAt: Date;
}

/**
 * The orders and refunds that pushes and polls named. Each has a row that stays PENDING until a
 * fetch has worked, so that a lost job loses no order.
 */
@Injectable()
export class MarketplaceFetches {
  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
  ) {}

  /**
   * Asks for each of these to be fetched, also those fetched or given up before. Pass the
   * transaction that notes where the request came from.
   */
  async request(
    tx: Tx,
    marketplace: Marketplace,
    kind: FetchKind,
    externalIds: string[],
  ): Promise<void> {
    if (externalIds.length === 0) return;
    const now = await this.clock.now(tx);
    // In the order of the key, so that two requests for the same rows can't deadlock. An open
    // request keeps its start: naming an order again and again must not put off giving up.
    await tx.$executeRaw`
      INSERT INTO "MarketplaceFetch" AS f (channel, kind, "externalId", "requestedAt")
      SELECT ${marketplace}::"Channel", ${kind}::"FetchKind", id, ${now}::timestamptz
      FROM (SELECT DISTINCT unnest(${externalIds}::text[]) AS id) ids ORDER BY id
      ON CONFLICT (channel, kind, "externalId") DO UPDATE SET
        status = 'PENDING',
        "requestedAt" = GREATEST(EXCLUDED."requestedAt", f."requestedAt" + interval '1 ms'),
        "firstTriedAt" = CASE f.status WHEN 'PENDING' THEN f."firstTriedAt" END,
        attempts = CASE f.status WHEN 'PENDING' THEN f.attempts ELSE 0 END,
        "lastError" = CASE f.status WHEN 'PENDING' THEN f."lastError" END,
        "updatedAt" = now()`;
    const events = [...new Set(externalIds)].map((id) => ({
      type: 'order.fetch' as const,
      entityId: `${marketplace}:${kind}:${id}`,
    }));
    await this.outbox.add(tx, events);
  }

  /** Null if there is nothing to fetch any more. */
  async start(
    marketplace: Marketplace,
    kind: FetchKind,
    externalId: string,
  ): Promise<StartedFetch | null> {
    const now = await this.clock.now(this.db);
    const [started] = await this.db.$queryRaw<StartedFetch[]>`
      UPDATE "MarketplaceFetch" SET attempts = attempts + 1, "updatedAt" = now(),
        "firstTriedAt" = COALESCE("firstTriedAt", ${now}::timestamptz)
      WHERE channel = ${marketplace}::"Channel" AND kind = ${kind}::"FetchKind"
        AND "externalId" = ${externalId} AND status = 'PENDING'
      RETURNING id, "requestedAt", "firstTriedAt"`;
    return started ?? null;
  }

  /**
   * Ends the fetch, with `error` if it is given up. False if it was asked for again since this try
   * started: that request stays open, as this try may have read the order before the change.
   */
  async finish({ id, requestedAt }: StartedFetch, error?: string): Promise<boolean> {
    const { count } = await this.db.marketplaceFetch.updateMany({
      where: { id, requestedAt, status: 'PENDING' },
      data: { status: error ? 'FAILED' : 'DONE', lastError: error ?? null },
    });
    return count === 1;
  }

  /** Notes why a try failed that is made again later. */
  async noteError({ id }: StartedFetch, error: string): Promise<void> {
    await this.db.marketplaceFetch.updateMany({
      where: { id, status: 'PENDING' },
      data: { lastError: error },
    });
  }
}

/** For the sweep: open fetches without an event since then. */
export const unfinishedFetches = (lastEventBefore: Date) => Prisma.sql`
  SELECT open.entity AS "entityId"
  FROM (
    SELECT channel::text || ':' || kind::text || ':' || "externalId" AS entity FROM "MarketplaceFetch"
    WHERE status = 'PENDING' AND "requestedAt" <= ${lastEventBefore}::timestamptz
  ) open
  WHERE NOT EXISTS (
    SELECT 1 FROM "OutboxEvent" recent
    WHERE recent."entityId" = open.entity AND recent.type = 'order.fetch'
      AND recent."createdAt" > ${lastEventBefore}::timestamptz)`;
