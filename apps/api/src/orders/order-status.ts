import type { Tx } from '../db/transaction.js';
import { type OrderStatus, Prisma, type UnitStatus } from '../generated/prisma/client.js';
import { digestOf } from '../webhooks/digest.js';

export type PaymentState = 'UNPAID' | 'PAID' | 'CANCELLED';

/** Why staff have to look at an order. */
export type AttentionReason =
  /** An item's SKU isn't sold on the order's channel, so nothing was bought for it. */
  | 'UNKNOWN_SKU'
  /** The marketplace reports other items, quantities, prices or buyer details than we stored. */
  | 'ORDER_CHANGED'
  /** The order or an item was cancelled after its purchase was sent to the provider. */
  | 'CANCELLED_AFTER_PURCHASE'
  /** Reported as paid after it was cancelled. Nothing was bought. */
  | 'PAID_AFTER_CANCEL'
  /** The provider sold us no eSIM for a unit. Staff can start another attempt. */
  | 'PURCHASE_FAILED'
  /** The provider sold us an eSIM after all for a failed purchase, and a newer one was sent. */
  | 'LATE_PURCHASE'
  /** The provider sold us two eSIMs for one unit. Staff claim a credit for the spare one. */
  | 'SURPLUS_ESIM'
  /** The provider sold us an eSIM for a unit that was cancelled or refunded by then. */
  | 'BOUGHT_FOR_ENDED_UNIT'
  /** The provider reports an eSIM that is another purchase's, or not the one it issued before. */
  | 'ESIM_CONFLICT'
  /** A paid unit has waited 30 minutes for the outcome of its purchase. */
  | 'PURCHASE_DELAYED'
  /**
   * eSIMs are ready, and we can't reach the buyer: there is no address to email the order page link
   * to, and no chat, or the marketplace refused the message. Staff send the link.
   */
  | 'NO_BUYER_EMAIL'
  /** Already shipped, finished or being returned when we first saw it paid. Nothing was bought. */
  | 'FIRST_SEEN_LATE'
  /** The marketplace couldn't be told for 24 hours that the buyer has everything. */
  | 'CONFIRM_FAILED'
  /**
   * The email or chat message with the order page link can't be sent. Nothing is tried until the
   * address changes.
   */
  | 'DELIVERY_FAILED'
  /** The marketplace refunds some units of an item, and doesn't say which. */
  | 'REFUND_NEEDS_UNIT'
  /** The marketplace contradicts a refund that is decided, or reports one that doesn't fit. */
  | 'REFUND_CONFLICT'
  /** The provider reports that an eSIM is in use that was refunded, and no one knew that it was. */
  | 'ACTIVATED_AFTER_REFUND';

/** The codes in `Order.attentionReason`. */
export const reasonsOf = (reasons: string | null): AttentionReason[] =>
  (reasons?.split(',') ?? []) as AttentionReason[];

/** `Order.attentionReason` with `reason` in it, after any earlier ones. */
export function addReason(reasons: string | null, reason: AttentionReason): string {
  if (reasons === null) return reason;
  return reasons.split(',').includes(reason) ? reasons : `${reasons},${reason}`;
}

/** `Order.attentionReason` without `reason`. */
export function removeReason(reasons: string | null, reason: AttentionReason): string | null {
  const left = reasons?.split(',').filter((code) => code !== reason);
  return left?.join(',') || null;
}

/** The first rule that fits decides. Cancelled and refunded units don't hold up the others. */
export function deriveOrderStatus(
  units: UnitStatus[],
  paymentState: PaymentState,
  attentionReason: string | null,
): OrderStatus {
  if (attentionReason !== null || units.includes('FAILED')) return 'NEEDS_ATTENTION';
  if (paymentState === 'UNPAID') return 'PENDING_PAYMENT';
  if (paymentState === 'CANCELLED') return 'CANCELLED';
  // Paid, but there is nothing to deliver.
  if (units.length === 0) return 'NEEDS_ATTENTION';
  if (units.every((unit) => unit === 'CANCELLED')) return 'CANCELLED';
  const open = units.filter((unit) => unit !== 'CANCELLED' && unit !== 'REFUNDED');
  if (open.length === 0) return 'REFUNDED';
  if (open.every((unit) => unit === 'DELIVERED')) return 'DELIVERED';
  return open.includes('DELIVERED') ? 'PARTIALLY_DELIVERED' : 'PROCESSING';
}

