import type { Channel } from '@esim/domain';
import { CHANNEL_PREFIX } from '../channel-prefix.js';
import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';

// How a paid item becomes units and purchases, for orders that come in and for staff alike.

type OrderName = { channel: Channel; externalOrderId: string };

/** "SHP-<order>-", which the unit's number and the attempt follow. */
export const orderNoPrefix = ({ channel, externalOrderId }: OrderName) =>
  `${CHANNEL_PREFIX[channel]}-${externalOrderId}-`;

/**
 * Adds the units that items with a known product don't have yet, as many as are still wanted. An item in `unknownItemIds` gets
 * its units too: nothing can be bought for them, but a refund can name them.
 */
export async function insertUnits(
  tx: Tx,
  orderId: string,
  unknownItemIds: string[] = [],
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "EsimUnit" ("orderItemId", "unitIndex")
    SELECT i.id, n FROM "OrderItem" i
    CROSS JOIN generate_series(1, i.quantity - i."cancelledQuantity") n
    WHERE i."orderId" = ${orderId}::uuid
      AND (i."productId" IS NOT NULL OR i.id = ANY(${unknownItemIds}::uuid[]))
    ON CONFLICT DO NOTHING`;
}

/**
 * Creates the first purchase of each unit that is PENDING and has none, or of those in `among`.
 * Units are numbered over the whole order, by line ID. Items without a product take up numbers
 * too, so units that staff add to them later don't collide with the ones used here.
 */
export async function insertPurchases(
  tx: Tx,
  orderId: string,
  order: OrderName,
  among?: string[],
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    WITH item AS (
      SELECT id, "productId",
             sum(quantity) OVER (ORDER BY "externalLineId" COLLATE "C") - quantity AS units_before
      FROM "OrderItem" WHERE "orderId" = ${orderId}::uuid
    )
    INSERT INTO "EsimPurchase" ("unitId", "attemptNo", "idempotencyKey", "channelOrderNo", "costUsd")
    SELECT u.id, 1, gen_random_uuid()::text,
           ${orderNoPrefix(order)}::text || (i.units_before + u."unitIndex") || '-A1',
           p."netPriceUsd"
    FROM item i
    JOIN "EsimUnit" u ON u."orderItemId" = i.id AND u.status = 'PENDING'
    JOIN "ProviderProduct" p ON p.id = i."productId"
    ${among ? Prisma.sql`WHERE u.id = ANY(${among}::uuid[])` : Prisma.empty}
    ORDER BY u.id
    ON CONFLICT ("unitId", "attemptNo") DO NOTHING
    RETURNING id`;
  return rows.map((row) => row.id);
}
