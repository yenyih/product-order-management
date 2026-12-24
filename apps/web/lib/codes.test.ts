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

describe('why a purchase failed', () => {
  // Every code of docs/provider-api.md is in one of these two lists, so that a new one is noticed.
  // These can end a purchase, an order, a termination or a usage check:
  const ENDING = [
    ...['1003', '2000', '2001', '2003', '2004', '0429', '5000'],
    ...['4000', '4001', '4002', '4009', '4010', '4013', '5013', '5044'],
    // Usage, then termination.
    ...['4068', '5002', '5005'],
    ...['5001', '5003', '6001'],
  ];
  // Only from paging through a list, or from asking for orders by nothing.
  const NOT_ENDING = ['1004', '5032', '5037'];

  it('knows every code of the provider document', () => {
    const file = new URL('../../../docs/provider-api.md', import.meta.url);
    const document = readFileSync(file, 'utf8');
    const found = document.matchAll(/(?:^\| |`)(\d{4})(?= \||`)/gm);
    const inDocument = new Set([...found].map(([, code]) => code!));
    inDocument.delete('0000');
    expect([...inDocument].sort()).toEqual([...ENDING, ...NOT_ENDING].sort());
  });

  it.each([...ENDING, 'NOT_FOUND'])('says what to do about %s', (code) => {
    const text = codes.purchaseFailure(code);
    expect(text).not.toContain(code);
    expect(text).toMatch(/try|ask|refund|top it up|check|report|decide/i);
  });

  it('puts an unknown code behind a general sentence', () => {
    expect(codes.purchaseFailure('4999')).toBe(
      'the provider could not complete it. Ask the provider what went wrong (4999)',
    );
    expect(codes.purchaseFailure('constructor')).toContain('(constructor)');
  });
});

describe('why a message was not sent', () => {
  it.each([
    ['CHAT: TimeoutError', 'did not answer in time'],
    ['CHAT: UND_ERR_CONNECT_TIMEOUT', 'did not answer in time'],
    ['CHAT: ETIMEDOUT', 'did not answer in time'],
    ['CHAT: ECONNREFUSED', 'could not be reached'],
    ['CHAT: ENOTFOUND', 'could not be reached'],
    ['CHAT: UND_ERR_SOCKET', 'could not be reached'],
    ['CHAT: TypeError', 'could not be reached'],
    ['CHAT: HTTP 500', 'was not working (HTTP 500)'],
    ['CHAT: error_server', 'was not working (error_server)'],
    ['CHAT: error_rate_limit', 'was not working (error_rate_limit)'],
    ['CHAT: ApiCallLimit', 'was not working (ApiCallLimit)'],
    ['CHAT: unreadable response', 'could not be read'],
    ['CHAT: another worker is still renewing it', 'our access to the marketplace'],
    ['CHAT: unknown error', 'something went wrong'],
    ['RESET: CHAT: TimeoutError', 'did not answer in time'],
  ])('%s', (error, part) => {
    const text = codes.deliveryFailure(error);
    expect(text).toContain(part);
    expect(text).not.toContain('refused');
  });

  it('calls the marketplace’s own error a refusal', () => {
    expect(codes.deliveryFailure('CHAT: error_param')).toBe(
      'the marketplace’s chat refused it (error_param)',
    );
    expect(codes.deliveryFailure('CHAT: HTTP 403')).toBe(
      'the marketplace’s chat refused it (HTTP 403)',
    );
  });

  it('says it for email too', () => {
    expect(codes.deliveryFailure('RESET: MAIL_HTTP_500')).toBe('the mail service refused it (500)');
    expect(codes.deliveryFailure('RESET: ')).toBe('no reason given');
  });
});

it('turns texts into options', () => {
  expect(codes.optionsOf({ A: 'First', B: ['Second', 'good'] }, 'All')).toEqual([
    ['', 'All'],
    ['A', 'First'],
    ['B', 'Second'],
  ]);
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

  it('puts what belongs to a field there, and lists the rest', () => {
    const details = [
      { path: 'lines.1.buyerRefundMyr', message: 'Use text' },
      { path: 'lines.1.buyerRefundMyr', message: 'Too long' },
      { path: 'unitIds', message: 'Use text' },
    ];
    const error = new ApiError(400, 'INVALID_INPUT', 'The request is not valid', details);
    expect(codes.fieldErrors(error)).toEqual(
      new Map([
        ['lines.1.buyerRefundMyr', 'Use text. Too long'],
        ['unitIds', 'Use text'],
      ]),
    );
    expect(codes.errorText(error, ['lines.1.buyerRefundMyr']).lines).toEqual(['Use text']);
    expect(codes.fieldErrors(new ApiError(409, 'X', 'No', details))).toEqual(new Map());
  });

  it('does not repeat an error of the page itself', () => {
    expect(codes.errorText(new TypeError('x is undefined')).text).not.toContain('undefined');
  });
});
