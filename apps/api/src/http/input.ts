import { money, toText } from '@esim/domain';
import { z } from 'zod';

/** Without control characters and broken Unicode, which PostgreSQL refuses or changes. */
export const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cs}]*$/u, 'Has characters that are not allowed');

/** The range keeps out typing errors, and years that PostgreSQL can't read. */
export const time = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .refine((date) => date.getUTCFullYear() >= 2000 && date.getUTCFullYear() < 2100, 'Not a likely time');

export const id = z.uuid();

/** A yes or no in a query. */
export const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

/** Ids of things to act on together. */
export const distinctIds = z
  .array(id)
  .min(1)
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, 'Each id can be named once');

/** Text in, and text out with exactly 2 decimals. */
export const amount = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,2})?$/, {
    error: 'Use text with at most 2 decimals, such as "17.28"',
    // What follows is done only to amounts that can be read.
    abort: true,
  })
  .transform((value) => toText(money(value)));

/** A rate or a percentage in that range, as text with at most 6 decimals. */
export const rate = (min: string, max: string) =>
  z
    .string()
    .regex(/^\d{1,6}(\.\d{1,6})?$/, {
      error: 'Use text with at most 6 decimals, such as "4.05"',
      abort: true,
    })
    .refine(
      (value) => money(value).greaterThanOrEqualTo(min) && money(value).lessThanOrEqualTo(max),
      `Use a number from ${min} to ${max}`,
    )
    .transform((value) => money(value).toFixed());
