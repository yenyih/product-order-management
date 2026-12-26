import { computeOrderFinance, type Decimal, type DecimalLike, isSettled, money, toText } from '@esim/domain';
import { Injectable, Module } from '@nestjs/common';
import { Clock, ClockModule } from '../clock.js';
import { marketplaceGoLiveAt } from '../config.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { AttentionFact, Prisma, Refund } from '../generated/prisma/client.js';
import { reasonsOf } from '../orders/order-status.js';
import { isForCancellation, isPaid } from '../refunds/refund-rules.js';
import {
  type FinanceOrder,
  financeInputOf,
  openReasonsOf,
  settlementInputOf,
  unitCountsOf,
  unresolvedOf,
} from './finance-rules.js';
import { firstReadAt, latest, postedBy, settledOrderOf } from './settlement-rules.js';

const amountOf = (value: DecimalLike | null): Decimal | null => value && money(value);

/** An order with what the calculation takes from the settings. */
type PricedOrder = FinanceOrder & { usdMyrRate: Decimal; feePct: Decimal };
type NewSettlement = Prisma.OrderSettlementCreateManyInput;

/** Calculates what each item of an order earns us, and saves it for the reports. */
@Injectable()
export class FinanceService {
  private readonly goLiveAt = marketplaceGoLiveAt();

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
  ) {}

  /**
   * Works out the profit again from what is stored now, in a fixed number of statements. An order
   * that isn't paid has none. Whatever changes an order's money locks it first, and so does this: of
   * two runs, the later one sees all that the earlier one saw. Inside another transaction, it is
   * saved with that or not at all. A paid order whose settlement no one has started gets one.
   */
  recompute(orderIds: string[]): Promise<void> {
    return this.db.runInTransaction(async (tx) => {
      await lockOrders(tx, orderIds);
      await markHandled(tx, orderIds);
      const now = await this.clock.now(tx);
      const { orders, missing } = await readOrders(tx, orderIds, this.goLiveAt, now);
      if (missing.length > 0) await tx.orderSettlement.createMany({ data: missing });
      const rows = orders.flatMap(financeRowsOf);
      const itemIds = rows.map(({ orderItemId }) => orderItemId);
      await tx.orderItemFinance.deleteMany({
        where: { orderId: { in: orderIds }, orderItemId: { notIn: itemIds } },
      });
      if (rows.length > 0) await saveRows(tx, rows, now);
    });
  }
}

/**
 * Marks the events that this run takes care of, before it reads anything else: an event can be seen
 * only together with its change, so whatever is marked is also read. Doesn't wait for the relay,
 * which locks events in its own order. One that is left out only causes another run.
 */
async function markHandled(tx: Tx, orderIds: string[]): Promise<void> {
  await tx.$executeRaw`
    UPDATE "OutboxEvent" SET "handledAt" = now(), "updatedAt" = now() WHERE id IN (
      SELECT id FROM "OutboxEvent"
      WHERE type = 'finance.stale' AND "handledAt" IS NULL AND "entityId" = ANY(${orderIds}::text[])
      ORDER BY id FOR UPDATE SKIP LOCKED)`;
}

/**
 * Reads the paid ones of these orders, one statement after another. `missing` are the settlements
 * that they should have and don't. The orders come with those already.
 */
