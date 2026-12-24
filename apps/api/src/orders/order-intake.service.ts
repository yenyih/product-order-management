import { type Channel, type Decimal, money, toText } from '@esim/domain';
import { Injectable } from '@nestjs/common';
import { CHANNEL_PREFIX } from '../channel-prefix.js';
import { lockOrderPurchases, lockOrderUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Order } from '../generated/prisma/client.js';
import type { OutboxEventInput } from '../outbox/events.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { type AttentionReason, type PaymentState, refreshOrderStatus } from './order-status.js';

/** An order as any channel reports it. */
export type NormalisedOrder = {
  channel: Channel;
  externalOrderId: string;
  paymentState: PaymentState;
  buyerName: string | null;
  buyerEmail: string | null;
  orderedAt: Date;
  paidAt: Date | null;
  items: {
    /** Unique within the order. */
    externalLineId: string;
    sku: string;
    /** Empty when the channel sends none; our own listing's title is then used. */
    title: string;
    unitPriceMyr: Decimal;
    quantity: number;
  }[];
};

/** A website order was sent again under the same ID with different content. */
export class OrderConflictError extends Error {
  override name = 'OrderConflictError';
}

/** The provider's limit on `channelOrderNo`. */
const MAX_CHANNEL_ORDER_NO = 100;

/** The one way in for orders of every channel, so that each eSIM sold is bought exactly once. */
@Injectable()
export class OrderIntakeService {
  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Stores an order, or moves a stored one on to its new payment state. Safe to call with the same
   * order any number of times, also at once. What was sold never changes after the first call: a
   * marketplace order that comes back different is flagged for staff, and a website order throws
   * OrderConflictError.
   */
  async upsert(order: NormalisedOrder): Promise<{ orderId: string; created: boolean }> {
    checkOrderNumbersFit(order);
    return this.db.runInTransaction(async (tx) => {
      const created = await insertOrder(tx, order);
      const stored = await lockOrder(tx, order);
      const orderId = stored.id;
      const reasons: AttentionReason[] = [];
      if (created) {
        const { hasUnknownSku } = await insertItems(tx, orderId, order);
        if (hasUnknownSku) reasons.push('UNKNOWN_SKU');
        await insertUnits(tx, orderId);
      } else if (await isDifferent(tx, stored, order)) {
        if (order.channel === 'WEBSITE') throw new OrderConflictError();
        reasons.push('ORDER_CHANGED');
      }

      let purchaseIds: string[] = [];
      let moved = false;
      if (order.paymentState === 'PAID' && stored.cancelledAt) {
        reasons.push('PAID_AFTER_CANCEL');
      } else if (order.paymentState === 'PAID' && !stored.paidAt) {
        moved = true;
        await tx.order.update({
          where: { id: orderId },
          data: { paidAt: order.paidAt ?? new Date() },
        });
        purchaseIds = await insertPurchases(tx, orderId, order);
      } else if (order.paymentState === 'CANCELLED' && !stored.cancelledAt) {
        moved = true;
        await tx.order.update({ where: { id: orderId }, data: { cancelledAt: new Date() } });
        const { wasSent } = await cancelUnits(tx, orderId);
        if (wasSent) reasons.push('CANCELLED_AFTER_PURCHASE');
      }

      if (created || moved) {
        await this.outbox.add(tx, [
          ...purchaseIds.map(
            (entityId): OutboxEventInput => ({ type: 'purchase.requested', entityId }),
          ),
          { type: 'finance.stale', entityId: orderId },
        ]);
      }
      if (created || moved || reasons.length > 0) await refreshOrderStatus(tx, orderId, reasons);
      return { orderId, created };
    });
  }
}

/** "SHP-<order>-", which the unit's number and the attempt follow. */
const orderNoPrefix = ({ channel, externalOrderId }: NormalisedOrder) =>
  `${CHANNEL_PREFIX[channel]}-${externalOrderId}-`;

