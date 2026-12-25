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

  it.each([...ENDING, 'NOT_FOUND'])('keeps cause and advice apart for %s', (code) => {
    const { cause, advice } = codes.purchaseFailure(code);
    expect(cause).not.toContain(code);
    expect(cause).not.toMatch(/try|refund|top it up|ask the provider|decide/i);
    expect(advice).toMatch(/try|ask|refund|top it up|check|report|decide/i);
  });

  it('puts an unknown code behind a general sentence', () => {
    expect(codes.purchaseFailure('4999')).toEqual({
      cause: 'the provider could not complete it (4999)',
      advice: 'Ask the provider what went wrong',
    });
    expect(codes.purchaseFailure('constructor').cause).toContain('(constructor)');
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

  it.each([
    'CHAT: the refresh token was refused: the seller has to authorise the shop again',
    'CHAT: IllegalRefreshToken',
    'CHAT: the stored tokens cannot be read: is TOKEN_ENCRYPTION_KEY the one they were saved with?',
    'CHAT: error_sign',
    'CHAT: error_partner_key_expired',
    'CHAT: error_auth',
    'CHAT: invalid_access_token',
    'CHAT: invalid_acceess_token',
    'RESET: CHAT: IllegalAccessToken',
  ])('blames our access, and says who has to act: %s', (error) => {
    const text = codes.deliveryFailure(error);
    expect(text).toContain('our access to the shop has a problem');
    expect(text).toMatch(/an admin|whoever runs this system/);
    expect(text).not.toContain('refused it');
    expect(text).not.toContain('.env');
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

  it.each(['CODE_NEEDS_WORK', 'CHANGED_SINCE'])(
    'asks for the provider first in %s while it contradicts itself',
    (code) => {
      const linesWith = (details: string[], open: string[] = []) =>
        codes.errorText(new ApiError(409, code, 'No', details), [], open).lines;
      const askFirst = 'Ask the provider first: a purchase failed';
      // The API names only what it was asked about, so the rest comes from the page.
      expect(linesWith(['PURCHASE_FAILED'], ['PURCHASE_FAILED', 'ESIM_CONFLICT'])).toEqual([
        askFirst,
      ]);
      expect(linesWith(['PURCHASE_FAILED', 'ESIM_CONFLICT'])).toEqual([
        askFirst,
        codes.ATTENTION.ESIM_CONFLICT,
      ]);
      expect(linesWith(['PURCHASE_FAILED'], ['PURCHASE_FAILED'])).toEqual([
        codes.ATTENTION.PURCHASE_FAILED,
      ]);
    },
  );

  it('says who can go on after a listing was changed by someone else', () => {
    const error = new ApiError(409, 'VERSION_CHANGED', 'Look at it again');
    const { text, lines } = codes.errorText(error);
    expect(text).toMatch(/^Someone else .* is still here: .* reload/);
    expect(lines).toEqual([]);
  });

  it('lists everything that the server found wrong with a listing', () => {
    const details = [{ code: 'EMPTY', message: 'No variations' }, { code: 'PRICE_RATIO' }, null];
    const error = new ApiError(409, 'LISTING_INVALID', 'It cannot be published', details);
    expect(codes.errorText(error).lines).toEqual(['No variations']);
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

  it.each([
    ['Too small: expected string to have >=1 characters', 'Fill this in'],
    ['Invalid input: expected string, received undefined', 'Fill this in'],
    ['Too big: expected string to have <=500 characters', 'Use at most 500 characters'],
    ['Use text with at most 2 decimals, such as "17.28"', 'Enter an amount such as 17.28'],
    ['Too big: expected number to be <=10000', 'Use 10000 or less'],
    ['Invalid email address', 'Invalid email address'],
    ['Each id can be named once', 'Each id can be named once'],
  ])('says “%s” in plain words', (message, plain) => {
    const details = [{ path: 'reason', message }];
    const error = new ApiError(400, 'INVALID_INPUT', 'The request is not valid', details);
    expect(codes.fieldErrors(error).get('reason')).toBe(plain);
    expect(codes.errorText(error).lines).toEqual([plain]);
  });

  it('does not repeat an error of the page itself', () => {
    expect(codes.errorText(new TypeError('x is undefined')).text).not.toContain('undefined');
  });

  const broken = (code: string, message: string, productCodes: string[]) => ({
    listingId: '1',
    channel: 'SHOPEE',
    title: 'China Daily',
    violation: { code, message, productCodes },
    highest: { productCode: 'H', sku: 'SHP-H', variation: '3GB, 12 Days', priceMyr: '1150.00' },
    lowest: { productCode: 'L', sku: 'SHP-L', variation: '1GB, 4 Days', priceMyr: '17.28' },
  });

  it('names both variations and the limit for a price range that is too wide', () => {
    const error = new ApiError(409, 'PRICE_RATIO', 'Too far above', [
      broken('PRICE_RATIO', 'Highest price 1150.00 is more than 7.5× the lowest price 17.28', []),
    ]);
    const { text, lines } = codes.errorText(error);
    expect(text).toMatch(/nothing is saved/i);
    expect(lines).toEqual([
      '“China Daily” on Shopee: 3GB, 12 Days would cost MYR 1,150.00, and 1GB, 4 Days MYR 17.28. ' +
        'The dearest may cost at most 7.5 times the cheapest.',
    ]);
  });

  it('says how many variations a listing has, and how many would be allowed', () => {
    const error = new ApiError(409, 'TOO_MANY_VARIATIONS', 'More than that', [
      broken('TOO_MANY_VARIATIONS', '48 variations, the limit is 40', ['a', 'b']),
    ]);
    expect(codes.errorText(error).lines).toEqual([
      '“China Daily” on Shopee: 48 variations, the limit is 40.',
    ]);
  });

  it('leaves the products below cost to what lists them with the question', () => {
    const error = new ApiError(409, 'BELOW_COST', 'Confirm them', [{ productCode: 'A' }]);
    const { text, lines } = codes.errorText(error);
    expect(text).toMatch(/below what the eSIMs cost.*nothing is saved/i);
    expect(lines).toEqual([]);
  });

  it('says in other words that prices can’t be sent again', () => {
    expect(codes.errorText(new ApiError(409, 'NOTHING_FAILED', 'x')).text).toMatch(/meanwhile/);
  });
});
