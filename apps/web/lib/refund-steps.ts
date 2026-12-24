import type { Refund, RefundAction, RefundActionState } from './endpoints/refunds.ts';

/** What the refund's page offers. Everything follows from what the API allows this person. */
export interface RefundStep {
  /** What is next, and who does it. */
  text: string;
  canCheck: boolean;
  /** Nothing can be decided before a check. */
  mustCheck: boolean;
  approval:
    'NO' | 'YES' | /** Only by saying that no one knows whether it was used. */ 'UNKNOWN_USE';
  canReject: boolean;
  canMarkPaid: boolean;
  canConfirmUnits: boolean;
}

export function refundStep(refund: Refund): RefundStep {
  const state = (name: RefundAction): RefundActionState | undefined =>
    refund.actions.find(({ action }) => action === name);
  const isAllowed = (name: RefundAction) => state(name)?.isAllowed === true;
  const refusal = state('approve')?.refusal;
  const lacksUnit = refund.lines.some((line) => line.active && line.unit === null);
  const approval =
    lacksUnit || !state('approve')
      ? 'NO'
      : isAllowed('approve')
        ? 'YES'
        : refusal?.code === 'USAGE_UNKNOWN'
          ? 'UNKNOWN_USE'
          : 'NO';
  const step = {
    canCheck: isAllowed('check-usage'),
    mustCheck: refusal?.code === 'USAGE_CHECK_NEEDED' || refusal?.code === 'USAGE_UNKNOWN',
    approval,
    canReject: isAllowed('reject'),
    canMarkPaid: isAllowed('buyer-refunded'),
    canConfirmUnits: isAllowed('confirm-units'),
  } as const;
  return { ...step, text: textFor(refund, step, refusal, lacksUnit) };
}

function textFor(
  { status, lines, channel, externalRefundId }: Refund,
  step: Omit<RefundStep, 'text'>,
  refusal: RefundActionState['refusal'] | undefined,
  lacksUnit: boolean,
): string {
  if (lacksUnit) {
    return step.canConfirmUnits
      ? 'Confirm which eSIMs this refund is about.'
      : 'Operations or an admin confirms which eSIMs this refund is about.';
  }
  switch (status) {
    case 'REQUESTED':
      if (channel !== 'WEBSITE' && externalRefundId !== null) {
        return 'The marketplace decides about this refund. We follow what it says.';
      }
      if (step.approval === 'YES' && channel !== 'WEBSITE') {
        return 'The order was cancelled after we bought. Look up in the marketplace what the buyer got back, enter it here, 0 if nothing, and approve.';
      }
      if (step.approval === 'YES') {
        return step.canReject
          ? 'Decide: enter what the buyer gets back and approve, or reject.'
          : 'The order was cancelled after we bought. Enter what the buyer got back, 0 if nothing, and approve.';
      }
      if (step.approval === 'UNKNOWN_USE') {
        return 'The provider could not say whether the eSIM was used. Check again, or decide without knowing.';
      }
      if (refusal && refusal.code !== 'FORBIDDEN') return `${refusal.message}.`;
      return 'An admin decides about this refund.';
    case 'APPROVED':
      return step.canMarkPaid
        ? 'Pay the buyer, then enter the reference of the payment.'
        : 'Finance or an admin pays the buyer.';
    case 'BUYER_REFUNDED': {
      const waiting = lines.filter(
        ({ active, creditStatus }) => active && creditStatus === 'PENDING',
      );
      if (waiting.length === 0) return 'Nothing is left to do.';
      return waiting.some(({ canRecordCredit }) => canRecordCredit)
        ? 'Claim the credit from the provider, then record what it gave back, 0 if nothing.'
        : 'Finance or an admin records the provider’s credit, once we know what the provider sold us.';
    }
    case 'CLOSED':
      return 'Nothing is left to do.';
    case 'REJECTED':
      return 'Rejected. The buyer keeps the eSIMs, and nothing is left to do.';
    case 'WITHDRAWN':
      return 'Withdrawn. Nothing is left to do.';
  }
}
