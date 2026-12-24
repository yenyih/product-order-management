/// <reference types="node" />
// Node only: exported as '@esim/domain/signature' so the browser entry never loads node:crypto.
import { createHash, timingSafeEqual } from 'node:crypto';

function flatten(value: unknown, path: string, pairs: string[]): void {
  if (value === null || value === undefined || value === '') return;
  if (typeof value !== 'object') {
    pairs.push(path + String(value));
    return;
  }
  // Array indexes become path segments, such as data.data.0.iccid.
  for (const [key, child] of Object.entries(value)) {
    flatten(child, path ? `${path}.${key}` : key, pairs);
  }
}

export function signatureBase(body: unknown): string {
  const pairs: string[] = [];
  if (typeof body === 'object' && body !== null) {
    for (const [key, value] of Object.entries(body)) {
      if (key !== 'sign') flatten(value, key, pairs);
    }
  }
  // The default sort compares UTF-16 code units, which is ASCII order.
  return pairs.sort().join('');
}

export function signProvider(body: unknown, secret: string): string {
  return createHash('md5')
    .update(secret + signatureBase(body) + secret, 'utf8')
    .digest('hex');
}

export function verifyProvider(body: { sign?: string }, secret: string): boolean {
  try {
    if (!secret || typeof body.sign !== 'string') return false;
    const expected = Buffer.from(signProvider(body, secret));
    const actual = Buffer.from(body.sign);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    // A null or cyclic body is simply not a signed one.
    return false;
  }
}