/** Before anything is saved: cut short, two orders could share a number. */
function checkOrderNumbersFit(order: NormalisedOrder): void {
  const units = order.items.reduce((sum, item) => sum + item.quantity, 0);
  const longest = `${orderNoPrefix(order)}${units}-A1`;
  if (longest.length > MAX_CHANNEL_ORDER_NO) {
    throw new Error(
      `${order.channel} order ID is too long: its order numbers would have ${longest.length} ` +
        `characters, and the provider takes ${MAX_CHANNEL_ORDER_NO}`,
    );
  }
}

/**
 * False if the order is already stored. If another transaction is storing it right now, this waits
 * for it to finish.
 */
async function insertOrder(tx: Tx, order: NormalisedOrder): Promise<boolean> {
  const gross = order.items.reduce(
    (sum, item) => sum.plus(money(toText(item.unitPriceMyr)).times(item.quantity)),
    money('0'),
  );
  const inserted = await tx.$executeRaw`
    INSERT INTO "Order" (channel, "externalOrderId", "buyerName", "buyerEmail", "grossMyr",
                         "usdMyrRate", "orderedAt")
    SELECT ${order.channel}::"Channel", ${order.externalOrderId}, ${order.buyerName},
           ${order.buyerEmail}, ${toText(gross)}::numeric, "usdMyrRate",
           ${order.orderedAt}::timestamptz
    FROM "PricingSetting" ORDER BY "effectiveFrom" DESC, id DESC LIMIT 1
    ON CONFLICT (channel, "externalOrderId") DO NOTHING`;
  return inserted === 1;
}

type StoredOrder = Pick<
  Order,
  'id' | 'buyerName' | 'buyerEmail' | 'orderedAt' | 'paidAt' | 'cancelledAt'
>;

async function lockOrder(tx: Tx, order: NormalisedOrder): Promise<StoredOrder> {
  const [stored] = await tx.$queryRaw<StoredOrder[]>`
    SELECT id, "buyerName", "buyerEmail", "orderedAt", "paidAt", "cancelledAt" FROM "Order"
    WHERE channel = ${order.channel}::"Channel" AND "externalOrderId" = ${order.externalOrderId}
    FOR UPDATE`;
  // The insert takes its rate from the settings, so without any it adds nothing.
  if (!stored) throw new Error('No pricing setting to take the exchange rate from');
  return stored;
}

/**
 * Finds each SKU among the channel's variations, retired ones included: a buyer can pay just as a
 * listing is retired. A line ID used twice is an error, as skipping it would lose a paid unit.
 */
async function insertItems(
  tx: Tx,
  orderId: string,
  { channel, items }: NormalisedOrder,
): Promise<{ hasUnknownSku: boolean }> {
  const rows = await tx.$queryRaw<{ productId: string | null }[]>`
    INSERT INTO "OrderItem" ("orderId", "externalLineId", "variationId", "productId",
                             "titleSnapshot", "unitPriceMyr", quantity)
    SELECT ${orderId}::uuid, i.line_id, v.id, v."productId",
           COALESCE(NULLIF(i.title, ''), l.title || ', ' || o1.label || ', ' || o2.label, i.sku),
           i.price::numeric, i.quantity
    FROM unnest(
      ${items.map((item) => item.externalLineId)}::text[],
      ${items.map((item) => item.sku)}::text[],
      ${items.map((item) => item.title)}::text[],
      ${items.map((item) => toText(item.unitPriceMyr))}::text[],
      ${items.map((item) => item.quantity)}::int[]
    ) AS i(line_id, sku, title, price, quantity)
    LEFT JOIN "ListingVariation" v ON v.sku = i.sku AND v.channel = ${channel}::"Channel"
    LEFT JOIN "Listing" l ON l.id = v."listingId"
    LEFT JOIN "ListingOption" o1 ON o1.id = v."option1Id"
    LEFT JOIN "ListingOption" o2 ON o2.id = v."option2Id"
    RETURNING "productId"`;
  return { hasUnknownSku: rows.some((row) => row.productId === null) };
}

