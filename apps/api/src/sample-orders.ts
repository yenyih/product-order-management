// Orders of the past weeks, for a database that has none, so that there is something to look at: one
// without a refund and one for each kind of refund, on every channel. The marketplaces' mocks know
// the same orders. Some are just old enough for the marketplace's figure to count as final. That is
// not written here: the worker reads the figure and works out every profit, as for any other order.
import { type Channel, type Decimal, money, toText } from '@esim/domain';
import { CHANNEL_PREFIX } from './channel-prefix.js';
import type { PrismaService } from './db/prisma.service.js';
import type { Tx } from './db/transaction.js';
import { DAY_MS, POSTED_WITHIN_MS, SAME_TOTAL_FOR_MS } from './finance/settlement-rules.js';
import { deriveOrderStatus } from './orders/order-status.js';
import { OutboxService } from './outbox/outbox.service.js';

/** In data/sample-orders.json, which the mocks read too. */
export interface SampleOrder {
  channel: Channel;
  id: string;
  daysAgo: number;
  productCode: string;
  quantity: number;
  refund?: {
    id: string;
    daysAgo: number;
    units: number;
    usage: 'NOT_ACTIVATED' | 'USED';
    /** The full price if it isn't there. */
    buyerMyr?: string;
    /** Null while staff still have to record it. */
    creditUsd: string | null;
  };
}

const HOUR_MS = 60 * 60_000;

/** Adds them all, or nothing if there is any order. */
export async function seedSampleOrders(db: PrismaService, samples: SampleOrder[]): Promise<void> {
  await db.runInTransaction(async (tx) => {
    if (await tx.order.findFirst({ select: { id: true } })) return;
    const orders = await withListings(tx, samples);
    const orderIds = await addOrders(tx, orders);
    const units = await addUnits(tx, orders, orderIds);
    await addRefunds(tx, orders, orderIds, units);
    await addSettlements(tx, orders, orderIds);
    await new OutboxService().add(
      tx,
      [...orderIds.values()].map((entityId) => ({ type: 'finance.stale' as const, entityId })),
    );
  });
}

interface Listed extends SampleOrder {
  sku: string;
  variationId: string;
  productId: string;
  title: string;
  price: Decimal;
  costUsd: Decimal;
  orderedAt: Date;
  refundedAt: Date | null;
}
interface Unit {
  id: string;
  itemId: string;
  isRefunded: boolean;
}

async function withListings(tx: Tx, samples: SampleOrder[]): Promise<Listed[]> {
  const skuOf = ({ channel, productCode }: SampleOrder) => `${CHANNEL_PREFIX[channel]}-${productCode}`;
  const variations = await tx.listingVariation.findMany({
    where: { sku: { in: samples.map(skuOf) } },
    select: {
      id: true,
      sku: true,
      productId: true,
      lastPushedPriceMyr: true,
      listing: { select: { title: true } },
      product: { select: { netPriceUsd: true } },
    },
  });
  const bySku = new Map(variations.map((variation) => [variation.sku, variation]));
  const now = Date.now();
  const ago = (days: number) => new Date(now - days * DAY_MS);
  return samples.map((sample) => {
    const variation = bySku.get(skuOf(sample));
    if (!variation) throw new Error(`Sample order ${sample.id}: ${skuOf(sample)} isn't listed`);
    return {
      ...sample,
      sku: variation.sku,
      variationId: variation.id,
      productId: variation.productId,
      title: variation.listing.title,
      price: money(variation.lastPushedPriceMyr!),
      costUsd: money(variation.product.netPriceUsd),
      orderedAt: ago(sample.daysAgo),
      refundedAt: sample.refund ? ago(sample.refund.daysAgo) : null,
    };
  });
}

/** Lazada has a line for each unit, the others one for all. */
const linesOf = ({ channel, id, quantity }: SampleOrder) =>
  channel === 'LAZADA'
    ? Array.from({ length: quantity }, (_, index) => ({ lineId: `${id}${index + 1}`, quantity: 1 }))
    : [{ lineId: '1', quantity }];

