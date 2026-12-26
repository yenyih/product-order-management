/** How far a unit of an order has come. */
export interface RefundableUnit {
  id: string;
  isBought: boolean;
  isDelivered: boolean;
  /** On a phone, but its days don't count yet. */
  isInstalled: boolean;
  isActivated: boolean;
}

const usedSoFar = (unit: RefundableUnit): number =>
  [unit.isBought, unit.isDelivered, unit.isInstalled, unit.isActivated].lastIndexOf(true);

/**
 * Which `quantity` units a refund is most likely about, when the marketplace names only their item:
 * not bought, not delivered, not installed, not activated, and in use last. Staff confirm it.
 */
export const suggestUnits = (units: RefundableUnit[], quantity: number): string[] =>
  [...units]
    .sort((a, b) => usedSoFar(a) - usedSoFar(b))
    .slice(0, quantity)
    .map(({ id }) => id);
