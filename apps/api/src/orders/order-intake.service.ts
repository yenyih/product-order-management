import { type Channel, type Decimal, money, toText } from '@esim/domain';
import { Injectable } from '@nestjs/common';
import { MAX_CHANNEL_ORDER_NO } from '../channel-prefix.js';
import { Clock } from '../clock.js';
import { lockOrderPurchases, lockOrderUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { noteCancellation, noteRefund, startSettlement } from '../finance/order-settlement.js';
import { forgetFailedTries } from '../fulfilment/deliveries.js';
import { hasDelay } from '../fulfilment/purchase-attention.js';
import type { Order, OrderItem, UnitStatus } from '../generated/prisma/client.js';
import type { OutboxEventInput } from '../outbox/events.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { announceFulfilled } from './fulfilled.js';
import {
  type AttentionReason,
  type NewReason,
  type PaymentState,
  raise,
  reasonsOf,
  refreshOrderStatus,
} from './order-status.js';
import { insertPurchases, insertUnits, orderNoPrefix } from './order-units.js';

/** An order as any channel reports it. */
export type NormalisedOrder = {
  channel: Channel;
  externalOrderId: string;
  paymentState: PaymentState;
  buyerName: string | null;
  buyerEmail: string | null;
  /** For the marketplace's chat. */
  buyerExternalId?: string | null;
  orderedAt: Date;
  paidAt: Date | null;
  /**
   * Paid, and already shipped, finished or being returned. If that is how we first see it paid,
   * someone may have served the buyer without us.
   */
  isLate?: boolean;
  /** What is still wanted. */
  items: {
    /** Unique within the order. */
    externalLineId: string;
    sku: string;
    /** Empty when the channel sends none; our own listing's title is then used. */
    title: string;
    unitPriceMyr: Decimal;
    /** The settlement will give the exact price. */
    priceIsEstimate?: boolean;
    quantity: number;
    /**
     * How many more units of this line were ordered, and cancelled since while the others go on. A
     * marketplace that only lowers the quantity without saying so has changed the order.
     */
    cancelledQuantity?: number;
  }[];
  /** Lines that were cancelled while the others go on. They are not in `items`. */
  cancelledLineIds?: string[];
};

/** A website order was sent again under the same ID with different content. */
export class OrderConflictError extends Error {
  override name = 'OrderConflictError';
}

/** The one way in for orders of every channel, so that each eSIM sold is bought exactly once. */
@Injectable()
export class OrderIntakeService {
  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
    private readonly refunds: RefundService,
  ) {}

  /**
   * Stores an order, or moves a stored one on to its new payment state. Safe to call with the same
   * order any number of times, also at once, and with versions that arrive out of order. Only what
   * was paid for is bought: a version that differs replaces the stored one until the order is paid.
   * From then on the contents are frozen, and a marketplace order that differs is flagged for
   * staff. A website order that differs always throws OrderConflictError. A cancelled item, or a part
   * of one, is no such difference: it is cancelled here too, and the others go on.
   */
  async upsert(received: NormalisedOrder): Promise<{ orderId: string; created: boolean }> {
    const order = {
      ...received,
      buyerName: blankAsNull(received.buyerName),
      buyerEmail: blankAsNull(received.buyerEmail),
    };
    checkOrderNumbersFit(order);
    return this.db.runInTransaction(async (tx) => {
      const created = await insertOrder(tx, order);
      let stored = await lockOrder(tx, order);
      const orderId = stored.id;
      // An item that was cancelled stays so. Even a version too old to count otherwise can say it.
      const cancelled =
        created || stored.cancelledAt || order.paymentState === 'CANCELLED'
          ? null
          : await cancelContents(tx, this.clock, orderId, order);
      const isOld = !created && isStale(stored, order);
      if (isOld && !cancelled) return { orderId, created };

      const reasons: NewReason[] = [];
      const settled: AttentionReason[] = [];
      const openRefund = async (sentUnitIds: string[]) => {
        const open = await this.refunds.openForCancellation(tx, orderId, sentUnitIds);
        if (open.isCancellationOpen) reasons.push('CANCELLED_AFTER_PURCHASE');
        // The cancellation may have left only one choice.
        if (open.needsUnit) reasons.push('REFUND_NEEDS_UNIT');
        else settled.push('REFUND_NEEDS_UNIT');
      };
      if (cancelled) {
        await openRefund(cancelled.sentUnitIds);
        if (!cancelled.hasUnknownSku) settled.push('UNKNOWN_SKU');
        if (!(await hasFailedUnit(tx, orderId))) settled.push('PURCHASE_FAILED');
        if ((await readyUnits(tx, orderId)).length === 0) {
          settled.push('NO_BUYER_EMAIL', 'DELIVERY_FAILED');
        }
        if (!(await hasDelay(tx, orderId, await this.clock.now(tx)))) {
          settled.push('PURCHASE_DELAYED');
        }
      }
      let replaced = false;
      /** What was reported instead of the stored contents, if those stay. */
      let difference: unknown = null;
      /** Units that were waiting for a way to reach the buyer. */
      let ready: string[] = [];
      // A cancelled version only cancels, whatever else it says.
      if (!created && !isOld && order.paymentState !== 'CANCELLED') {
        if (hasNewAddress(stored, order)) {
          stored = await replaceAddress(tx, stored, order.buyerEmail!);
          settled.push('DELIVERY_FAILED');
          ready = await readyUnits(tx, orderId);
        }
        const compared = await compare(tx, stored, order);
        if (compared.differs && order.channel === 'WEBSITE') throw new OrderConflictError();
        replaced = (compared.differs || compared.isOutdated) && (await canReplace(tx, stored));
        if (replaced) await removeContents(tx, orderId, order);
        else if (await addMissingBuyer(tx, stored, order)) {
          settled.push('NO_BUYER_EMAIL');
          ready = await readyUnits(tx, orderId);
        }
        if (compared.differs && !replaced) {
          difference = compared.difference;
          reasons.push(raise('ORDER_CHANGED', difference));
        }
      }
      if (created || replaced) {
        const { unknown } = await insertItems(tx, orderId, order);
        if (unknown.length > 0) reasons.push(raise('UNKNOWN_SKU', unknown));
        await insertUnits(tx, orderId);
      }

      let purchaseIds: string[] = [];
      let moved = false;
      if (order.paymentState === 'PAID' && stored.cancelledAt) {
        reasons.push(raise('PAID_AFTER_CANCEL', order.paidAt));
      } else if (order.paymentState === 'PAID' && !stored.paidAt) {
        moved = true;
        await tx.order.update({
          where: { id: orderId },
          data: { paidAt: order.paidAt ?? new Date() },
        });
        if (order.channel !== 'WEBSITE') {
          await startSettlement(tx, orderId, await this.clock.now(tx));
        }
        // Staff decide if the stored contents aren't the ones paid for and couldn't be replaced, or
        // if the order may have been served without us.
        if (order.isLate) reasons.push(raise('FIRST_SEEN_LATE', order.paidAt));
        // Staff may have acknowledged this difference before the payment, when nothing was held.
        if (difference) reasons.push(raise('ORDER_CHANGED', ['held at payment', difference]));
        if (order.isLate || difference) await holdUnits(tx, orderId);
        else purchaseIds = await insertPurchases(tx, orderId, order);
      } else if (order.paymentState === 'CANCELLED' && !stored.cancelledAt) {
        moved = true;
        const now = await this.clock.now(tx);
        await tx.order.update({ where: { id: orderId }, data: { cancelledAt: now } });
        await noteCancellation(tx, orderId, now);
        const { sentUnitIds } = await cancelUnits(tx, orderId);
        await openRefund(sentUnitIds);
        // Every unit is cancelled or on hold now, so none is left to deliver.
        settled.push('NO_BUYER_EMAIL', 'DELIVERY_FAILED');
        if (!(await hasDelay(tx, orderId, now))) settled.push('PURCHASE_DELAYED');
      }

      const changed = created || replaced || moved || cancelled !== null;
      const events = ready.map(
        (entityId): OutboxEventInput => ({ type: 'esim.issued', entityId }),
      );
      if (changed) {
        events.push(
          ...purchaseIds.map(
            (entityId): OutboxEventInput => ({ type: 'purchase.requested', entityId }),
          ),
          { type: 'finance.stale', entityId: orderId },
        );
      }
      if (events.length > 0) await this.outbox.add(tx, events);
      if (changed || reasons.length > 0 || settled.length > 0) {
        // The new contents decide again whether a SKU is unknown.
        if (replaced) settled.push('UNKNOWN_SKU');
        await refreshOrderStatus(tx, orderId, { remove: settled, add: reasons });
      }
      // What was cancelled may have been all that the buyer still waited for.
      if (cancelled) await announceFulfilled(tx, this.outbox, orderId);
      return { orderId, created };
    });
  }
}

