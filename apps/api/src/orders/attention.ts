import type { AttentionFact } from '../generated/prisma/client.js';
import {
  canAcknowledge,
  type OrderAction,
  orderActions,
  type OrderState,
} from './order-rules.js';
import { type AttentionReason, reasonsOf } from './order-status.js';

/** What each code means, and what can settle it. An action is offered only while it is possible. */
const ATTENTION: Record<AttentionReason, { explanation: string; settledBy: OrderAction[] }> = {
  UNKNOWN_SKU: {
    explanation:
      'We do not know the SKU of an item, so nothing was bought for it. Choose the product it stands for.',
    settledBy: ['identify', 'acknowledge'],
  },
  ORDER_CHANGED: {
    explanation:
      'The marketplace now reports other items, quantities, prices or buyer details than we stored. ' +
      'Compare the order with the marketplace. If units are on hold, buy them, or close them without buying.',
    settledBy: ['buy-held-units', 'close-held-units', 'acknowledge'],
  },
  CANCELLED_AFTER_PURCHASE: {
    explanation:
      'The order, an item or a part of one was cancelled after we had asked the provider for its eSIMs. ' +
      'A refund was opened for them, and those it names are on hold. Settle that refund.',
    settledBy: [],
  },
  PAID_AFTER_CANCEL: {
    explanation:
      'The order was reported as paid after it was cancelled. Nothing was bought. Make sure that the buyer ' +
      'gets the money back, then acknowledge this.',
    settledBy: ['acknowledge'],
  },
  PURCHASE_FAILED: {
    explanation:
      'The provider sold us no eSIM for a unit. Buy again, or acknowledge it if the eSIM is cancelled.',
    settledBy: ['retry-purchase', 'acknowledge'],
  },
  LATE_PURCHASE: {
    explanation:
      'The provider sold us an eSIM after all for a purchase that had failed, while a newer purchase is still ' +
      'open. We use one of them. If both succeed, the other is shown as a spare eSIM.',
    settledBy: ['acknowledge'],
  },
  SURPLUS_ESIM: {
    explanation:
      'The provider sold us two eSIMs for one unit. Claim a credit for the spare one, and record it.',
    settledBy: ['record-credit', 'acknowledge'],
  },
  BOUGHT_FOR_ENDED_UNIT: {
    explanation:
      'The provider sold us an eSIM for a unit that was already cancelled or refunded. It is not delivered. ' +
      'Claim a credit for it, and record it.',
    settledBy: ['record-credit', 'acknowledge'],
  },
  ESIM_CONFLICT: {
    explanation:
      'The provider reported an eSIM that belongs to another purchase, or another one than before. We kept ' +
      'what we had. Ask the provider which one is right, then acknowledge this.',
    settledBy: ['acknowledge'],
  },
  PURCHASE_DELAYED: {
    explanation:
      'A paid unit has waited 30 minutes for its eSIM. We keep asking the provider, and this goes away with ' +
      'the answer. If it stays, contact the provider.',
    settledBy: [],
  },
  NO_BUYER_EMAIL: {
    explanation:
      'eSIMs are ready, but we have no way to reach the buyer. Enter an email address, or send the link to ' +
      'the order page yourself and mark it as sent.',
    settledBy: ['buyer-email', 'page-link', 'mark-sent'],
  },
  FIRST_SEEN_LATE: {
    explanation:
      'The order was already shipped, finished or being returned when we first saw it paid. Someone may have ' +
      'served the buyer without us, so nothing was bought. Check that, then buy the eSIMs or close the order without buying.',
    settledBy: ['buy-held-units', 'close-held-units', 'acknowledge'],
  },
  CONFIRM_FAILED: {
    explanation:
      'For 24 hours we could not tell the marketplace that the buyer has everything. Tell it again, or ' +
      'confirm it in the marketplace yourself and acknowledge this.',
    settledBy: ['retry-confirmation', 'acknowledge'],
  },
  DELIVERY_FAILED: {
    explanation:
      'The message with the link to the order page could not be sent. Send it again, correct the email ' +
      'address, or send the link yourself and mark it as sent.',
    settledBy: ['resend-delivery', 'buyer-email', 'page-link', 'mark-sent'],
  },
  REFUND_NEEDS_UNIT: {
    explanation:
      'The marketplace refunds or has cancelled some of the eSIMs of an item, but does not say which. ' +
      'Those not delivered yet wait. Open the refund and confirm its units.',
    settledBy: [],
  },
  ACTIVATED_AFTER_REFUND: {
    explanation:
      'The buyer uses an eSIM that was refunded. We asked the provider to end it, and the unit shows how ' +
      'that went. If it could not be ended, decide what to do about the buyer, then acknowledge this.',
    settledBy: ['acknowledge'],
  },
  REFUND_CONFLICT: {
    explanation:
      'The marketplace reports a refund that does not fit the order, or that contradicts what it said ' +
      'before. If it paid for units after refusing them, we have refunded those. Otherwise we kept what we ' +
      'had. Compare the refund with the marketplace, then acknowledge this.',
    settledBy: ['acknowledge'],
  },
};

export const ATTENTION_CODES = Object.keys(ATTENTION) as AttentionReason[];

export interface AttentionView {
  code: AttentionReason;
  explanation: string;
  /** What it is about now. Whoever acknowledges the code names all of them. */
  facts: { id: string; raisedAt: Date }[];
  /** Those of the possible actions that can settle it. */
  actions: OrderAction[];
}

/** `facts` are all of the order's, the acknowledged ones too. */
export function attentionOf(
  order: OrderState,
  facts: Pick<AttentionFact, 'id' | 'code' | 'createdAt' | 'acknowledgedAt'>[],
): AttentionView[] {
  const possible = orderActions(order);
  return reasonsOf(order.attentionReason).map((code) => {
    const { explanation, settledBy } = ATTENTION[code];
    const actions = settledBy.filter((action) =>
      action === 'acknowledge' ? canAcknowledge(order, code) : possible.includes(action),
    );
    const open = facts
      .filter((fact) => fact.code === code && fact.acknowledgedAt === null)
      .map(({ id, createdAt }) => ({ id, raisedAt: createdAt }));
    return { code, explanation, facts: open, actions };
  });
}