async function insertUnits(tx: Tx, orderId: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "EsimUnit" ("orderItemId", "unitIndex")
    SELECT i.id, n FROM "OrderItem" i CROSS JOIN generate_series(1, i.quantity) n
    WHERE i."orderId" = ${orderId}::uuid AND i."productId" IS NOT NULL ON CONFLICT DO NOTHING`;
}

/**
 * Units are numbered over the whole order, by line ID. Items without a product take up numbers
 * too, so units that staff add to them later don't collide with the ones used here.
 */
async function insertPurchases(
  tx: Tx,
  orderId: string,
  order: NormalisedOrder,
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
    ORDER BY u.id
    ON CONFLICT ("unitId", "attemptNo") DO NOTHING
    RETURNING id`;
  return rows.map((row) => row.id);
}

/**
 * Cancels what the provider hasn't been asked for, and holds back the rest of what isn't delivered.
 * A worker claims a unit before it sends the purchase, so only a unit still PENDING is safe to
 * cancel.
 */
async function cancelUnits(tx: Tx, orderId: string): Promise<{ wasSent: boolean }> {
  const units = await lockOrderUnits(tx, orderId);
  const purchases = await lockOrderPurchases(tx, orderId);
  const sent = purchases.filter(({ status }) => status !== 'CREATED' && status !== 'CANCELLED');
  const boughtUnits = new Set(
    sent.filter(({ status }) => status !== 'FAILED').map((purchase) => purchase.unitId),
  );
  const cancel = units.filter(({ id, status }) => status === 'PENDING' && !boughtUnits.has(id));
  const cancelIds = cancel.map((unit) => unit.id);
  const finished = ['DELIVERED', 'CANCELLED', 'REFUNDED'];
  const hold = units.filter((unit) => !cancel.includes(unit) && !finished.includes(unit.status));

  await tx.esimUnit.updateMany({
    where: { id: { in: cancelIds } },
    data: { status: 'CANCELLED' },
  });
  await tx.esimUnit.updateMany({
    where: { id: { in: hold.map((unit) => unit.id) } },
    data: { deliveryHold: true },
  });
  await tx.esimPurchase.updateMany({
    where: { unitId: { in: cancelIds }, status: 'CREATED' },
    data: { status: 'CANCELLED', resolvedAt: new Date() },
  });
  return { wasSent: sent.length > 0 || hold.length > 0 };
}

interface StoredItem {
  externalLineId: string;
  unitPriceMyr: string;
  quantity: number;
  titleSnapshot: string;
  /** Null when the SKU was unknown. */
  sku: string | null;
}

/**
 * Whether a repeat sells something else than the stored order. Marketplaces mask and edit buyer
 * details, so those count only for the website, which sends the same request again.
 */
async function isDifferent(tx: Tx, stored: StoredOrder, order: NormalisedOrder): Promise<boolean> {
  const items = await tx.$queryRaw<StoredItem[]>`
    SELECT i."externalLineId", i."unitPriceMyr"::text, i.quantity, i."titleSnapshot", v.sku
    FROM "OrderItem" i LEFT JOIN "ListingVariation" v ON v.id = i."variationId"
    WHERE i."orderId" = ${stored.id}::uuid`;
  if (items.length !== order.items.length) return true;

  const byLine = new Map(items.map((item) => [item.externalLineId, item]));
  const sameItems = order.items.every((item) => {
    const before = byLine.get(item.externalLineId);
    return (
      before !== undefined &&
      before.quantity === item.quantity &&
      before.unitPriceMyr === toText(item.unitPriceMyr) &&
      isSameSku(before, item)
    );
  });
  if (!sameItems) return true;
  return (
    order.channel === 'WEBSITE' &&
    (stored.buyerName !== order.buyerName ||
      stored.buyerEmail !== order.buyerEmail ||
      stored.orderedAt.getTime() !== order.orderedAt.getTime() ||
      stored.paidAt?.getTime() !== order.paidAt?.getTime())
  );
}

/** An unknown SKU was stored only if the channel sent no title, in the title's place. */
function isSameSku(before: StoredItem, item: NormalisedOrder['items'][number]): boolean {
  if (before.sku !== null) return before.sku === item.sku;
  return item.title !== '' || before.titleSnapshot === item.sku;
}
