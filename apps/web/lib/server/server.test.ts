import { describe, expect, it, vi } from 'vitest';
import { forwardedFor } from './forwarded-for.ts';
import { hidePrivate, keepLogsPrivate } from './private-logs.ts';

describe('forwardedFor', () => {
  it.each([
    [undefined, '127.0.0.1'],
    ['', '127.0.0.1'],
    ['203.0.113.1', '203.0.113.1, 127.0.0.1'],
    ['203.0.113.1, 10.0.0.1', '203.0.113.1, 10.0.0.1, 127.0.0.1'],
  ])('ends with who connected, after %j', (received, expected) => {
    expect(forwardedFor(received, '127.0.0.1')).toBe(expected);
  });
});

describe('hidePrivate', () => {
  const token = 'Ab-_'.repeat(11).slice(0, 43);

  it.each([
    [`GET /order/${token}?a=1`, 'GET /order/[hidden]?a=1'],
    [`http://api:3000/v1/order-page/${token}`, 'http://api:3000/v1/order-page/[hidden]'],
    ['code LPA:1$smdp.example$ABC-1 read', 'code [hidden] read'],
    ['LPA%3A1%24smdp.example%24ABC', '[hidden]'],
    [
      'Failed to proxy http://api:3000/admin/orders?buyerEmail=a%40b.example Error: x',
      'Failed to proxy http://api:3000/admin/orders?[hidden] Error: x',
    ],
  ])('%s', (text, expected) => expect(hidePrivate(text)).toBe(expected));

  it('leaves other lines alone', () => {
    const line = 'GET /orders/0193f0a0-0000-7000-8000-000000000000 failed';
    expect(hidePrivate(line)).toBe(line);
  });
});

it('keepLogsPrivate covers errors and what they hold', () => {
  const error = vi.fn();
  const target = { ...console, error };
  keepLogsPrivate(target);
  target.error('Could not read', new Error(`No answer from /order-page/${'x'.repeat(43)}`));
  expect(error).toHaveBeenCalledTimes(1);
  expect(error.mock.calls[0]![0]).toContain('No answer from /order-page/[hidden]');
});
