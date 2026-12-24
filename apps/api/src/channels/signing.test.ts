import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isShopeePush, signShopee } from './signing.js';

const KEY = 'partner-key';
const hmac = (base: string) => createHmac('sha256', KEY).update(base).digest('hex');

describe('signShopee', () => {
  // The base strings are the examples of https://open.shopee.com/developer-guide/16. It gives no
  // key for its example signature, so the signature itself can't be checked against it.
  it('signs a shop call as documented', () => {
    const call = {
      partnerId: '2001887',
      path: '/api/v2/shop/get_shop_info',
      timestamp: 1655714431,
      accessToken: '59777174636562737266615546704c6d',
      shopId: '14701711',
    };
    expect(signShopee(KEY, call)).toBe(
      hmac('2001887/api/v2/shop/get_shop_info165571443159777174636562737266615546704c6d14701711'),
    );
  });

  it('signs a public call without a token or shop', () => {
    const path = '/api/v2/public/get_shops_by_partner';
    expect(signShopee(KEY, { partnerId: '2001887', path, timestamp: 1655714431 })).toBe(
      hmac('2001887/api/v2/public/get_shops_by_partner1655714431'),
    );
  });
});

describe('isShopeePush', () => {
  const url = 'https://api.example.com/webhooks/shopee';
  const body = Buffer.from('{"shop_id": 123,  "code": 3}');
  const signature = hmac(`${url}|${body}`);

  it('takes the signature over the address and the exact body', () => {
    expect(isShopeePush(KEY, url, body, signature)).toBe(true);
  });

  it.each([
    ['no signature', undefined],
    ['an empty one', ''],
    ['a short one', signature.slice(1)],
    ['a long one', `${signature}0`],
    ['one that is not hex', 'z'.repeat(64)],
    ['one for another body', hmac(`${url}|{"shop_id":123,"code":3}`)],
    ['one for another address', hmac(`https://elsewhere.example|${body}`)],
  ])('refuses %s', (_, wrong) => {
    expect(isShopeePush(KEY, url, body, wrong)).toBe(false);
  });

  it('refuses everything without a key', () => {
    const unkeyed = createHmac('sha256', '').update(`${url}|${body}`).digest('hex');
    expect(isShopeePush('', url, body, unkeyed)).toBe(false);
  });
});
