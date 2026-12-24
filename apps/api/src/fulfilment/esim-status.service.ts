import { Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';

/** What the provider says about one eSIM. It must match by order number and ICCID. */
export interface StatusChange {
  /** The provider's order numbers. The eSIM is ours if one of them is. */
  orderNos: string[];
  /** Ours, if the provider sent it. */
  channelOrderNo?: string;
  iccid: string;
  /** Stored as received. */
  value: string;
  at: Date;
}

/** How many changes could not be applied. */
export interface Unapplied {
  /** We know the order, but its eSIM hasn't been saved yet. */
  early: number;
  /** They fit no eSIM of ours. */
  unknown: number;
}

/** A change to one of our purchases. */
type Known = Pick<StatusChange, 'value' | 'at'> & { id: string };

/** The order status from which the eSIM's days count. */
const ACTIVE = 'INUSE';

/** Keeps what the provider reports about eSIMs after they were issued. */
@Injectable()
export class EsimStatusService {
  constructor(private readonly db: PrismaService) {}

  applyProfileStates(changes: StatusChange[]): Promise<Unapplied> {
    return this.apply(changes, (tx, known) =>
      saveNewest(tx, known, {
        value: Prisma.sql`"profileState"`,
        at: Prisma.sql`"profileStateAt"`,
      }),
    );
  }

  applyOrderStatuses(changes: StatusChange[]): Promise<Unapplied> {
    return this.apply(changes, async (tx, known) => {
      await saveNewest(tx, known, {
        value: Prisma.sql`"orderStatus"`,
        at: Prisma.sql`"orderStatusAt"`,
      });
      await saveActivations(tx, known.filter(({ value }) => value === ACTIVE));
    });
  }

  /** Runs a fixed number of statements, for any number of changes. */
  private apply(
    changes: StatusChange[],
    save: (tx: Tx, known: Known[]) => Promise<void>,
  ): Promise<Unapplied> {
    const rows = changes.flatMap(({ orderNos, iccid }) =>
      orderNos.map((orderNo) => ({ orderNo, iccid })),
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
      await save(tx, known);

      const others = changes.filter((change) => idOf(change) === undefined);
      const early = await countEarly(tx, others);
      return { early, unknown: others.length - early };
    });
  }
}

/** Saves the newest change of each purchase, if it is newer than the one saved before. */
async function saveNewest(
  tx: Tx,
  known: Known[],
  saved: { value: Prisma.Sql; at: Prisma.Sql },
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "EsimPurchase" p
    SET ${saved.value} = newest.value, ${saved.at} = newest.at, "updatedAt" = now()
    FROM (
      SELECT DISTINCT ON (id) id, value, at
      FROM unnest(
        ${known.map((row) => row.id)}::uuid[], ${known.map((row) => row.value)}::text[],
        ${known.map((row) => row.at)}::timestamptz[]
      ) WITH ORDINALITY AS change(id, value, at, position)
      ORDER BY id, at DESC, position DESC
    ) newest
    WHERE p.id = newest.id AND (p.${saved.at} IS NULL OR p.${saved.at} < newest.at)`;
}

/** The earliest time counts, also if it is heard of last. */
async function saveActivations(tx: Tx, activations: Known[]): Promise<void> {
  await tx.$executeRaw`
    UPDATE "EsimPurchase" p SET "activatedAt" = first.at, "updatedAt" = now()
    FROM (
      SELECT id, min(at) AS at
      FROM unnest(
        ${activations.map((row) => row.id)}::uuid[], ${activations.map((row) => row.at)}::timestamptz[]
      ) AS activation(id, at)
      GROUP BY id
    ) first
    WHERE p.id = first.id AND (p."activatedAt" IS NULL OR p."activatedAt" > first.at)`;
}

/** How many of these changes are for an order of ours whose eSIM isn't saved yet. */
async function countEarly(tx: Tx, changes: StatusChange[]): Promise<number> {
  const orders = await tx.$queryRaw<{ orderNo: string | null; channelOrderNo: string }[]>`
    SELECT "providerOrderNo" AS "orderNo", "channelOrderNo" FROM "EsimPurchase"
    WHERE iccid IS NULL AND (
      "providerOrderNo" = ANY(${changes.flatMap((change) => change.orderNos)}::text[])
      OR "channelOrderNo" = ANY(
        ${changes.flatMap(({ channelOrderNo }) => channelOrderNo ?? [])}::text[]))`;
  const numbers = new Set(orders.flatMap((order) => [order.orderNo, order.channelOrderNo]));
  return changes.filter(({ orderNos, channelOrderNo }) =>
    [...orderNos, channelOrderNo].some((number) => number !== undefined && numbers.has(number)),
  ).length;
}
