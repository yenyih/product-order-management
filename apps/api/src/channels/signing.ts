import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX_SHA256 = /^[0-9a-f]{64}$/i;

const hmac = (key: string, ...parts: (string | Buffer)[]) => {
  const sum = createHmac('sha256', key);
  parts.forEach((part) => sum.update(part));
  return sum.digest();
};

/** Whether `signature` is the hex HMAC-SHA256 of `parts`. A malformed one costs no hashing. */
function isSigned(signature: string | undefined, key: string, ...parts: (string | Buffer)[]) {
  if (!key || !signature || !HEX_SHA256.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, 'hex'), hmac(key, ...parts));
}

/**
 * Shopee: https://open.shopee.com/developer-guide/16 (Signature calculation). A public call, such
 * as renewing a token, has no access token and no shop id.
 */
export function signShopee(
  partnerKey: string,
  { partnerId, path, timestamp, accessToken = '', shopId = '' }: ShopeeCall,
): string {
  const base = `${partnerId}${path}${timestamp}${accessToken}${shopId}`;
  return hmac(partnerKey, base).toString('hex');
}
export interface ShopeeCall {
  partnerId: string;
  path: string;
  /** In seconds. */
  timestamp: number;
  accessToken?: string;
  shopId?: string;
}

/** https://open.shopee.com/developer-guide/18 (Push Authorization). */
export const isShopeePush = (
  partnerKey: string,
  pushUrl: string,
  rawBody: Buffer,
  signature: string | undefined,
) => isSigned(signature, partnerKey, `${pushUrl}|`, rawBody);

/** https://open.lazada.com/apps/doc/doc?nodeId=10400&docId=108068. `path` is the call's name. */
export function signLazada(appSecret: string, path: string, params: Record<string, string>): string {
  // The default sort compares UTF-16 code units, which is ASCII order.
  const pairs = Object.keys(params).sort().map((name) => name + params[name]);
  return hmac(appSecret, path + pairs.join('')).toString('hex').toUpperCase();
}

/** https://open.lazada.com/apps/doc/doc?nodeId=29524&docId=120168 (Authorization). */
export const isLazadaPush = (
  appKey: string,
  appSecret: string,
  rawBody: Buffer,
  signature: string | undefined,
) => isSigned(signature, appSecret, appKey, rawBody);