/** Our id of each order, by the channel's. */
async function addOrders(tx: Tx, orders: Listed[]): Promise<Map<string, string>> {
  const pricing = await tx.pricingSetting.findFirstOrThrow({
    orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
    select: { usdMyrRate: true },
  });
  const added = await tx.order.createManyAndReturn({
    data: orders.map(({ channel, id, quantity, price, orderedAt, refund }) => ({
      channel,
      externalOrderId: id,
      status: deriveOrderStatus(
        Array.from({ length: quantity }, (_, index) =>
          index < (refund?.units ?? 0) ? ('REFUNDED' as const) : ('DELIVERED' as const),
        ),
        'PAID',
        null,
      ),
      buyerName: 'Sample Buyer',
      buyerEmail: channel === 'SHOPEE' ? null : 'buyer@example.com',
      grossMyr: toText(price.times(quantity)),
      usdMyrRate: pricing.usdMyrRate,
      orderedAt,
      paidAt: orderedAt,
      channelConfirmedAt: channel === 'WEBSITE' ? null : orderedAt,
    })),
    select: { id: true, externalOrderId: true },
  });
  return new Map(added.map(({ id, externalOrderId }) => [externalOrderId, id]));
}

/** With their purchases and deliveries. The first units of an order are the refunded ones. */
async function addUnits(
  tx: Tx,
  orders: Listed[],
  orderIds: Map<string, string>,
): Promise<Map<string, Unit[]>> {
  const items = await tx.orderItem.createManyAndReturn({
    data: orders.flatMap((order) =>
      linesOf(order).map(({ lineId, quantity }) => ({
        orderId: orderIds.get(order.id)!,
        externalLineId: lineId,
        sku: order.sku,
        variationId: order.variationId,
        productId: order.productId,
        titleSnapshot: order.title,
        unitPriceMyr: toText(order.price),
        quantity,
      })),
    ),
    select: { id: true, orderId: true, externalLineId: true },
  });
  const itemIds = new Map(items.map((item) => [`${item.orderId} ${item.externalLineId}`, item.id]));
  const wanted = orders.flatMap((order) =>
    linesOf(order)
      .flatMap(({ lineId, quantity }) =>
        Array.from({ length: quantity }, (_, index) => ({
          itemId: itemIds.get(`${orderIds.get(order.id)!} ${lineId}`)!,
          unitIndex: index + 1,
        })),
      )
      .map((unit, index) => ({ ...unit, order, isRefunded: index < (order.refund?.units ?? 0) })),
  );
  const added = await tx.esimUnit.createManyAndReturn({
    data: wanted.map(({ itemId, unitIndex, order, isRefunded }) => ({
      orderItemId: itemId,
      unitIndex,
      status: isRefunded ? ('REFUNDED' as const) : ('DELIVERED' as const),
      deliveredAt: order.orderedAt,
      deliveryHold: isRefunded,
    })),
    select: { id: true, orderItemId: true, unitIndex: true },
  });
  const unitIds = new Map(added.map((unit) => [`${unit.orderItemId} ${unit.unitIndex}`, unit.id]));
  const units = wanted.map(({ itemId, unitIndex, ...rest }) => ({
    ...rest,
    itemId,
    id: unitIds.get(`${itemId} ${unitIndex}`)!,
  }));
  await tx.esimPurchase.createMany({
    data: units.map(({ id: unitId, order }, index) => {
      const number = String(index + 1).padStart(4, '0');
      return {
        unitId,
        idempotencyKey: `sample-${number}`,
        channelOrderNo: `${CHANNEL_PREFIX[order.channel]}-SAMPLE-${number}-A1`,
        status: 'SUCCEEDED' as const,
        costUsd: toText(order.costUsd),
        providerOrderNo: `SAMPLE${number}`,
        iccid: `899900000000000${number}`,
        qrCode: `LPA:1$sample.example.com$SAMPLE-${number}`,
        sendCount: 1,
        submittedAt: order.orderedAt,
        lastSentAt: order.orderedAt,
        resolvedAt: order.orderedAt,
      };
    }),
  });
  await tx.deliveryAttempt.createMany({
    data: units.map(({ id: unitId, order }) => ({
      unitId,
      medium: order.channel === 'SHOPEE' ? ('CHAT' as const) : ('EMAIL' as const),
      status: 'SENT' as const,
      sentAt: order.orderedAt,
    })),
  });
  return new Map(orders.map((order) => [order.id, units.filter((unit) => unit.order === order)]));
}

const refundOf = ({ refund, price }: Listed): Decimal =>
  refund ? money(refund.buyerMyr ?? price.times(refund.units)) : money('0');