/**
 * Codes that staff can acknowledge. Each is raised with its facts: what exactly it is about. All of
 * them follow the same rule, and only here:
 * - Facts are raised again and again, as by every poll. Once acknowledged, the same ones don't raise
 *   the code again, and any others do. So a new problem has to come with new facts.
 * - An order has the code for as long as facts of it are open, that is, not acknowledged.
 * - Staff acknowledge the facts they were shown. If the code ends by itself, its open ones go.
 */
export type AcknowledgeableReason = Exclude<
  AttentionReason,
  | 'CANCELLED_AFTER_PURCHASE'
  | 'PURCHASE_DELAYED'
  | 'NO_BUYER_EMAIL'
  | 'DELIVERY_FAILED'
  | 'REFUND_NEEDS_UNIT'
>;
export interface RaisedReason {
  code: AcknowledgeableReason;
  facts: string;
}
type OtherReason = Exclude<AttentionReason, AcknowledgeableReason>;
export type NewReason = OtherReason | RaisedReason;

/** `about` is anything that JSON can hold. Only its hash is stored. */
export const raise = (code: AcknowledgeableReason, about: unknown): RaisedReason => ({
  code,
  facts: digestOf(about),
});

interface OrderReason {
  orderId: string;
  reason: RaisedReason;
}

/** Returns those of `raised` that aren't acknowledged. */
async function insertFacts(
  tx: Tx,
  raised: OrderReason[],
): Promise<{ orderId: string; code: AcknowledgeableReason }[]> {
  const rows = Prisma.sql`unnest(
    ${raised.map(({ orderId }) => orderId)}::uuid[],
    ${raised.map(({ reason }) => reason.code)}::text[],
    ${raised.map(({ reason }) => reason.facts)}::text[])`;
  await tx.$executeRaw`
    INSERT INTO "AttentionFact" ("orderId", code, facts)
    SELECT * FROM ${rows} AS new(order_id, code, facts) ORDER BY 1, 2, 3
    ON CONFLICT ("orderId", code, facts) DO NOTHING`;
  return tx.$queryRaw`
    SELECT "orderId", code FROM "AttentionFact"
    WHERE "acknowledgedAt" IS NULL
      AND ("orderId", code, facts) IN (SELECT * FROM ${rows} AS new(order_id, code, facts))`;
}

/** Saves the facts of `reasons`. Returns the codes without those whose facts were all acknowledged. */
async function saveFacts(
  tx: Tx,
  orderId: string,
  reasons: NewReason[],
): Promise<AttentionReason[]> {
  const raised = reasons.filter((reason) => typeof reason !== 'string');
  if (raised.length === 0) return reasons as OtherReason[];
  const open = await insertFacts(
    tx,
    raised.map((reason) => ({ orderId, reason })),
  );
  const openCodes = new Set<AttentionReason>(open.map(({ code }) => code));
  return reasons
    .map((reason) => (typeof reason === 'string' ? reason : reason.code))
    .filter((code, index) => typeof reasons[index] === 'string' || openCodes.has(code));
}

/**
 * Notes who has seen the open facts of `codes`, and takes the codes off the order. Returns the ids
 * of the facts. The caller has locked the order, and made sure that staff were shown them.
 */
export async function acknowledgeReasons(
  tx: Tx,
  orderId: string,
  codes: AttentionReason[],
  { actorId, now }: { actorId: string; now: Date },
): Promise<string[]> {
  const facts = await tx.attentionFact.updateManyAndReturn({
    where: { orderId, code: { in: codes }, acknowledgedAt: null },
    data: { acknowledgedById: actorId, acknowledgedAt: now },
    select: { id: true },
  });
  await refreshOrderStatus(tx, orderId, { remove: codes });
  return facts.map(({ id }) => id);
}

/**
 * Saves the status that follows from the order's units and payment. Call it after every change to
 * either, in the same transaction, which must have locked the order before the change: otherwise
 * two changes at once could each miss the other. Reasons in `remove` go first, then those in `add`
 * join the ones left.
 */
export async function refreshOrderStatus(
  tx: Tx,
  orderId: string,
  { add = [], remove = [] }: { add?: NewReason[]; remove?: AttentionReason[] } = {},
): Promise<void> {
  await forgetOpenFacts(tx, [orderId], remove);
  await refreshStatuses(tx, [orderId], remove, await saveFacts(tx, orderId, add));
}

