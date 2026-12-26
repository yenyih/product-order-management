import { toText } from '@esim/domain';
import type { Tx } from '../db/transaction.js';
import { lockOrderPurchases, lockOrders, lockOrderUnits } from '../db/bulk.js';
import type {
  Channel,
  EsimPurchase,
  EsimUnit,
  Refund,
  RefundLine,
  UnitStatus,
} from '../generated/prisma/client.js';

// An order with all that its refunds depend on. The rules and the changes both work on this.

export type PurchaseState = Pick<
  EsimPurchase,
  'id' | 'unitId' | 'status' | 'providerOrderNo' | 'boughtLateAt' | 'profileState' | 'activatedAt'
> & { costUsd: string; providerCreditUsd: string | null };

export type UnitState = Pick<
  EsimUnit,
  'id' | 'orderItemId' | 'unitIndex' | 'status' | 'deliveryHold'
> & { purchases: PurchaseState[] };

export interface ItemState {
  id: string;
  externalLineId: string;
  title: string;
  sku: string;
  productId: string | null;
  /** As ordered. */
  quantity: number;
  /** How many of them the marketplace cancelled while the others go on. */
  cancelledQuantity: number;
  /** What the buyer paid for each unit. */
  unitPriceMyr: string;
  isCancelled: boolean;
}

export type LineState = Omit<
  RefundLine,
  'buyerRefundMyr' | 'providerCreditUsd' | 'orderId' | 'createdAt' | 'updatedAt'
> & { buyerRefundMyr: string | null; providerCreditUsd: string | null };

export type RefundState = Omit<Refund, 'orderId' | 'channel' | 'createdAt' | 'updatedAt'>;

export interface RefundOrder {
  id: string;
  channel: Channel;
  externalOrderId: string;
  paidAt: Date | null;
  cancelledAt: Date | null;
  items: ItemState[];
  units: UnitState[];
  refunds: RefundState[];
  /** Of all refunds, also those that no longer count. */
  lines: LineState[];
}

const amountText = <T extends Parameters<typeof toText>[0]>(amount: T | null) =>
  amount === null ? null : toText(amount);

/** Null if there is no such order. Runs a fixed number of statements, one after another. */
export async function readRefundOrder(tx: Tx, orderId: string): Promise<RefundOrder | null> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { id: true, channel: true, externalOrderId: true, paidAt: true, cancelledAt: true },
  });
  if (!order) return null;
  const items = await tx.orderItem.findMany({
    where: { orderId },
    orderBy: { externalLineId: 'asc' },
  });
  const refunds = await tx.refund.findMany({
    where: { orderId },
    omit: { orderId: true, channel: true, createdAt: true, updatedAt: true },
    orderBy: { id: 'asc' },
  });
  const lines = await tx.refundLine.findMany({
    where: { refundId: { in: refunds.map(({ id }) => id) } },
    omit: { orderId: true, createdAt: true, updatedAt: true },
    orderBy: { id: 'asc' },
  });
  return {
    ...order,
    items: items.map((item) => ({
      id: item.id,
      externalLineId: item.externalLineId,
      title: item.titleSnapshot,
      sku: item.sku,
      productId: item.productId,
      quantity: item.quantity,
      cancelledQuantity: item.cancelledQuantity,
      unitPriceMyr: toText(item.unitPriceMyr),
      isCancelled: order.cancelledAt !== null || item.cancelledAt !== null,
    })),
    units: await readUnits(
      tx,
      items.map(({ id }) => id),
    ),
    refunds,
    lines: lines.map((line) => ({
      ...line,
      buyerRefundMyr: amountText(line.buyerRefundMyr),
      providerCreditUsd: amountText(line.providerCreditUsd),
    })),
  };
}

export async function readUnits(tx: Tx, itemIds: string[]): Promise<UnitState[]> {
  const units = await tx.esimUnit.findMany({
    where: { orderItemId: { in: itemIds } },
    select: { id: true, orderItemId: true, unitIndex: true, status: true, deliveryHold: true },
    orderBy: [{ orderItemId: 'asc' }, { unitIndex: 'asc' }],
  });
  // Without the eSIM itself: nothing about a refund needs it.
  const purchases = await tx.esimPurchase.findMany({
    where: { unitId: { in: units.map(({ id }) => id) } },
    select: {
      id: true,
      unitId: true,
      status: true,
      providerOrderNo: true,
      boughtLateAt: true,
      profileState: true,
      activatedAt: true,
      costUsd: true,
      providerCreditUsd: true,
    },
    orderBy: { attemptNo: 'asc' },
  });
  return units.map((unit) => ({
    ...unit,
    purchases: purchases
      .filter(({ unitId }) => unitId === unit.id)
      .map((purchase) => ({
        ...purchase,
        costUsd: toText(purchase.costUsd),
        providerCreditUsd: amountText(purchase.providerCreditUsd),
      })),
  }));
}

/**
 * Everything that changes a refund, its units or their purchases together holds these locks, so it
 * sees the others' work whole.
 */
export async function lockRefundOrder(tx: Tx, orderId: string): Promise<RefundOrder | null> {
  await lockOrders(tx, [orderId]);
  await lockOrderUnits(tx, orderId);
  await lockOrderPurchases(tx, orderId);
  await tx.$queryRaw`
    SELECT id FROM "Refund" WHERE "orderId" = ${orderId}::uuid ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`
    SELECT l.id FROM "RefundLine" l JOIN "Refund" r ON r.id = l."refundId"
    WHERE r."orderId" = ${orderId}::uuid ORDER BY l.id FOR UPDATE OF l`;
  return readRefundOrder(tx, orderId);
}

/** Nothing more happens to a unit with one of these. */
export const isEnded = ({ status }: { status: UnitStatus }) =>
  status === 'CANCELLED' || status === 'REFUNDED';

/** The purchase that the unit's eSIM comes from, or will. It can have only one. */
export const ownPurchase = ({ purchases }: UnitState): PurchaseState | undefined =>
  purchases.find(
    ({ status }) => status === 'CREATED' || status === 'SUBMITTED' || status === 'SUCCEEDED',
  );

/** Its purchase, if the eSIM has come. */
export const issuedPurchase = (unit: UnitState): PurchaseState | undefined => {
  const own = ownPurchase(unit);
  return own?.status === 'SUCCEEDED' ? own : undefined;
};

/** Whether the provider was asked for an eSIM and hasn't refused, so that it may cost us. */
export const isSent = ({ purchases }: UnitState): boolean =>
  purchases.some(
    ({ status, boughtLateAt }) =>
      status === 'SUBMITTED' || status === 'SUCCEEDED' || boughtLateAt !== null,
  );
