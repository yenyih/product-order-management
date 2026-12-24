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