/** As `refreshOrderStatus`, for many orders with a fixed number of statements. */
export async function refreshOrderStatuses(
  tx: Tx,
  orderIds: string[],
  { remove }: { remove: AttentionReason[] },
): Promise<void> {
  await forgetOpenFacts(tx, orderIds, remove);
  await refreshStatuses(tx, orderIds, remove, []);
}

/**
 * Drops the open facts of `code` that aren't among `current`: what they are about has ended. False
 * if none is left open.
 */
export async function keepOpenFacts(
  tx: Tx,
  orderId: string,
  code: AcknowledgeableReason,
  current: RaisedReason[],
): Promise<boolean> {
  const open = { orderId, code, acknowledgedAt: null };
  await tx.attentionFact.deleteMany({
    where: { ...open, facts: { notIn: current.map(({ facts }) => facts) } },
  });
  return (await tx.attentionFact.count({ where: open })) > 0;
}

/**
 * Raises `code` for many orders with a fixed number of statements, each with its own facts. The
 * caller has locked the orders.
 */
export async function raiseForOrders(
  tx: Tx,
  code: AcknowledgeableReason,
  about: { orderId: string; facts: unknown }[],
): Promise<void> {
  const raised = about.map(({ orderId, facts }) => ({ orderId, reason: raise(code, facts) }));
  const open = await insertFacts(tx, raised);
  await refreshStatuses(tx, [...new Set(open.map(({ orderId }) => orderId))], [], [code]);
}

/** For codes that have ended, so that staff aren't shown old facts when the code comes back. */
async function forgetOpenFacts(
  tx: Tx,
  orderIds: string[],
  codes: AttentionReason[],
): Promise<void> {
  if (codes.length === 0) return;
  await tx.attentionFact.deleteMany({
    where: { orderId: { in: orderIds }, code: { in: codes }, acknowledgedAt: null },
  });
}

interface StatusRow {
  id: string;
  status: OrderStatus;
  paidAt: Date | null;
  cancelledAt: Date | null;
  attentionReason: string | null;
  units: UnitStatus[];
}

async function refreshStatuses(
  tx: Tx,
  orderIds: string[],
  remove: AttentionReason[],
  add: AttentionReason[],
): Promise<void> {
  const orders = await tx.$queryRaw<StatusRow[]>`
    SELECT o.id, o.status::text AS status, o."paidAt", o."cancelledAt", o."attentionReason",
           ARRAY(
             SELECT u.status::text FROM "EsimUnit" u JOIN "OrderItem" i ON i.id = u."orderItemId"
             WHERE i."orderId" = o.id) AS units
    FROM "Order" o WHERE o.id = ANY(${orderIds}::uuid[])`;
  const changed = orders.flatMap((order) => {
    const paymentState = order.cancelledAt ? 'CANCELLED' : order.paidAt ? 'PAID' : 'UNPAID';
    const kept = remove.reduce(removeReason, order.attentionReason);
    const attentionReason = add.reduce<string | null>(addReason, kept);
    const status = deriveOrderStatus(order.units, paymentState, attentionReason);
    const isSame = status === order.status && attentionReason === order.attentionReason;
    return isSame ? [] : [{ id: order.id, status, attentionReason }];
  });
  if (changed.length === 0) return;
  await tx.$executeRaw`
    UPDATE "Order" o SET status = new.status::"OrderStatus", "attentionReason" = new.reasons,
      "updatedAt" = now()
    FROM unnest(
      ${changed.map(({ id }) => id)}::uuid[], ${changed.map(({ status }) => status)}::text[],
      ${changed.map(({ attentionReason }) => attentionReason)}::text[]
    ) AS new(id, status, reasons)
    WHERE o.id = new.id`;
}

/**
 * Adds `reason` to many orders in one statement. The caller has locked them, and knows that they
 * don't have it yet.
 */
export async function flagOrders(tx: Tx, orderIds: string[], reason: OtherReason): Promise<void> {
  // An order with any reason needs attention, whatever its units say.
  await tx.$executeRaw`
    UPDATE "Order" SET "attentionReason" = concat_ws(',', "attentionReason", ${reason}::text),
      status = 'NEEDS_ATTENTION', "updatedAt" = now()
    WHERE id = ANY(${orderIds}::uuid[])`;
}