const blankAsNull = (value: string | null) => (value?.trim() ? value : null);

/** Whether the stored order has already moved past the state that `order` reports. */
const isStale = (stored: StoredOrder, { paymentState }: NormalisedOrder): boolean =>
  (paymentState === 'UNPAID' && (stored.paidAt !== null || stored.cancelledAt !== null)) ||
  (paymentState === 'CANCELLED' && stored.cancelledAt !== null);

/**
 * Before anything is saved: cut short, two orders could share a number. Leaves room for 999
 * attempts.
 */
function checkOrderNumbersFit(order: NormalisedOrder): void {
  const units = order.items.reduce((sum, item) => sum + orderedOf(item), 0);
  const longest = `${orderNoPrefix(order)}${units}-A999`;
  if (longest.length > MAX_CHANNEL_ORDER_NO) {
    throw new Error(
      `${order.channel} order ID is too long: its order numbers would have ${longest.length} ` +
        `characters, and the provider takes ${MAX_CHANNEL_ORDER_NO}`,
    );
  }
}

/** With what was cancelled since. */
const orderedOf = ({ quantity, cancelledQuantity = 0 }: NormalisedOrder['items'][number]) =>
  quantity + cancelledQuantity;

const grossOf = ({ items }: NormalisedOrder): string =>
  toText(
    items.reduce(
      (sum, item) => sum.plus(money(toText(item.unitPriceMyr)).times(item.quantity)),
      money('0'),
    ),
  );

