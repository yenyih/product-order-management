import { describe, expect, it } from 'vitest';
import type { Attention, Order, Purchase, Unit } from './endpoints/orders.ts';
import { attentionText, purchaseNote } from './purchase-note.ts';

const attempt = (attemptNo: number, state: Partial<Purchase> = {}) =>
  ({
    id: `p${attemptNo}`,
    attemptNo,
    status: 'FAILED',
    failureCode: '5044',
    boughtLateAt: null,
    ...state,
  }) as Purchase;

/** The API gives the latest attempt first. */
const noteOf = (
  purchase: Purchase,
  { others = [], status = 'FAILED', codes = [], refundId = null }: Setting = {},
) => {
  const purchases = [...others, purchase].sort((a, b) => b.attemptNo - a.attemptNo);
  const unit = { status, purchases, refundId } as Unit;
  const order = { attention: codes.map((code) => ({ code })) } as Order;
  return purchaseNote(order, unit, purchase);
};
interface Setting {
  others?: Purchase[];
  status?: Unit['status'];
  codes?: string[];
  refundId?: string | null;
}

const CAUSE = 'the provider has no eSIM card available';
const ADVICE = /buy again|refund/i;

describe('what a purchase says about why it failed', () => {
  it('advises on the latest attempt of a failed unit', () => {
    expect(noteOf(attempt(1))).toBe(`${CAUSE}. Buy again later, or refund the buyer`);
  });

  it('passes over a later attempt that was never sent', () => {
    const cancelled = attempt(2, { status: 'CANCELLED', failureCode: null });
    expect(noteOf(attempt(1), { others: [cancelled] })).toMatch(ADVICE);
  });

  it.each([
    ['an earlier attempt', attempt(1), { others: [attempt(2)] }],
    [
      'the retry worked',
      attempt(1),
      { others: [attempt(2, { status: 'SUCCEEDED' })], status: 'DELIVERED' as const },
    ],
    [
      'the retry is on its way',
      attempt(1),
      { others: [attempt(2, { status: 'SUBMITTED' })], status: 'PURCHASING' as const },
    ],
    ['the unit was cancelled', attempt(1), { status: 'CANCELLED' as const }],
    ['the unit was refunded', attempt(1), { status: 'REFUNDED' as const }],
    ['a refund is about the unit, as it was cancelled', attempt(1), { refundId: 'r1' }],
    [
      'another attempt was sold after all',
      attempt(2),
      { others: [attempt(1, { boughtLateAt: '2026-12-25T00:00:00Z' })] },
    ],
    ['the provider contradicts itself', attempt(1), { codes: ['ESIM_CONFLICT'] }],
  ])('gives only the cause when %s', (_, purchase, setting) => {
    expect(noteOf(purchase, setting)).toBe(CAUSE);
  });

  it('says that an attempt was sold after all', () => {
    const late = attempt(1, { boughtLateAt: '2026-12-25T00:00:00Z' });
    expect(noteOf(late)).toBe(`${CAUSE}. The provider sold it after all`);
    const spare = attempt(1, {
      status: 'SURPLUS',
      failureCode: null,
      boughtLateAt: '2026-12-25T00:00:00Z',
    });
    expect(noteOf(spare)).toBe('the provider sold it after all');
  });

  it('asks for nothing while the provider is still asked', () => {
    const open = attempt(1, { status: 'SUBMITTED', failureCode: '4002' });
    expect(noteOf(open, { status: 'PURCHASING' })).toBe(
      'so far, the provider no longer sells this product. ' +
        'We are still asking the provider, and nothing needs doing yet',
    );
  });

  it('says nothing about an attempt without a failure', () => {
    expect(noteOf(attempt(1, { status: 'SUCCEEDED', failureCode: null }))).toBeUndefined();
  });
});

describe('what "What to do" says about a failed purchase', () => {
  const failed = { code: 'PURCHASE_FAILED', explanation: 'Buy again, or acknowledge it.' };
  const textFor = (actions: string[], ...codes: string[]) => {
    const order = { attention: [failed, ...codes.map((code) => ({ code }))] } as Order;
    return attentionText(order, { ...failed, actions } as Attention);
  };
  const textWith = (...codes: string[]) => textFor(['retry-purchase'], ...codes);

  it('is to buy again, in the words of the API', () => {
    expect(textWith()).toEqual({
      title: 'Buy again: a purchase failed',
      explanation: failed.explanation,
      asksFirst: false,
    });
  });

  it('is only to settle it once the eSIM is cancelled', () => {
    const { title, explanation, asksFirst } = textFor(['acknowledge'], 'CANCELLED_AFTER_PURCHASE');
    expect(title).toBe('Settle it: the purchase of a cancelled eSIM failed');
    expect(explanation).toMatch(/nothing was bought/i);
    expect(asksFirst).toBe(false);
  });

  it('does not say to buy again to who can not see what failed', () => {
    expect(textFor([], 'CANCELLED_AFTER_PURCHASE').title).toBe('Look at it: a purchase failed');
    expect(textWith('CANCELLED_AFTER_PURCHASE').title).toBe('Buy again: a purchase failed');
  });

  it('is to ask the provider first while it contradicts itself', () => {
    const { title, explanation, asksFirst } = textWith('ESIM_CONFLICT');
    expect(asksFirst).toBe(true);
    expect(title).toBe('Ask the provider first: a purchase failed');
    expect(explanation).toMatch(/ask the provider/i);
    expect(`${title} ${explanation}`).not.toMatch(/try again|^buy again/i);
  });

  it('leaves the rest as it is', () => {
    const conflict = { code: 'ESIM_CONFLICT', explanation: 'Two eSIMs.' } as Attention;
    const order = { attention: [conflict] } as Order;
    expect(attentionText(order, conflict).explanation).toBe('Two eSIMs.');
  });
});
