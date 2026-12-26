import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isLazadaPush, isShopeePush, signLazada, signShopee } from './signing.js';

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

describe('signLazada', () => {
  it('gives the signature of the documented example', () => {
    // https://open.lazada.com/apps/doc/doc?nodeId=10451&docId=108069
    const params = {
      app_key: '123456',
      access_token: 'test',
      timestamp: '1517820392000',
      sign_method: 'sha256',
      order_id: '1234',
    };
    expect(signLazada('helloworld', '/order/get', params)).toBe(
      '4190D32361CFB9581350222F345CB77F3B19F0E31D162316848A2C1FFD5FAB4A',
    );
  });

  it('sorts names as ASCII, capitals first', () => {
    const base = '/xB1a2b3';
    const expected = createHmac('sha256', KEY).update(base).digest('hex').toUpperCase();
    expect(signLazada(KEY, '/x', { b: '3', a: '2', B: '1' })).toBe(expected);
  });
});

describe('isLazadaPush', () => {
  const body = Buffer.from('{"seller_id":"1234567", "message_type":0}');
  const signature = hmac(`123456${body}`);

  it('takes the signature over the app key and the exact body', () => {
    expect(isLazadaPush('123456', KEY, body, signature)).toBe(true);
    expect(isLazadaPush('654321', KEY, body, signature)).toBe(false);
    expect(isLazadaPush('123456', 'other', body, signature)).toBe(false);
    expect(isLazadaPush('123456', KEY, Buffer.from('{}'), signature)).toBe(false);
    expect(isLazadaPush('123456', KEY, body, undefined)).toBe(false);
  });
});
