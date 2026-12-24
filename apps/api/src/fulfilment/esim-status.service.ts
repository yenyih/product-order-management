import { Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';

/** What the provider says about one eSIM. It must match by both numbers. */
export interface StatusChange {
  /** The provider's order numbers. The eSIM is ours if one of them is. */
  orderNos: string[];
  iccid: string;
  /** Stored as received. */
  value: string;
  at: Date;
}

/** Keeps what the provider reports about eSIMs after they were issued. */
@Injectable()
export class EsimStatusService {
  constructor(private readonly db: PrismaService) {}

  /** Returns how many of the changes fit no eSIM of ours. */
  applyProfileStates(changes: StatusChange[]): Promise<number> {
    const set = Prisma.sql`"profileState" = newest.value, "profileStateAt" = newest.at`;
    return this.apply(changes, set, Prisma.sql`"profileStateAt"`);
  }

  /** Returns how many of the changes fit no eSIM of ours. */
  applyOrderStatuses(changes: StatusChange[]): Promise<number> {
    const set = Prisma.sql`
      "orderStatus" = newest.value, "orderStatusAt" = newest.at,
      "activatedAt" = CASE WHEN newest.value = 'INUSE'
        THEN COALESCE(p."activatedAt", newest.at) ELSE p."activatedAt" END`;
    return this.apply(changes, set, Prisma.sql`"orderStatusAt"`);
  }

  /** One statement to lock and one to update, for any number of changes. */
  private apply(changes: StatusChange[], set: Prisma.Sql, savedAt: Prisma.Sql): Promise<number> {
    const rows = changes.flatMap(({ orderNos, ...change }) =>
      orderNos.map((orderNo) => ({ ...change, orderNo })),
    );
    return this.db.runInTransaction(async (tx) => {
      const ours = await tx.$queryRaw<{ id: string; orderNo: string; iccid: string }[]>`
        SELECT id, "providerOrderNo" AS "orderNo", iccid FROM "EsimPurchase"
        WHERE ("providerOrderNo", iccid) IN (
          SELECT * FROM unnest(
            ${rows.map((row) => row.orderNo)}::text[], ${rows.map((row) => row.iccid)}::text[]))
        ORDER BY id FOR UPDATE`;
      // By ICCID, as each belongs to one purchase.
      const byIccid = new Map(ours.map((row) => [row.iccid, row]));
      const idOf = ({ orderNos, iccid }: StatusChange) => {
        const row = byIccid.get(iccid);
        return row && orderNos.includes(row.orderNo) ? row.id : undefined;
      };
      const known = changes.flatMap((change) => {
        const id = idOf(change);
        return id === undefined ? [] : [{ id, value: change.value, at: change.at }];
      });
      await tx.$executeRaw`
        UPDATE "EsimPurchase" p SET ${set}, "updatedAt" = now()
        FROM (
          SELECT DISTINCT ON (id) id, value, at
          FROM unnest(
            ${known.map((row) => row.id)}::uuid[], ${known.map((row) => row.value)}::text[],
            ${known.map((row) => row.at)}::timestamptz[]
          ) WITH ORDINALITY AS change(id, value, at, position)
          ORDER BY id, at DESC, position DESC
        ) newest
        WHERE p.id = newest.id AND (p.${savedAt} IS NULL OR p.${savedAt} < newest.at)`;
      return changes.length - known.length;
    });
  }
}