async function readOrders(
  tx: Tx,
  orderIds: string[],
  goLiveAt: Date,
  now: Date,
): Promise<{ orders: PricedOrder[]; missing: NewSettlement[] }> {
  const orders = await tx.order.findMany({
    where: { id: { in: orderIds }, paidAt: { not: null } },
    select: {
      id: true,
      channel: true,
      usdMyrRate: true,
      orderedAt: true,
      cancelledAt: true,
      attentionReason: true,
    },
  });
  if (orders.length === 0) return { orders: [], missing: [] };
  const orderId = { in: orders.map(({ id }) => id) };
  const fees = await tx.channelConfig.findMany({
    select: { channel: true, estimatedFeePct: true },
  });
  const items = await tx.orderItem.findMany({
    where: { orderId },
    select: {
      id: true,
      orderId: true,
      productId: true,
      unitPriceMyr: true,
      quantity: true,
      cancelledQuantity: true,
      cancelledAt: true,
      product: { select: { netPriceUsd: true } },
    },
    // Whoever takes the leftover sen of a split is always the same.
    orderBy: { externalLineId: 'asc' },
  });
  const units = await tx.esimUnit.findMany({
    where: { orderItemId: { in: items.map(({ id }) => id) } },
    select: { id: true, orderItemId: true, status: true },
  });
  const purchases = await tx.esimPurchase.findMany({
    where: { unitId: { in: units.map(({ id }) => id) } },
    select: {
      id: true,
      unitId: true,
      status: true,
      costUsd: true,
      providerCreditUsd: true,
      boughtLateAt: true,
      failureDisprovedAt: true,
    },
  });
  const refunds = await tx.refund.findMany({
    where: { orderId },
    select: {
      id: true,
      orderId: true,
      status: true,
      externalRefundId: true,
      requestKey: true,
      buyerRefundedAt: true,
      reportedAt: true,
    },
  });
  const lines = await tx.refundLine.findMany({
    where: { refundId: { in: refunds.map(({ id }) => id) }, active: true },
    select: {
      refundId: true,
      orderItemId: true,
      unitId: true,
      appliedAt: true,
      buyerRefundMyr: true,
      providerCreditUsd: true,
      creditStatus: true,
    },
  });
  const facts = await tx.attentionFact.findMany({
    where: { orderId, code: { in: ['SURPLUS_ESIM', 'BOUGHT_FOR_ENDED_UNIT', 'REFUND_CONFLICT'] } },
    select: { orderId: true, code: true, facts: true, acknowledgedAt: true },
  });
  const settlements = await tx.orderSettlement.findMany({
    where: { orderId },
    select: { orderId: true, readAt: true, nextReadAt: true, isFinal: true, refundedAt: true },
  });
  const entries = await tx.settlementEntry.findMany({
    where: { orderId },
    select: { orderId: true, orderItemId: true, amountMyr: true },
  });

  const feeOf = new Map(fees.map((fee) => [fee.channel, money(fee.estimatedFeePct)]));
  const refundOf = new Map(refunds.map((refund) => [refund.id, refund]));
  const itemsOf = groupBy(items, (item) => item.orderId);
  const unitsOf = groupBy(units, (unit) => unit.orderItemId);
  const purchasesOf = groupBy(purchases, (purchase) => purchase.unitId);
  const linesOf = groupBy(lines, (line) => line.orderItemId);
  const refundsOf = groupBy(refunds, (refund) => refund.orderId);
  const factsOf = groupBy(facts, (fact) => fact.orderId);
  const entriesOf = groupBy(entries, (entry) => entry.orderId);
  const settlementOf = new Map(settlements.map((each) => [each.orderId, each]));
  const missing: NewSettlement[] = [];
  const priced = orders.map((order) => {
    const { id, channel, usdMyrRate, orderedAt, cancelledAt } = order;
    const feePct = feeOf.get(channel);
    if (!feePct) throw new Error(`No settings for the channel ${channel}`);
    const isBeforeGoLive = channel !== 'WEBSITE' && orderedAt < goLiveAt;
    const stored = settlementOf.get(id);
    const refundedAt = stored
      ? stored.refundedAt
      : lastPaidBack(refundsOf(id), itemsOf(id).flatMap((item) => linesOf(item.id)), factsOf(id));
    const about = settledOrderOf({ ...order, items: itemsOf(id) }, refundedAt);
    let settlement = stored ?? null;
    if (!stored && channel !== 'WEBSITE' && !isBeforeGoLive) {
      settlement = {
        orderId: id,
        readAt: null,
        nextReadAt: firstReadAt(about, now),
        isFinal: false,
        refundedAt,
      };
      missing.push(settlement);
    }
    return {
      id,
      channel,
      usdMyrRate: money(usdMyrRate),
      feePct,
      items: itemsOf(id).map((item) => ({
        id: item.id,
        productId: item.productId,
        productCostUsd: amountOf(item.product?.netPriceUsd ?? null),
        unitPriceMyr: money(item.unitPriceMyr),
        quantity: item.quantity,
        cancelledQuantity: item.cancelledQuantity,
        isCancelled: (cancelledAt ?? item.cancelledAt) !== null,
        units: unitsOf(item.id).map((unit) => ({
          id: unit.id,
          status: unit.status,
          purchases: purchasesOf(unit.id).map((purchase) => ({
            ...purchase,
            costUsd: money(purchase.costUsd),
            providerCreditUsd: amountOf(purchase.providerCreditUsd),
          })),
        })),
        lines: linesOf(item.id).map((line) => ({
          ...line,
          refundStatus: refundOf.get(line.refundId)!.status,
          isForCancellation: isForCancellation(refundOf.get(line.refundId)!),
          buyerRefundMyr: amountOf(line.buyerRefundMyr),
          providerCreditUsd: amountOf(line.providerCreditUsd),
        })),
      })),
      refunds: refundsOf(id),
      facts: factsOf(id),
      hasRefundConflict: reasonsOf(order.attentionReason).includes('REFUND_CONFLICT'),
      isBeforeGoLive,
      settlement: settlement && {
        ...settlement,
        postedBy: postedBy(about),
        entries: entriesOf(id).map((entry) => ({
          orderItemId: entry.orderItemId,
          amountMyr: money(entry.amountMyr),
        })),
      },
    };
  });
  return { orders: priced, missing };
}