/** The provider can end only an eSIM in use, and only on some cards. Its mock allows it for K7. */
function terminationOf(productCode: string, usage: 'NOT_ACTIVATED' | 'USED'): string {
  if (usage !== 'USED') return 'NOT_USED';
  return productCode.includes('-K7-') ? 'DONE' : 'NOT_SUPPORTED';
}

async function addRefunds(
  tx: Tx,
  orders: Listed[],
  orderIds: Map<string, string>,
  units: Map<string, Unit[]>,
): Promise<void> {
  const refunded = orders.flatMap((order) => (order.refund ? [{ ...order, refund: order.refund }] : []));
  // Who decided about those of the website, and recorded what the provider credited.
  const admin = await tx.user.findFirst({ where: { role: 'ADMIN' }, select: { id: true } });
  const added = await tx.refund.createManyAndReturn({
    data: refunded.map(({ id, channel, refund, refundedAt }) => ({
      orderId: orderIds.get(id)!,
      channel,
      ...(channel === 'WEBSITE'
        ? {
            requestKey: refund.id,
            decidedById: admin?.id,
            ...(admin && { buyerRefundedById: admin.id, paymentReference: `PAY-${refund.id}` }),
          }
        : { externalRefundId: refund.id, reportedAt: refundedAt }),
      status: refund.creditUsd === null ? ('BUYER_REFUNDED' as const) : ('CLOSED' as const),
      reason: refund.usage === 'USED' ? 'Too slow' : 'Trip cancelled',
      requestedAt: refundedAt!,
      decidedAt: refundedAt,
      buyerRefundedAt: refundedAt,
    })),
    select: { id: true, orderId: true },
  });
  const refundIds = new Map(added.map(({ id, orderId }) => [orderId, id]));
  await tx.refundLine.createMany({
    data: refunded.flatMap((order) => {
      const { refund, refundedAt } = order;
      const orderId = orderIds.get(order.id)!;
      return units
        .get(order.id)!
        .filter(({ isRefunded }) => isRefunded)
        .map(({ id: unitId, itemId }) => ({
          refundId: refundIds.get(orderId)!,
          orderId,
          orderItemId: itemId,
          unitId,
          appliedAt: refundedAt,
          usageAtRequest: refund.usage,
          usageCheckedAt: refundedAt,
          buyerRefundMyr: toText(refundOf(order).dividedBy(refund.units)),
          providerCreditUsd: refund.creditUsd,
          creditStatus: refund.creditUsd === null ? ('PENDING' as const) : ('RECORDED' as const),
          creditRecordedById: refund.creditUsd === null ? null : admin?.id,
          terminationResult: terminationOf(order.productCode, refund.usage),
        }));
    }),
  });
}

/** Due now, or once the marketplace has had its 14 days to post the refund. */
async function addSettlements(
  tx: Tx,
  orders: Listed[],
  orderIds: Map<string, string>,
): Promise<void> {
  const sold = orders.filter(({ channel }) => channel !== 'WEBSITE');
  // Lazada's figure has to stay the same for a day, so it was read once more than a day ago.
  const firstReadAt = new Date(Date.now() - SAME_TOTAL_FOR_MS - HOUR_MS);
  await tx.orderSettlement.createMany({
    data: sold.map(({ id, channel, orderedAt, refundedAt }) => ({
      orderId: orderIds.get(id)!,
      refundedAt,
      nextReadAt: refundedAt ? new Date(refundedAt.getTime() + POSTED_WITHIN_MS) : orderedAt,
      ...(channel === 'LAZADA' && { readAt: firstReadAt, sameTotalSince: firstReadAt }),
    })),
  });
  // What that first read brought: one amount for the order. The next read puts Lazada's own list here.
  await tx.settlementEntry.createMany({
    data: sold
      .filter(({ channel }) => channel === 'LAZADA')
      .map((order) => ({
        orderId: orderIds.get(order.id)!,
        source: 'LAZADA' as const,
        externalId: `${order.id}-first`,
        type: 'Total of the first read',
        amountMyr: toText(
          order.price
            .minus(order.price.times('0.1').toDecimalPlaces(2, 4))
            .times(order.quantity)
            .minus(refundOf(order)),
        ),
        occurredAt: order.orderedAt,
        fetchedAt: firstReadAt,
      })),
  });
}
