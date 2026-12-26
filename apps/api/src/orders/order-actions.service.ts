import { HttpStatus, Injectable } from '@nestjs/common';
import { type AuditEntry, AuditService } from '../audit/audit.service.js';
import { Clock } from '../clock.js';
import { lockOrderPurchases, lockOrders, lockOrderUnits } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { noteRefund } from '../finance/order-settlement.js';
import { forgetFailedTries, markDelivered } from '../fulfilment/deliveries.js';
import { OrderPageLinks } from '../fulfilment/page-links.js';
import { ApiError } from '../http/api-error.js';
import { check, notFound, type Refusal } from '../http/refusal.js';
import type { OutboxEventInput } from '../outbox/events.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { announceFulfilled } from './fulfilled.js';
import {
  hasUnknownItem,
  heldForStaff,
  isCovered,
  neverBought,
  undecided,
} from './held-units.js';
import {
  canAcknowledge,
  failedAndUnwanted,
  heldStateOf,
  ORDER_STATE,
  type OrderState,
  readyUnits,
  refuseBuying,
  refuseChangingEmail,
  refuseClosing,
  refuseConfirming,
  refuseIdentifying,
  refuseMarkingSent,
  refuseResending,
} from './order-rules.js';
import {
  acknowledgeReasons,
  type AttentionReason,
  reasonsOf,
  refreshOrderStatus,
  refreshOrderStatuses,
} from './order-status.js';
import { insertPurchases, insertUnits } from './order-units.js';

const NOT_FOUND: Refusal = { code: 'ORDER_NOT_FOUND', message: 'No such order' };

const NOT_ON_SALE: Refusal = {
  code: 'PRODUCT_NOT_ON_SALE',
  message: 'The provider does not sell this product any more. Choose another one',
};

/** Why units are held when an order is paid. */
const HELD_CODES: AttentionReason[] = ['FIRST_SEEN_LATE', 'ORDER_CHANGED'];

const idsOf = (rows: { id: string }[]) => rows.map(({ id }) => id);

/** Throws if one of `codes` has an open fact that isn't among those `seen`. */
async function checkNothingNew(
  tx: Tx,
  orderId: string,
  codes: AttentionReason[],
  seen: string[],
): Promise<void> {
  const unseen = await tx.attentionFact.findMany({
    where: { orderId, code: { in: codes }, acknowledgedAt: null, id: { notIn: seen } },
    select: { code: true },
  });
  if (unseen.length === 0) return;
  throw new ApiError(HttpStatus.CONFLICT, {
    code: 'CHANGED_SINCE',
    message: 'This has changed, look again',
    details: codes.filter((code) => unseen.some((fact) => fact.code === code)),
  });
}

/**
 * Whether staff still have to decide if this paid order is bought, so that new units have to wait
 * too. A unit that a refund covers says nothing about that.
 */
function isUndecided(order: OrderState): boolean {
  const state = heldStateOf(order);
  const reasons = reasonsOf(order.attentionReason);
  // Nothing is bought for a late order before staff decide it. The code outlives that decision while
  // a refund covers some of its units.
  const isLate =
    reasons.includes('FIRST_SEEN_LATE') && state.units.every((unit) => unit.purchases.length === 0);
  return isLate || reasons.includes('ORDER_CHANGED') || undecided(state).length > 0;
}

const eventsFor = (type: OutboxEventInput['type'], ids: string[]): OutboxEventInput[] =>
  ids.map((entityId) => ({ type, entityId }));

/** A code, with the facts of it that staff were shown. */
export interface SeenReason {
  code: AttentionReason;
  factIds: string[];
}

/** What staff did to an order, for the audit log. */
type Done = Pick<AuditEntry, 'action' | 'before' | 'after'>;

/**
 * What staff can do to settle an order. Each action locks the order first and then decides, so a
 * second click finds the work done. It is audited in the same transaction.
 */
@Injectable()
export class OrderActions {
  constructor(
    private readonly db: PrismaService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    private readonly links: OrderPageLinks,
  ) {}

