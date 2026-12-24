// How marketplaces write their values, and reading them safely.
import { type Decimal, fromWireNumber, money, toText } from '@esim/domain';
import { z } from 'zod';
import { isLikelyTime } from '../clock.js';
import { MarketplaceError } from './channel-adapter.js';

// The third argument is part of JavaScript since Node 21, but not yet of TypeScript's own types.
type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

/**
 * As JSON.parse, but a whole number too large for JavaScript becomes text, with all its digits.
 * Ids can be that large.
 */
export function parseJson(text: string): unknown {
  const keepDigits: Reviver = (_, value, context) =>
    typeof value === 'number' &&
    !Number.isSafeInteger(value) &&
    context?.source &&
    /^-?\d+$/.test(context.source)
      ? context.source
      : value;
  return JSON.parse(text, keepDigits);
}

/**
 * Ids are numbers in some replies and text in others. A number too large for JavaScript is refused:
 * it has already lost its last digits, unless `parseJson` read it.
 */
export const idText = z
  .union([z.string(), z.int()])
  .transform(String)
  .pipe(z.string().min(1).max(200));

/** The id of an order or a refund. It ends up in job names and logs, so it has to be plain. */
export const plainId = idText.pipe(z.string().regex(/^[\w-]{1,64}$/));

/** An amount, as a JSON number or as text. */
export const amount = z
  .union([z.number(), z.string().regex(/^-?\d{1,12}(\.\d{1,6})?$/)])
  .transform((value): Decimal => (typeof value === 'number' ? fromWireNumber(value) : money(value)));

export const unixSeconds = z.number().transform((value) => new Date(value * 1000)).refine(isLikelyTime);

/** Reads part of a reply. The error names no values: they can be personal. */
export function read<T>(call: string, schema: z.ZodType<T>, value: unknown): T {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  const fields = [...new Set(error.issues.map(({ path }) => path.join('.')))].slice(0, 3);
  throw new MarketplaceError(call, `unreadable response: ${fields.join(', ') || 'no content'}`);
}

/** A name we can greet. Marketplaces mask personal details with asterisks. */
export function shownName(value: string | null | undefined): string | null {
  const name = value?.trim();
  return !name || name.includes('*') ? null : name;
}

/** UNCONFIRMED: neither marketplace documents what its placeholder addresses look like. */
const RELAY = /@(?:[\w-]+\.)*(?:shopee|lazada)[\w-]*\.[a-z.]+$/i;
const EMAIL = /^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/;

/** An address that reaches the buyer, or null for a masked one or the marketplace's own. */
export function realEmail(value: string | null | undefined): string | null {
  const email = value?.trim() ?? '';
  return EMAIL.test(email) && !RELAY.test(email) ? email : null;
}

// Part of JavaScript since Node 21, but not yet of TypeScript's own types.
const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => unknown };

/** For a price that has to be a JSON number: its digits as they are, never through a float. */
export const priceNumber = (priceMyr: string) => rawJSON(toText(money(priceMyr)));

/** Real ids are numbers. The seed's made-up ones are text. */
export const idNumber = (id: string) => (/^\d{1,19}$/.test(id) ? rawJSON(String(BigInt(id))) : id);

export const chunksOf = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

/** One after the other, so that a marketplace's rate limit isn't hit. */
export async function inOrder<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const [first, ...rest] = items;
  if (first === undefined) return [];
  const result = await run(first);
  return [result, ...(await inOrder(rest, run))];
}
