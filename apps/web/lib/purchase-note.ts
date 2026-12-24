import { purchaseFailure } from './codes.ts';
import type { Order, Purchase, Unit } from './endpoints/orders.ts';

/**
 * What a purchase says about how it failed. The cause is always shown. The advice, to buy again or
 * to refund, only where nothing was bought and nothing still may be: that is for the latest
 * attempt, once it and its eSIM have failed, as the API's planRetry reads them.
 */
export function purchaseNote(order: Order, unit: Unit, purchase: Purchase): string | undefined {
  const { failureCode, status, boughtLateAt } = purchase;
  const failure = failureCode === null ? undefined : purchaseFailure(failureCode);
  if (boughtLateAt !== null) {
    const sold = 'the provider sold it after all';
    return failure ? `${failure.cause}. ${capitalised(sold)}` : sold;
  }
  if (!failure) return undefined;
  if (status !== 'FAILED') {
    const waiting = 'We are still asking the provider, and nothing needs doing yet';
    return `so far, ${failure.cause}. ${waiting}`;
  }
  return isSafeToAdvise(order, unit, purchase)
    ? `${failure.cause}. ${failure.advice}`
    : failure.cause;
}

function isSafeToAdvise({ attention }: Order, unit: Unit, purchase: Purchase): boolean {
  // The API gives the latest first. A cancelled attempt was never sent, and says nothing.
  const latest = unit.purchases.find(({ status }) => status !== 'CANCELLED');
  return (
    latest?.id === purchase.id &&
    unit.status === 'FAILED' &&
    unit.purchases.every(({ boughtLateAt }) => boughtLateAt === null) &&
    // The provider then reports an eSIM that may be this purchase's, though it stays failed.
    !attention.some(({ code }) => code === 'ESIM_CONFLICT')
  );
}

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