  /**
   * Buys what was held back when the order was paid, by the rules of a paid order that comes in. Not
   * what a refund covers: that stays on hold, and keeps the code in case the refund is off.
   */
  buyHeldUnits(orderId: string, actorId: string): Promise<{ purchaseIds: string[] }> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      check(refuseBuying(order));
      const state = heldStateOf(order);
      const unitIds = idsOf(undecided(state));
      const isLast = neverBought(state).length === unitIds.length;
      const purchaseIds = await insertPurchases(tx, orderId, order, unitIds);
      await tx.esimUnit.updateMany({
        where: { id: { in: unitIds } },
        data: { deliveryHold: false },
      });
      await refreshOrderStatus(tx, orderId, { remove: isLast ? ['FIRST_SEEN_LATE'] : [] });
      await this.outbox.add(tx, [
        ...eventsFor('purchase.requested', purchaseIds),
        { type: 'finance.stale', entityId: orderId },
      ]);
      done({ action: 'order.buy_held_units', before: null, after: { unitIds, purchaseIds } });
      return { purchaseIds };
    });
  }

  /**
   * Cancels what was held back when the order was paid, as someone has served the buyer without us.
   * An unknown item keeps the codes: units that it gets later must be held too. So does a unit that
   * a refund covers, which is left alone. `factIds` are those that staff were shown about the held
   * units.
   */
  closeHeldUnits(
    orderId: string,
    { reason, factIds: seen }: { reason: string; factIds: string[] },
    actorId: string,
  ): Promise<{ unitIds: string[] }> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      check(refuseClosing(order));
      await checkNothingNew(tx, orderId, HELD_CODES, seen);
      const state = heldStateOf(order);
      const unitIds = idsOf(undecided(state));
      await tx.esimUnit.updateMany({
        where: { id: { in: unitIds } },
        data: { status: 'CANCELLED' },
      });
      const isLast = neverBought(state).length === unitIds.length && !hasUnknownItem(state);
      const settled = isLast ? HELD_CODES : [];
      const codes = reasonsOf(order.attentionReason).filter((code) => settled.includes(code));
      const now = await this.clock.now(tx);
      const factIds = await acknowledgeReasons(tx, orderId, codes, { actorId, now });
      await announceFulfilled(tx, this.outbox, orderId);
      await this.outbox.add(tx, eventsFor('finance.stale', [orderId]));
      done({
        action: 'order.close_held_units',
        before: null,
        after: { unitIds, reason, codes, factIds },
      });
      return { unitIds };
    });
  }

  /**
   * Gives an item with an unknown SKU its product. It then gets its units, and is bought, as if the
   * SKU had been known from the start: not before the order is paid, and held if staff still have
   * to decide about the order. A unit that a refund covers gets its purchase too, but that waits
   * for the refund: it is sent if the refund is off, and cancelled if the refund is completed. It
   * gets none if it was held at the payment, as staff decide about it once the refund is off.
   */
  identifyItem(
    orderId: string,
    itemId: string,
    productId: string,
    actorId: string,
  ): Promise<{ unitIds: string[]; purchaseIds: string[] }> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      const item = order.items.find(({ id }) => id === itemId);
      if (!item) throw notFound({ code: 'ITEM_NOT_FOUND', message: 'No such item in this order' });
      if (item.productId === productId) return { unitIds: [], purchaseIds: [] };
      check(refuseIdentifying(order, item));
      const product = await tx.providerProduct.findUnique({
        where: { id: productId },
        select: { productCode: true, onSale: true },
      });
      if (!product) throw notFound({ code: 'PRODUCT_NOT_FOUND', message: 'No such product' });
      if (!product.onSale) check(NOT_ON_SALE);

      await tx.orderItem.update({ where: { id: itemId }, data: { productId } });
      await insertUnits(tx, orderId);
      const units = await tx.esimUnit.findMany({
        where: { orderItemId: itemId },
        select: { id: true },
      });
      const unitIds = idsOf(units);
      const state = heldStateOf(order);
      const covered = idsOf(
        state.units.filter((unit) => unit.orderItemId === itemId && isCovered(state, unit)),
      );
      let toSend: string[] = [];
      let waiting: string[] = [];
      if (order.paidAt && isUndecided(order)) {
        await tx.esimUnit.updateMany({
          where: { id: { in: unitIds }, status: 'PENDING' },
          data: { deliveryHold: true },
        });
        // Staff have to decide about these too, so a refund that is off must not release them.
        await tx.refundLine.updateMany({
          where: { unitId: { in: covered }, active: true },
          data: { heldUnitIds: [] },
        });
      } else if (order.paidAt) {
        const free = unitIds.filter((id) => !covered.includes(id));
        toSend = await insertPurchases(tx, orderId, order, free);
        const forStaff = idsOf(heldForStaff(state));
        const bought = covered.filter((id) => !forStaff.includes(id));
        waiting = await insertPurchases(tx, orderId, order, bought);
      }
      const purchaseIds = [...toSend, ...waiting];
      const isLast = !hasUnknownItem({
        ...state,
        items: state.items.filter(({ id }) => id !== itemId),
      });
      await refreshOrderStatus(tx, orderId, { remove: isLast ? ['UNKNOWN_SKU'] : [] });
      await this.outbox.add(tx, [
        ...eventsFor('purchase.requested', toSend),
        { type: 'finance.stale', entityId: orderId },
      ]);
      const { sku } = item;
      const { productCode } = product;
      done({
        action: 'order.identify_item',
        before: { itemId, sku, productId: null },
        after: { itemId, sku, productId, productCode, unitIds, purchaseIds },
      });
      return { unitIds, purchaseIds };
    });
  }

  async resendDelivery(orderId: string, actorId: string): Promise<void> {
    const { refused } = await this.resendDeliveries([orderId], actorId);
    const [refusal] = refused;
    if (!refusal) return;
    const { code, message } = refusal;
    if (code === NOT_FOUND.code) throw notFound(NOT_FOUND);
    check({ code, message });
  }

  /** For many orders with a fixed number of statements. Leaves out those it isn't possible for. */
  resendDeliveries(
    orderIds: string[],
    actorId: string,
  ): Promise<{ resent: string[]; refused: ({ orderId: string } & Refusal)[] }> {
    return this.db.runInTransaction(async (tx) => {
      await lockOrders(tx, orderIds);
      const found = await tx.order.findMany({
        where: { id: { in: orderIds } },
        select: ORDER_STATE,
      });
      const byId = new Map(found.map((order) => [order.id, order]));
      const refused = [...new Set(orderIds)].flatMap((orderId) => {
        const order = byId.get(orderId);
        const refusal = order ? refuseResending(order) : NOT_FOUND;
        return refusal ? [{ orderId, ...refusal }] : [];
      });
      const orders = found.filter((order) => !refuseResending(order));
      const resent = orders.map(({ id }) => id);
      if (resent.length === 0) return { resent, refused };

      await forgetFailedTries(tx, resent);
      await refreshOrderStatuses(tx, resent, { remove: ['DELIVERY_FAILED'] });
      await this.outbox.add(tx, eventsFor('esim.issued', orders.flatMap(readyUnits)));
      await this.audit.record(
        tx,
        orders.map((order) => ({
          actorId,
          action: 'order.resend_delivery',
          entity: 'Order',
          entityId: order.id,
          before: { codes: reasonsOf(order.attentionReason) },
          after: { unitIds: readyUnits(order) },
        })),
      );
      return { resent, refused };
    });
  }

  /** Staff have sent the link themselves. */
  markSent(orderId: string, actorId: string): Promise<{ unitIds: string[] }> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      check(refuseMarkingSent(order));
      const unitIds = readyUnits(order);
      const now = await this.clock.now(tx);
      await tx.deliveryAttempt.createMany({
        data: unitIds.map((unitId) => ({
          unitId,
          medium: 'STAFF_LINK' as const,
          status: 'SENT' as const,
          sentAt: now,
          createdAt: now,
        })),
      });
      await markDelivered(tx, this.outbox, {
        orderId,
        unitIds,
        now,
        settled: ['NO_BUYER_EMAIL', 'DELIVERY_FAILED'],
      });
      done({ action: 'order.mark_sent', before: null, after: { unitIds } });
      return { unitIds };
    });
  }

  /** Whoever has the link can install the order's eSIMs, so each time is on record. */
  getPageLink(orderId: string, actorId: string): Promise<{ url: string }> {
    return this.run(orderId, actorId, async (_, __, done) => {
      const url = await this.links.create(orderId);
      done({ action: 'order.get_page_link', before: null, after: null });
      return { url };
    });
  }

  /**
   * Ends the link that the buyer has, as when it went to someone else, and gives another one. What
   * isn't delivered yet is sent with that. For the rest, staff send it.
   */
  renewPageLink(orderId: string, actorId: string): Promise<{ url: string; unitsToSend: number }> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      const url = await this.links.renew(orderId);
      // A message that is on its way has the old link.
      const unitIds = readyUnits(order);
      await this.outbox.add(tx, eventsFor('esim.issued', unitIds));
      done({ action: 'order.renew_page_link', before: null, after: null });
      return { url, unitsToSend: unitIds.length };
    });
  }

  /**
   * What isn't delivered yet goes to the new address. The link that went to another address ends, as
   * a stranger may have it. Without an address before, it can only have gone out by chat.
   */
  changeEmail(
    orderId: string,
    email: string,
    actorId: string,
  ): Promise<{ changed: boolean; unitsToSend: number; linkEnded: boolean }> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      check(refuseChangingEmail(order));
      const before = order.correctedEmail ?? order.buyerEmail;
      if (email === before) return { changed: false, unitsToSend: 0, linkEnded: false };
      const linkEnded = before !== null;
      if (linkEnded) await this.links.renew(orderId);
      const unitIds = readyUnits(order);
      await tx.order.update({
        where: { id: orderId },
        data: { correctedEmail: email === order.buyerEmail ? null : email },
      });
      await forgetFailedTries(tx, [orderId]);
      await refreshOrderStatus(tx, orderId, { remove: ['NO_BUYER_EMAIL', 'DELIVERY_FAILED'] });
      await this.outbox.add(tx, eventsFor('esim.issued', unitIds));
      done({
        action: 'order.change_buyer_email',
        before: null,
        after: { changed: ['buyerEmail'], unitIds, linkEnded },
      });
      return { changed: true, unitsToSend: unitIds.length, linkEnded };
    });
  }

  /**
   * All of the codes or none. Each comes with the facts that staff were shown: if it has others by
   * now, they have to look again. Codes that the order doesn't have any more are left out.
   */
  acknowledge(orderId: string, asked: SeenReason[], actorId: string): Promise<void> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      const codes = reasonsOf(order.attentionReason).filter((code) =>
        asked.some((each) => each.code === code),
      );
      await checkNothingNew(tx, orderId, codes, asked.flatMap(({ factIds }) => factIds));
      const unfinished = codes.filter((code) => !canAcknowledge(order, code));
      if (unfinished.length > 0) {
        throw new ApiError(HttpStatus.CONFLICT, {
          code: 'CODE_NEEDS_WORK',
          message: `Something still has to be done about ${unfinished.join(', ')}`,
          details: unfinished,
        });
      }
      if (codes.length === 0) return;

      const now = await this.clock.now(tx);
      const unitIds = codes.includes('PURCHASE_FAILED') ? failedAndUnwanted(order) : [];
      if (unitIds.length > 0) {
        // Nothing was bought for them, and nothing will be.
        await tx.esimUnit.updateMany({
          where: { id: { in: unitIds } },
          data: { status: 'CANCELLED' },
        });
      }
      if (codes.includes('CONFIRM_FAILED')) {
        await tx.order.update({ where: { id: orderId }, data: { channelConfirmedAt: now } });
      }
      // Whatever the marketplace reported, it may have paid the buyer back.
      if (codes.includes('REFUND_CONFLICT')) await noteRefund(tx, orderId, now);
      const factIds = await acknowledgeReasons(tx, orderId, codes, { actorId, now });
      // A spare eSIM may have kept the profit open, and a cancelled unit may still have cost something.
      await this.outbox.add(tx, eventsFor('finance.stale', [orderId]));
      done({
        action: 'order.acknowledge',
        before: null,
        after: { codes, factIds, ...(unitIds.length > 0 && { cancelledUnitIds: unitIds }) },
      });
    });
  }

  /** Tells the marketplace again that the buyer has everything, for another 24 hours. */
  retryConfirmation(orderId: string, actorId: string): Promise<void> {
    return this.run(orderId, actorId, async (tx, order, done) => {
      check(refuseConfirming(order));
      // The 24 hours count from the oldest one.
      await tx.outboxEvent.deleteMany({ where: { type: 'order.fulfilled', entityId: orderId } });
      await this.outbox.add(tx, eventsFor('order.fulfilled', [orderId]));
      await refreshOrderStatus(tx, orderId, { remove: ['CONFIRM_FAILED'] });
      done({ action: 'order.retry_confirmation', before: null, after: null });
    });
  }

  /** Runs `work` on the locked order. What it passes to `done` is audited. */
  private run<T>(
    orderId: string,
    actorId: string,
    work: (tx: Tx, order: OrderState, done: (what: Done) => void) => Promise<T>,
  ): Promise<T> {
    return this.db.runInTransaction(async (tx) => {
      const [found] = await lockOrders(tx, [orderId]);
      if (!found) throw notFound(NOT_FOUND);
      await lockOrderUnits(tx, orderId);
      await lockOrderPurchases(tx, orderId);
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: ORDER_STATE,
      });
      const entries: AuditEntry[] = [];
      const result = await work(tx, order, (what) =>
        entries.push({ actorId, entity: 'Order', entityId: orderId, ...what }),
      );
      if (entries.length > 0) await this.audit.record(tx, entries);
      return result;
    });
  }
}
