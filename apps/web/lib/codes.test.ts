import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiError } from './api.ts';
import * as codes from './codes.ts';

const read = (path: string) => readFileSync(new URL(`../../api/${path}`, import.meta.url), 'utf8');
const schema = read('prisma/schema.prisma');
const enumOf = (name: string) => {
  const body = new RegExp(`^enum ${name} \\{([^}]*)\\}`, 'm').exec(schema)![1]!;
  return body.match(/^ {2}[A-Z_]+$/gm)!.map((line) => line.trim());
};

describe('every code of the API has a text', () => {
  it.each([
    ['Channel', codes.CHANNELS],
    ['Role', codes.ROLES],
    ['OrderStatus', codes.ORDER_STATUS],
    ['UnitStatus', codes.UNIT_STATUS],
    ['PurchaseStatus', codes.PURCHASE_STATUS],
    ['RefundStatus', codes.REFUND_STATUS],
    ['UsageAtRequest', codes.USAGE],
    ['CreditStatus', codes.CREDIT_STATUS],
    ['FinanceState', codes.FINANCE_STATE],
    ['DeliveryMedium', codes.DELIVERY_MEDIUM],
    ['DeliveryStatus', codes.DELIVERY_STATUS],
    ['FetchKind', codes.FETCH_KIND],
  ])('%s', (name, texts) => {
    expect(Object.keys(texts).sort()).toEqual(enumOf(name).sort());
  });

  it('what needs attention', () => {
    const known = read('src/orders/attention.ts').match(/^ {2}[A-Z_]+(?=: \{$)/gm)!;
    expect(known.length).toBeGreaterThan(10);
    expect(Object.keys(codes.ATTENTION).sort()).toEqual(known.map((code) => code.trim()).sort());
  });

  it('how ending an eSIM went', () => {
    const source = read('src/refunds/refund-checks.service.ts');
    const known = /type TerminationResult = ([^;]+);/.exec(source)![1]!.match(/[A-Z_]+/g)!;
    [...known, 'FAILED'].forEach((code) =>
      expect(codes.terminationText(code)).not.toContain('Unknown'),
    );
  });
});

it('names a code that is new, instead of hiding it', () => {
  expect(codes.labelOf(codes.ORDER_STATUS, 'LOST')).toEqual(['Unknown (LOST)', 'neutral']);
  expect(codes.attentionTitle('constructor')).toBe('Unknown (constructor)');
});

it('says why a purchase or a message failed', () => {
  expect(codes.purchaseFailure('4010')).toContain('balance');
  expect(codes.purchaseFailure('4999')).toBe('the provider answered 4999');
  expect(codes.deliveryFailure('RESET: MAIL_HTTP_500')).toBe('the mail service refused it (500)');
  expect(codes.deliveryFailure('RESET: ')).toBe('no reason given');
});

describe('errorText', () => {
  it('is the message of the API', () => {
    const error = new ApiError(409, 'NOTHING_TO_BUY', 'No unit is on hold');
    expect(codes.errorText(error)).toEqual({ text: 'No unit is on hold.', lines: [] });
  });

  it('turns codes in the details into words', () => {
    const error = new ApiError(409, 'CODE_NEEDS_WORK', 'Something about PURCHASE_FAILED', [
      'PURCHASE_FAILED',
    ]);
    const { text, lines } = codes.errorText(error);
    expect(text).not.toContain('PURCHASE_FAILED');
    expect(lines).toEqual([codes.ATTENTION.PURCHASE_FAILED]);
  });

  it('says what is wrong with the input', () => {
    const details = [{ path: 'lines.0.buyerRefundMyr', message: 'Use text' }, null];
    const error = new ApiError(400, 'INVALID_INPUT', 'The request is not valid', details);
    expect(codes.errorText(error).lines).toEqual(['Use text']);
  });

  it('does not repeat an error of the page itself', () => {
    expect(codes.errorText(new TypeError('x is undefined')).text).not.toContain('undefined');
  });
});