/**
 * When the buyer was last paid back, for a settlement that didn't note it. The last report of the
 * marketplace is the latest that the amount can have changed. A conflict that staff acknowledged may
 * have been a refund too.
 */
function lastPaidBack(
  refunds: Pick<Refund, 'id' | 'status' | 'buyerRefundedAt' | 'reportedAt'>[],
  lines: { refundId: string; buyerRefundMyr: DecimalLike | null }[],
  facts: Pick<AttentionFact, 'code' | 'acknowledgedAt'>[],
): Date | null {
  const hasAmount = (id: string) =>
    lines.some((line) => line.refundId === id && !money(line.buyerRefundMyr ?? '0').isZero());
  const paid = refunds.filter(({ id, status }) => isPaid(status) && hasAmount(id));
  const conflicts = facts.filter(({ code }) => code === 'REFUND_CONFLICT');
  return latest(
    ...paid.flatMap((refund) => [refund.buyerRefundedAt, refund.reportedAt]),
    ...conflicts.map(({ acknowledgedAt }) => acknowledgedAt),
  );
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string): (key: string) => T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return (key) => groups.get(key) ?? [];
}

type FinanceRow = ReturnType<typeof financeRowsOf>[number];

function financeRowsOf(order: PricedOrder) {
  const { channel, feePct, usdMyrRate } = order;
  const settlement = settlementInputOf(order);
  const hasFigure = isSettled({ channel, settlement });
  const openReasons = openReasonsOf(order);
  const countsOf = new Map(order.items.map((item) => [item.id, unitCountsOf(item)]));
  return computeOrderFinance({
    channel,
    feePct,
    usdMyrRate,
    items: order.items.map((item) => financeInputOf(item, order.settlement)),
    settlement,
    allResolved: unresolvedOf(order).length === 0,
  }).map((item) => ({
    orderItemId: item.itemId,
    earnedMyr: toText(item.earnedMyr),
    costMyr: toText(item.costMyr),
    providerCreditMyr: toText(item.providerCreditMyr),
    buyerRefundMyr: toText(item.buyerRefundMyr),
    profitMyr: toText(item.profitMyr),
    state: item.state,
    feePct: hasFigure ? null : feePct.toString(),
    settlementReadAt: hasFigure ? order.settlement!.readAt : null,
    openReasons,
    ...countsOf.get(item.itemId)!,
  }));
}

/** In the order of the items, so that two runs can't lock each other out. */
async function saveRows(tx: Tx, rows: FinanceRow[], now: Date): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "OrderItemFinance" ("orderItemId", "orderId", "orderDate", channel, "destinationId",
      "productId", "earnedMyr", "costMyr", "providerCreditMyr", "buyerRefundMyr", "profitMyr", state,
      "feePct", "settlementReadAt", "openReasons", "unitsSold", "unitsRefunded", "computedAt")
    SELECT i.id, o.id, (o."orderedAt" AT TIME ZONE 'Asia/Kuala_Lumpur')::date, o.channel,
      p."destinationId", i."productId", new."earnedMyr", new."costMyr", new."providerCreditMyr",
      new."buyerRefundMyr", new."profitMyr", new.state, new."feePct", new."settlementReadAt",
      new."openReasons", new."unitsSold", new."unitsRefunded", ${now}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS new(
      "orderItemId" uuid, "earnedMyr" numeric, "costMyr" numeric, "providerCreditMyr" numeric,
      "buyerRefundMyr" numeric, "profitMyr" numeric, state "FinanceState", "feePct" numeric,
      "settlementReadAt" timestamptz, "openReasons" text[], "unitsSold" int, "unitsRefunded" int)
    JOIN "OrderItem" i ON i.id = new."orderItemId" JOIN "Order" o ON o.id = i."orderId"
    LEFT JOIN "ProviderProduct" p ON p.id = i."productId"
    ORDER BY i.id
    ON CONFLICT ("orderItemId") DO UPDATE SET "orderDate" = EXCLUDED."orderDate",
      "destinationId" = EXCLUDED."destinationId", "productId" = EXCLUDED."productId",
      "earnedMyr" = EXCLUDED."earnedMyr", "costMyr" = EXCLUDED."costMyr",
      "providerCreditMyr" = EXCLUDED."providerCreditMyr",
      "buyerRefundMyr" = EXCLUDED."buyerRefundMyr", "profitMyr" = EXCLUDED."profitMyr",
      state = EXCLUDED.state, "feePct" = EXCLUDED."feePct",
      "settlementReadAt" = EXCLUDED."settlementReadAt", "openReasons" = EXCLUDED."openReasons",
      "unitsSold" = EXCLUDED."unitsSold", "unitsRefunded" = EXCLUDED."unitsRefunded",
      "computedAt" = EXCLUDED."computedAt", "updatedAt" = now()`;
}

@Module({
  imports: [ClockModule],
  providers: [FinanceService],
  exports: [FinanceService],
})
export class FinanceModule {}
