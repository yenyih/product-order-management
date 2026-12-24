import { describe, expect, it } from 'vitest';
import type { Refund, RefundAction, RefundLine } from './endpoints/refunds.ts';
import { refundStep } from './refund-steps.ts';

const line = (changes: Partial<RefundLine> = {}): RefundLine => ({
  id: 'line',
  active: true,
  item: { id: 'item', lineId: '1', sku: 'WEB-1', title: 'China' },
  unit: { id: 'unit', number: 1, status: 'DELIVERED' },
  paidMyr: '17.28',
  buyerRefundMyr: null,
  suggestedRefundMyr: '17.28',
  usage: {
    isIssued: true,
    atRequest: 'NOT_ACTIVATED',
    checkedAt: null,
    profileState: null,
    usedMb: null,
    totalMb: null,
  },
  termination: { result: null, error: null, isOpen: false },
  creditStatus: 'PENDING',
  canRecordCredit: false,
  ...changes,
});

/** A refund that allows `allowed`, and refuses to approve with `refusal`. */
const refund = (
  changes: Partial<Refund>,
  allowed: RefundAction[] = [],
  refusal = { code: 'FORBIDDEN', message: 'Your role may not do this' },
): Refund => ({
  id: 'refund',
  orderId: 'order',
  orderNumber: '1',
  channel: 'WEBSITE',
  externalRefundId: null,
  status: 'REQUESTED',
  reason: '',
  rejectionReason: null,
  requestedAt: '2026-12-25T00:00:00Z',
  decidedAt: null,
  decidedBy: null,
  buyerRefundedAt: null,
  buyerRefundedBy: null,
  paymentReference: null,
  buyerRefundMyr: '0.00',
  actions: (['approve', 'reject', 'check-usage', 'buyer-refunded', 'confirm-units'] as const).map(
    (action) => ({
      action,
      isAllowed: allowed.includes(action),
      refusal: allowed.includes(action) ? null : refusal,
    }),
  ),
  lines: [line()],
  unitsToConfirm: [],
  ...changes,
});

describe('refundStep', () => {
  it('lets an admin decide', () => {
    expect(refundStep(refund({}, ['approve', 'reject', 'check-usage']))).toMatchObject({
      approval: 'YES',
      canReject: true,
      text: expect.stringContaining('approve, or reject') as string,
    });
  });

  it('tells others who decides, and offers nothing', () => {
    expect(refundStep(refund({}))).toEqual({
      approval: 'NO',
      canReject: false,
      canCheck: false,
      mustCheck: false,
      canMarkPaid: false,
      canConfirmUnits: false,
      text: 'An admin decides about this refund.',
    });
  });

  it('asks for a check first, in the words of the API', () => {
    const refusal = { code: 'USAGE_CHECK_NEEDED', message: 'Check first' };
    const step = refundStep(refund({}, ['check-usage', 'reject'], refusal));
    expect(step).toMatchObject({
      approval: 'NO',
      canCheck: true,
      mustCheck: true,
      text: 'Check first.',
    });
  });

  it('allows deciding without knowing the use only if the provider could not say', () => {
    const refusal = { code: 'USAGE_UNKNOWN', message: 'No one knows' };
    expect(refundStep(refund({}, ['reject'], refusal)).approval).toBe('UNKNOWN_USE');
  });

  it('never offers to approve a line without a unit', () => {
    const step = refundStep(
      refund({ lines: [line({ unit: null })] }, ['approve', 'confirm-units']),
    );
    expect(step).toMatchObject({ approval: 'NO', canConfirmUnits: true });
    expect(step.text).toContain('Confirm which eSIMs');
  });

  it('leaves the marketplace’s own refunds to the marketplace', () => {
    const step = refundStep(refund({ channel: 'SHOPEE', externalRefundId: '9' }));
    expect(step.text).toContain('The marketplace decides');
  });

  it('says who pays, and who records the credit', () => {
    expect(refundStep(refund({ status: 'APPROVED' }, ['buyer-refunded'])).text).toMatch(/^Pay the/);
    expect(refundStep(refund({ status: 'APPROVED' })).text).toMatch(/^Finance or an admin pays/);
    const lines = [line({ canRecordCredit: true })];
    expect(refundStep(refund({ status: 'BUYER_REFUNDED', lines })).text).toMatch(/^Claim the/);
    expect(refundStep(refund({ status: 'BUYER_REFUNDED' })).text).toMatch(
      /^Finance or an admin rec/,
    );
  });
});
