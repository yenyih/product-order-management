import type { Order, Unit } from './endpoints/orders.ts';

/**
 * Whether something of an order is being done that will show on its page by itself: a purchase, a
 * delivery, telling the marketplace, the first profit figures, or ending a refunded eSIM.
 */
export function isOnItsWay(order: Order): boolean {
  const units = order.items.flatMap((item) => item.units);
  return (
    units.some(isBeingBought) ||
    units.some(({ termination }) => termination?.isOpen) ||
    isBeingSent(order, units) ||
    isMarketplaceToBeTold(order, units) ||
    areFiguresBehind(order, units)
  );
}

/** A purchase that was sent has no outcome, or one is about to be sent. */
const isBeingBought = ({ status, isOnHold, purchases }: Unit) =>
  status === 'PURCHASING' ||
  purchases.some(
    (purchase) => purchase.status === 'SUBMITTED' || (purchase.status === 'CREATED' && !isOnHold),
  );

/** Unless it is for staff to send, or to say where to. */
const isBeingSent = ({ attention }: Order, units: Unit[]) =>
  units.some(({ deliveries }) => deliveries.some(({ status }) => status === 'PENDING')) ||
  (!attention.some(({ code }) => code === 'NO_BUYER_EMAIL' || code === 'DELIVERY_FAILED') &&
    units.some(({ status, isOnHold }) => status === 'ISSUED' && !isOnHold));

const isEnded = ({ status }: Unit) => status === 'CANCELLED' || status === 'REFUNDED';

/** As the API decides it: the buyer has every eSIM that is still wanted, and at least one. */
function isMarketplaceToBeTold(order: Order, units: Unit[]): boolean {
  const { channel, cancelledAt, channelConfirmedAt, attention, items } = order;
  if (channel === 'WEBSITE' || cancelledAt !== null || channelConfirmedAt !== null) return false;
  if (attention.some(({ code }) => code === 'CONFIRM_FAILED')) return false;
  const wanted = items.filter((item) => item.cancelledAt === null);
  return (
    units.some(({ status }) => status === 'DELIVERED') &&
    wanted.every(
      (item) =>
        item.units.length >= item.quantity - item.cancelledQuantity &&
        item.units.every((unit) => unit.status === 'DELIVERED' || isEnded(unit)),
    )
  );
}

/**
 * Nothing is calculated yet for a paid order, or what is was calculated before the eSIMs were
 * delivered or their purchases settled. A final figure of a marketplace is not waited for: that
 * takes days. Without `profit.view` there is no `finance`.
 */
function areFiguresBehind({ finance, paidAt, cancelledAt }: Order, units: Unit[]): boolean {
  if (finance === undefined) return false;
  if (finance === null) return paidAt !== null && cancelledAt === null;
  const isOpen = finance.waitsFor.some(
    ({ code }) => code === 'UNIT_OPEN' || code === 'PURCHASE_OPEN',
  );
  return isOpen && units.every((unit) => unit.status === 'DELIVERED' || isEnded(unit));
}
