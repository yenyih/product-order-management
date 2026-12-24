import { z } from 'zod';

/** What every list takes. A list never returns more than 100 rows. */
export const limit = z.coerce.number().int().min(1).max(100).default(50);

export interface Page<T> {
  items: T[];
  /** Null on the last page. */
  nextCursor: string | null;
}

/** Where a page ends in a list ordered by time and then by id. */
export interface TimeCursor {
  at: Date;
  id: string;
}

const TIME_CURSOR = z.tuple([z.iso.datetime(), z.uuid()]);

export const encodeCursor = ({ at, id }: TimeCursor) =>
  Buffer.from(JSON.stringify([at.toISOString(), id])).toString('base64url');

export const timeCursor = z.string().transform((value, context): TimeCursor => {
  try {
    const [at, id] = TIME_CURSOR.parse(JSON.parse(Buffer.from(value, 'base64url').toString()));
    return { at: new Date(at), id };
  } catch {
    context.addIssue({ code: 'custom', message: 'Not a cursor of this list' });
    return z.NEVER;
  }
});

/** `rows` holds one more than `limit` if there is another page. */
export function pageOf<T>(rows: T[], limit: number, cursorOf: (last: T) => string): Page<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? cursorOf(items.at(-1)!) : null };
}

/** The pattern for texts that hold `search`. In it, `%`, `_` and `\` stand for themselves. */
export const containing = (search: string) => `%${search.replace(/[\\%_]/g, '\\$&')}%`;
