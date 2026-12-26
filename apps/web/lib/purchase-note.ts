import { attentionTitle, purchaseFailure } from './codes.ts';
import type { Attention, Order, Purchase, Unit } from './endpoints/orders.ts';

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

/** What "What to do" says about one thing that needs attention, at the top of the order's page. */
export function attentionText(order: Order, { code, explanation, actions }: Attention) {
  const title = attentionTitle(code, codesOf(order));
  // "Buy again" stays, as the API allows it, but the eSIM it has reported may be this one.
  if (code === 'PURCHASE_FAILED' && hasConflict(order)) {
    return {
      title,
      explanation:
        'A purchase failed, but the provider has also reported an eSIM that may be the one for it. ' +
        'Ask the provider about that before anything more is bought.',
      asksFirst: true,
    };
  }
  if (code === 'PURCHASE_FAILED' && actions.includes('retry-purchase')) {
    return { title: attentionTitle(code), explanation, asksFirst: false };
  }
  if (code === 'PURCHASE_FAILED' && actions.includes('acknowledge')) {
    return {
      title: 'Settle it: the purchase of a cancelled eSIM failed',
      explanation: 'Nothing was bought for it, and nothing will be. Mark this as settled.',
      asksFirst: false,
    };
  }
  return { title, explanation, asksFirst: false };
}

/** Every code that is open on the order. */
export const codesOf = ({ attention }: Order) => attention.map(({ code }) => code);

/** The provider has reported two different eSIMs. */
export const hasConflict = (order: Order) => codesOf(order).includes('ESIM_CONFLICT');

function isSafeToAdvise(order: Order, unit: Unit, purchase: Purchase): boolean {
  // The API gives the latest first. A cancelled attempt was never sent, and says nothing.
  const latest = unit.purchases.find(({ status }) => status !== 'CANCELLED');
  return (
    latest?.id === purchase.id &&
    unit.status === 'FAILED' &&
    // Otherwise the eSIM is cancelled or refunded.
    unit.refundId === null &&
    unit.purchases.every(({ boughtLateAt }) => boughtLateAt === null) &&
    // The provider then reports an eSIM that may be this purchase's, though it stays failed.
    !hasConflict(order)
  );
}

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
