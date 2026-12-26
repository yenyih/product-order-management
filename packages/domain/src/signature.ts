/// <reference types="node" />
// Node only: exported as '@esim/domain/signature' so the browser entry never loads node:crypto.
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Anyone can send a body to be checked, and each value is signed together with its full path, so a
 * long key makes a small body huge. These caps leave room for a genuine event of 1 MB, which comes
 * to about 1.3 million characters, 50,000 values and 5 levels.
 */
const MAX_LENGTH = 2 * 1024 * 1024;
/** Lists, objects and empty values count too. */
const MAX_VALUES = 100_000;
const MAX_DEPTH = 16;

const SIGN = /^[0-9a-f]{32}$/;

/** The body is past what a genuine event can be, so it is neither signed nor accepted. */
export class SignatureLimitError extends Error {
  override name = 'SignatureLimitError';

  constructor() {
    super('The body is too large to sign');
  }
}

/** Throws SignatureLimitError past the caps, before it has built any long text. */
export function signatureBase(body: unknown): string {
  const pairs: string[] = [];
  let length = 0;
  let values = 0;
  const open = [{ value: body, path: '', depth: 0 }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { value, path, depth } = next;
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'object') {
      if (depth === 0) continue;
      const text = String(value);
      length += path.length + text.length;
      if (length > MAX_LENGTH) throw new SignatureLimitError();
      pairs.push(path + text);
      continue;
    }
    // A long list is refused before its indexes are listed.
    const count = Array.isArray(value) ? value.length : 0;
    if (depth === MAX_DEPTH || values + count > MAX_VALUES) throw new SignatureLimitError();
    // Array indexes become path segments, such as data.data.0.iccid.
    const keys = Object.keys(value);
    values += keys.length;
    if (values > MAX_VALUES) throw new SignatureLimitError();
    for (const key of keys) {
      if (depth === 0 && key === 'sign') continue;
      const child = (value as Record<string, unknown>)[key];
      open.push({ value: child, path: path ? `${path}.${key}` : key, depth: depth + 1 });
    }
  }
  // The default sort compares UTF-16 code units, which is ASCII order.
  return pairs.sort().join('');
}

/** Throws SignatureLimitError for a body that `verifyProvider` would refuse for its size. */
export function signProvider(body: unknown, secret: string): string {
  return createHash('md5')
    .update(secret + signatureBase(body) + secret, 'utf8')
    .digest('hex');
}

export function verifyProvider(body: { sign?: string }, secret: string): boolean {
  try {
    // First, as it costs nothing.
    if (!secret || typeof body.sign !== 'string' || !SIGN.test(body.sign)) return false;
    return timingSafeEqual(Buffer.from(signProvider(body, secret)), Buffer.from(body.sign));
  } catch {
    // A null, cyclic or oversized body is simply not a signed one.
    return false;
  }
}
