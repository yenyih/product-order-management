import type { UnitStatus } from '../generated/prisma/client.js';
import { isEnded } from '../refunds/refund-order.js';

// Which units of an order wait for staff, and which ones a refund covers. Orders and refunds both
// ask these rules, so they can't disagree.

/** What the rules look at. */
export interface HeldState<U extends HeldUnit = HeldUnit> {
  items: { id: string; productId: string | null; isCancelled: boolean }[];
  units: U[];
  lines: HeldLine[];
}
interface HeldUnit {
  id: string;
  orderItemId: string;
  status: UnitStatus;
  deliveryHold: boolean;
  purchases: unknown[];
}
interface HeldLine {
  orderItemId: string;
  /** Null while no one knows which unit of the item it is about. */
  unitId: string | null;
  /** Its refund is open or completed. */
  active: boolean;
  /** Those on hold only because of it. */
  heldUnitIds: string[];
}

/** Whether a refund of the item may be about any of its units, as far as we know. */
export const hasUnnamedRefund = ({ lines }: HeldState, itemId: string): boolean =>
  lines.some((line) => line.active && line.orderItemId === itemId && line.unitId === null);

/** Whether an open or completed refund is about this unit, or may be. */
export const isCovered = (state: HeldState, unit: HeldUnit): boolean =>
  state.lines.some((line) => line.active && line.unitId === unit.id) ||
  hasUnnamedRefund(state, unit.orderItemId);

/** Units on hold that nothing was ever bought for, covered or not. */
export const neverBought = <U extends HeldUnit>({ items, units }: HeldState<U>): U[] => {
  const cancelled = new Set(items.filter((item) => item.isCancelled).map(({ id }) => id));
  return units.filter(
    (unit) =>
      unit.status === 'PENDING' &&
      unit.deliveryHold &&
      unit.purchases.length === 0 &&
      !cancelled.has(unit.orderItemId),
  );
};

/** Those of them that staff may buy or close. */
export const undecided = <U extends HeldUnit>(state: HeldState<U>): U[] =>
  neverBought(state).filter((unit) => !isCovered(state, unit));

/** Those of them that would be on hold without any refund too. */
export const heldForStaff = <U extends HeldUnit>(state: HeldState<U>): U[] => {
  const byRefund = new Set(state.lines.flatMap(({ heldUnitIds }) => heldUnitIds));
  return neverBought(state).filter(({ id }) => !byRefund.has(id));
};

/** Leaves out an item whose units have all ended, as nothing is left to buy for it. */
export const hasUnknownItem = ({ items, units }: HeldState): boolean =>
  items.some((item) => {
    if (item.isCancelled || item.productId !== null) return false;
    const own = units.filter(({ orderItemId }) => orderItemId === item.id);
    return own.length === 0 || own.some((unit) => !isEnded(unit));
  });