/**
 * False if the order is already stored. If another transaction is storing it right now, this waits
 * for it to finish.
 */
async function insertOrder(tx: Tx, order: NormalisedOrder): Promise<boolean> {
  const inserted = await tx.$executeRaw`
    INSERT INTO "Order" (channel, "externalOrderId", "buyerName", "buyerEmail",
                         "buyerExternalId", "grossMyr", "usdMyrRate", "orderedAt")
    SELECT ${order.channel}::"Channel", ${order.externalOrderId}, ${order.buyerName},
           ${order.buyerEmail}, ${order.buyerExternalId ?? null}, ${grossOf(order)}::numeric,
           "usdMyrRate", ${order.orderedAt}::timestamptz
    FROM "PricingSetting" ORDER BY "effectiveFrom" DESC, id DESC LIMIT 1
    ON CONFLICT (channel, "externalOrderId") DO NOTHING`;
  return inserted === 1;
}

type StoredOrder = Pick<
  Order,
  | 'id'
  | 'buyerName'
  | 'buyerEmail'
  | 'buyerExternalId'
  | 'orderedAt'
  | 'paidAt'
  | 'cancelledAt'
  | 'attentionReason'
>;

async function lockOrder(tx: Tx, order: NormalisedOrder): Promise<StoredOrder> {
  const [stored] = await tx.$queryRaw<StoredOrder[]>`
    SELECT id, "buyerName", "buyerEmail", "buyerExternalId", "orderedAt", "paidAt", "cancelledAt",
           "attentionReason"
    FROM "Order"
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
): Promise<{ unknown: [lineId: string, sku: string][] }> {
  const rows = await tx.$queryRaw<
    { productId: string | null; externalLineId: string; sku: string }[]
  >`
    INSERT INTO "OrderItem" ("orderId", "externalLineId", sku, "variationId", "productId",
                             "titleSnapshot", "unitPriceMyr", "priceIsEstimate", quantity,
                             "cancelledQuantity")
    SELECT ${orderId}::uuid, i.line_id, i.sku, v.id, v."productId",
           COALESCE(NULLIF(i.title, ''), l.title || ', ' || o1.label || ', ' || o2.label, i.sku),
           i.price::numeric, i.is_estimate, i.quantity, i.cancelled
    FROM unnest(
      ${items.map((item) => item.externalLineId)}::text[],
      ${items.map((item) => item.sku)}::text[],
      ${items.map((item) => item.title)}::text[],
      ${items.map((item) => toText(item.unitPriceMyr))}::text[],
      ${items.map((item) => item.priceIsEstimate ?? false)}::boolean[],
      ${items.map(orderedOf)}::int[],
      ${items.map((item) => item.cancelledQuantity ?? 0)}::int[]
    ) AS i(line_id, sku, title, price, is_estimate, quantity, cancelled)
    LEFT JOIN "ListingVariation" v ON v.sku = i.sku AND v.channel = ${channel}::"Channel"
    LEFT JOIN "Listing" l ON l.id = v."listingId"
    LEFT JOIN "ListingOption" o1 ON o1.id = v."option1Id"
    LEFT JOIN "ListingOption" o2 ON o2.id = v."option2Id"
    RETURNING "productId", "externalLineId", sku`;
  return {
    unknown: rows
      .filter((row) => row.productId === null)
      .map((row): [string, string] => [row.externalLineId, row.sku])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  };
}

/** Nothing more happens to these units. */
const FINISHED: UnitStatus[] = ['DELIVERED', 'CANCELLED', 'REFUNDED'];

/** From now on they wait for staff, also if a refund had put them on hold and releases them. */
async function holdUnits(tx: Tx, orderId: string): Promise<void> {
  const units = await lockOrderUnits(tx, orderId);
  const open = units.filter((unit) => !FINISHED.includes(unit.status));
  await tx.esimUnit.updateMany({
    where: { id: { in: open.map((unit) => unit.id) } },
    data: { deliveryHold: true },
  });
  await tx.refundLine.updateMany({
    where: { refund: { orderId }, active: true },
    data: { heldUnitIds: [] },
  });
}

/**
 * Cancels what the provider hasn't been asked for, and holds back the rest, delivered or not, so
 * that the order page stops showing it.
 * A worker claims a unit before it sends the purchase, so only a unit still PENDING is safe to
 * cancel. With `itemIds`, only the units of those items. `sentUnitIds` are those that the provider
 * was asked for.
 */
async function cancelUnits(
  tx: Tx,
  orderId: string,
  itemIds?: Set<string>,
): Promise<{ sentUnitIds: string[] }> {
  const all = await lockOrderUnits(tx, orderId);
  // What was cancelled before is settled already.
  const units = all.filter(
    (unit) => unit.status !== 'CANCELLED' && (!itemIds || itemIds.has(unit.orderItemId)),
  );
  const unitIds = new Set(units.map((unit) => unit.id));
  const purchases = (await lockOrderPurchases(tx, orderId)).filter(({ unitId }) =>
    unitIds.has(unitId),
  );
  const sent = purchases.filter(({ status }) => status !== 'CREATED' && status !== 'CANCELLED');
  const boughtUnits = new Set(
    sent.filter(({ status }) => status !== 'FAILED').map((purchase) => purchase.unitId),
  );
  const cancel = units.filter(({ id, status }) => status === 'PENDING' && !boughtUnits.has(id));
  const cancelIds = cancel.map((unit) => unit.id);
  const hold = units.filter((unit) => !cancel.includes(unit) && unit.status !== 'REFUNDED');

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
  const sentUnitIds = new Set([...sent.map(({ unitId }) => unitId), ...hold.map(({ id }) => id)]);
  return { sentUnitIds: [...sentUnitIds] };
}

/**
 * How many units of a stored item were cancelled since. None if the version is older than what we
 * know, or if it lists fewer units without saying that they were cancelled.
 */
function newlyCancelled(
  stored: Pick<OrderItem, 'sku' | 'quantity' | 'cancelledQuantity'>,
  { sku, quantity, cancelledQuantity = 0 }: NormalisedOrder['items'][number],
): number {
  if (stored.sku !== sku) return 0;
  const isGone = stored.quantity - stored.cancelledQuantity - quantity;
  return Math.max(Math.min(isGone, cancelledQuantity - stored.cancelledQuantity), 0);
}

/**
 * Cancels items of a stored order as `order` reports it, whole or in part, and takes them out of its
 * total. Null if there is nothing new in it: staff may have settled an item since, and a repeat must
 * not undo that. Of an item that goes on, it only notes how many units are cancelled: which of them
 * end is for `RefundService.openForCancellation`, as that depends on the order's refunds.
 */
async function cancelContents(
  tx: Tx,
  clock: Clock,
  orderId: string,
  { items: received, cancelledLineIds = [] }: NormalisedOrder,
): Promise<{ sentUnitIds: string[]; hasUnknownSku: boolean } | null> {
  const partly = new Map(
    received.filter((item) => item.cancelledQuantity).map((item) => [item.externalLineId, item]),
  );
  if (cancelledLineIds.length === 0 && partly.size === 0) return null;
  const items = await tx.orderItem.findMany({
    where: {
      orderId,
      externalLineId: { in: [...cancelledLineIds, ...partly.keys()] },
      cancelledAt: null,
    },
    select: { id: true, externalLineId: true, sku: true, quantity: true, cancelledQuantity: true },
  });
  const ids = items
    .filter(({ externalLineId }) => cancelledLineIds.includes(externalLineId))
    .map(({ id }) => id);
  const parts = items.flatMap((item) => {
    const now = partly.get(item.externalLineId);
    const more = now ? newlyCancelled(item, now) : 0;
    return more > 0 ? [{ id: item.id, cancelledQuantity: item.cancelledQuantity + more }] : [];
  });
  if (ids.length === 0 && parts.length === 0) return null;
  // Also without a whole item: it locks the units and purchases before anything is written.
  const { sentUnitIds } = await cancelUnits(tx, orderId, new Set(ids));
  const now = await clock.now(tx);
  await tx.orderItem.updateMany({ where: { id: { in: ids } }, data: { cancelledAt: now } });
  await tx.$executeRaw`
    UPDATE "OrderItem" i SET "cancelledQuantity" = new.cancelled, "updatedAt" = now()
    FROM unnest(
      ${parts.map(({ id }) => id)}::uuid[],
      ${parts.map(({ cancelledQuantity }) => cancelledQuantity)}::int[]
    ) AS new(id, cancelled)
    WHERE i.id = new.id`;
  // An item keeps no time of a cancelled part, and the buyer gets money back for that.
  if (parts.length > 0) await noteRefund(tx, orderId, now);
  else await noteCancellation(tx, orderId, now);
  const [{ hasUnknownSku }] = await tx.$queryRaw<[{ hasUnknownSku: boolean }]>`
    UPDATE "Order" o SET "grossMyr" = left_over.gross, "updatedAt" = now()
    FROM (
      SELECT COALESCE(sum("unitPriceMyr" * (quantity - "cancelledQuantity")), 0) AS gross,
             COALESCE(bool_or("productId" IS NULL), false) AS "hasUnknownSku"
      FROM "OrderItem" WHERE "orderId" = ${orderId}::uuid AND "cancelledAt" IS NULL
    ) left_over
    WHERE o.id = ${orderId}::uuid
    RETURNING left_over."hasUnknownSku"`;
  return { sentUnitIds, hasUnknownSku };
}

interface StoredItem {
  externalLineId: string;
  sku: string;
  unitPriceMyr: string;
  quantity: number;
  cancelledQuantity: number;
  priceIsEstimate: boolean;
  isCancelled: boolean;
  /** The SKU was unknown when it was stored, and is on the channel now. */
  isNewlyKnown: boolean;
}

/**
 * Compares what a repeat sells, and to whom, with the stored order. Titles don't count, and neither
 * do cancelled items or units: an older version may still list them. `isOutdated`: we know more about the
 * same items now than when they were stored. `difference`: all that can differ, as it was received.
 */
async function compare(
  tx: Tx,
  stored: StoredOrder,
  order: NormalisedOrder,
): Promise<{ differs: boolean; isOutdated: boolean; difference: unknown }> {
  const storedItems = await tx.$queryRaw<StoredItem[]>`
    SELECT i."externalLineId", i.sku, i."unitPriceMyr"::text, i.quantity,
           i."cancelledQuantity", i."priceIsEstimate", i."cancelledAt" IS NOT NULL AS "isCancelled",
           i."productId" IS NULL AND EXISTS (
             SELECT 1 FROM "ListingVariation" v
             WHERE v.sku = i.sku AND v.channel = ${order.channel}::"Channel"
           ) AS "isNewlyKnown"
    FROM "OrderItem" i WHERE i."orderId" = ${stored.id}::uuid`;
  const byLine = new Map(storedItems.map((item) => [item.externalLineId, item]));
  const cancelled = new Set([
    ...(order.cancelledLineIds ?? []),
    ...storedItems.filter((item) => item.isCancelled).map((item) => item.externalLineId),
  ]);
  const isOpen = (item: { externalLineId: string }) => !cancelled.has(item.externalLineId);
  const items = storedItems.filter(isOpen);
  const received = order.items.filter(isOpen);
  const sameItems =
    items.length === received.length &&
    received.every((item) => {
      const before = byLine.get(item.externalLineId);
      return (
        before !== undefined &&
        before.sku === item.sku &&
        // The second is for an item that was stored before we knew of cancelled units.
        (before.quantity === orderedOf(item) ||
          before.quantity - before.cancelledQuantity === item.quantity) &&
        before.unitPriceMyr === toText(item.unitPriceMyr)
      );
    });
  return {
    differs: !sameItems || !isSameBuyer(stored, order),
    difference: [
      received
        .map((item) => [item.externalLineId, item.sku, orderedOf(item), toText(item.unitPriceMyr)])
        .sort(([a], [b]) => (a! < b! ? -1 : 1)),
      // Marketplaces may hide these in one version and not in the next, which is no change.
      order.buyerName ?? stored.buyerName,
      order.buyerEmail ?? stored.buyerEmail,
    ],
    isOutdated:
      items.some((item) => item.isNewlyKnown) ||
      received.some(
        ({ externalLineId, priceIsEstimate = false }) =>
          byLine.get(externalLineId)?.priceIsEstimate !== priceIsEstimate,
      ),
  };
}

function isSameBuyer(stored: StoredOrder, order: NormalisedOrder): boolean {
  if (order.channel !== 'WEBSITE') {
    // Marketplaces leave out details they hide, and may send them later. Neither is a change.
    const isSame = (before: string | null, now: string | null) =>
      before === null || now === null || before === now;
    return (
      isSame(stored.buyerName, order.buyerName) && isSame(stored.buyerEmail, order.buyerEmail)
    );
  }
  // The website sends the same request again, so all of it has to match.
  return (
    order.buyerName === stored.buyerName &&
    order.buyerEmail === stored.buyerEmail &&
    order.orderedAt.getTime() === stored.orderedAt.getTime() &&
    order.paidAt?.getTime() === stored.paidAt?.getTime()
  );
}

/**
 * Fills in buyer details that the stored order doesn't have yet. True if there is now a way to
 * reach the buyer that wasn't there: an email address, or without one the marketplace's chat.
 */
async function addMissingBuyer(
  tx: Tx,
  stored: StoredOrder,
  order: NormalisedOrder,
): Promise<boolean> {
  const buyerName = stored.buyerName ?? order.buyerName;
  const buyerEmail = stored.buyerEmail ?? order.buyerEmail;
  const buyerExternalId = stored.buyerExternalId ?? order.buyerExternalId ?? null;
  const hasNewEmail = buyerEmail !== stored.buyerEmail;
  const hasNewId = buyerExternalId !== stored.buyerExternalId;
  const isComplete = buyerName === stored.buyerName && !hasNewEmail && !hasNewId;
  if (stored.cancelledAt || isComplete) return false;
  await tx.order.update({
    where: { id: stored.id },
    data: { buyerName, buyerEmail, buyerExternalId },
  });
  return hasNewEmail || (hasNewId && buyerEmail === null);
}

/**
 * A marketplace gives another address for an order whose email couldn't be sent. Any other new
 * address is a changed order. The website can't change one: its repeats have to match.
 */
function hasNewAddress(stored: StoredOrder, { channel, buyerEmail }: NormalisedOrder): boolean {
  return (
    channel !== 'WEBSITE' &&
    stored.cancelledAt === null &&
    buyerEmail !== null &&
    buyerEmail !== stored.buyerEmail &&
    reasonsOf(stored.attentionReason).includes('DELIVERY_FAILED')
  );
}

/**
 * Saves the new address, also in place of one that staff gave, as that failed too. The tries at the
 * old one no longer count towards giving up.
 */
async function replaceAddress(tx: Tx, stored: StoredOrder, buyerEmail: string): Promise<StoredOrder> {
  await tx.order.update({ where: { id: stored.id }, data: { buyerEmail, correctedEmail: null } });
  await forgetFailedTries(tx, [stored.id]);
  return { ...stored, buyerEmail };
}

const hasFailedUnit = async (tx: Tx, orderId: string): Promise<boolean> =>
  (await tx.esimUnit.count({ where: { orderItem: { orderId }, status: 'FAILED' } })) > 0;

/** Issued units that may be delivered. The caller has locked the order. */
async function readyUnits(tx: Tx, orderId: string): Promise<string[]> {
  const units = await tx.esimUnit.findMany({
    where: { orderItem: { orderId }, status: 'ISSUED', deliveryHold: false },
    select: { id: true },
  });
  return units.map(({ id }) => id);
}

/**
 * Only while no money has moved. A paid order stays as it is even if nothing could be bought for
 * it, so that a late unpaid version can't undo the paid one.
 */
async function canReplace(tx: Tx, stored: StoredOrder): Promise<boolean> {
  if (stored.paidAt || stored.cancelledAt) return false;
  const [row] = await tx.$queryRaw<[{ moneyMoved: boolean }]>`
    SELECT EXISTS (SELECT 1 FROM "Refund" WHERE "orderId" = ${stored.id}::uuid)
        OR EXISTS (
          SELECT 1 FROM "EsimPurchase" p
          JOIN "EsimUnit" u ON u.id = p."unitId" JOIN "OrderItem" i ON i.id = u."orderItemId"
          WHERE i."orderId" = ${stored.id}::uuid
        ) AS "moneyMoved"`;
  return !row.moneyMoved;
}

/**
 * Makes room for the items of `order`, and takes over its buyer and total. What a marketplace says
 * it paid stays, on the order instead of the item. The caller has locked the order.
 */
async function removeContents(tx: Tx, orderId: string, order: NormalisedOrder): Promise<void> {
  const units = await lockOrderUnits(tx, orderId);
  await tx.$executeRaw`
    DELETE FROM "OrderItemFinance" WHERE id IN (
      SELECT id FROM "OrderItemFinance" WHERE "orderId" = ${orderId}::uuid ORDER BY id FOR UPDATE)`;
  await tx.$executeRaw`
    UPDATE "SettlementEntry" SET "orderItemId" = NULL, "updatedAt" = now() WHERE id IN (
      SELECT id FROM "SettlementEntry"
      WHERE "orderId" = ${orderId}::uuid AND "orderItemId" IS NOT NULL ORDER BY id FOR UPDATE)`;
  await tx.$executeRaw`
    DELETE FROM "EsimUnit" WHERE id = ANY(${units.map((unit) => unit.id)}::uuid[])`;
  await tx.$executeRaw`
    DELETE FROM "OrderItem" WHERE id IN (
      SELECT id FROM "OrderItem" WHERE "orderId" = ${orderId}::uuid ORDER BY id FOR UPDATE)`;
  await tx.$executeRaw`
    UPDATE "Order" SET "grossMyr" = ${grossOf(order)}::numeric,
      "buyerName" = COALESCE(${order.buyerName}, "buyerName"),
      "buyerEmail" = COALESCE(${order.buyerEmail}, "buyerEmail"),
      "buyerExternalId" = COALESCE(${order.buyerExternalId ?? null}, "buyerExternalId"),
      "updatedAt" = now()
    WHERE id = ${orderId}::uuid`;
}
