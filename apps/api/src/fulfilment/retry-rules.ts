import { MAX_CHANNEL_ORDER_NO } from '../channel-prefix.js';
import type { EsimPurchase, EsimUnit } from '../generated/prisma/client.js';

/** Why a failed purchase can't be tried again. */
export type RetryRefusal =
  | 'UNIT_NOT_FOUND'
  /** An open or completed refund names it. */
  | 'UNIT_HAS_REFUND'
  | 'UNIT_ON_HOLD'
  /** Not failed, or someone else has just started the next attempt. */
  | 'UNIT_NOT_FAILED'
  | 'PURCHASE_NOT_FAILED'
  /** The provider has sold us an eSIM for a failed attempt, so another would be a second one. */
  | 'ALREADY_BOUGHT'
  /** The provider couldn't be asked about every failed attempt, or another has failed since. */
  | 'TRY_AGAIN_LATER'
  /** The next order number would be longer than the provider takes. */
  | 'ORDER_NUMBER_TOO_LONG';

export class RetryRefusedError extends Error {
  override name = 'RetryRefusedError';

  constructor(readonly code: RetryRefusal) {
    super(`The purchase can't be tried again: ${code}`);
  }
}

type Attempt = Pick<EsimPurchase, 'status' | 'attemptNo' | 'channelOrderNo' | 'boughtLateAt'>;
export type RetryUnit<A extends Attempt = Attempt> = Pick<EsimUnit, 'status' | 'deliveryHold'> & {
  /** Every attempt, the latest first. */
  purchases: A[];
  /** Open or completed. */
  hasRefund: boolean;
};

/** What the next attempt after the unit's failed ones would be, or why there may be none. */
export function planRetry<A extends Attempt>(
  unit: RetryUnit<A>,
): RetryRefusal | { latest: A; attemptNo: number; channelOrderNo: string } {
  // A cancelled attempt was never sent, and says nothing. It only keeps its number.
  const latest = unit.purchases.find((purchase) => purchase.status !== 'CANCELLED');
  if (unit.purchases.some((purchase) => purchase.boughtLateAt)) return 'ALREADY_BOUGHT';
  if (unit.hasRefund) return 'UNIT_HAS_REFUND';
  if (unit.deliveryHold) return 'UNIT_ON_HOLD';
  if (unit.status !== 'FAILED') return 'UNIT_NOT_FAILED';
  if (latest?.status !== 'FAILED') return 'PURCHASE_NOT_FAILED';

  const attemptNo = unit.purchases[0]!.attemptNo + 1;
  const channelOrderNo = latest.channelOrderNo.replace(/-A\d+$/, `-A${attemptNo}`);
  if (channelOrderNo.length > MAX_CHANNEL_ORDER_NO) return 'ORDER_NUMBER_TOO_LONG';
  return { latest, attemptNo, channelOrderNo };
}
