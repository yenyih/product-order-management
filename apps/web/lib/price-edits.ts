import { money, toText } from '@esim/domain';
import type { PriceChange, PriceRow } from './endpoints/prices.ts';

// The prices that someone has changed on the screen and not saved yet, on every page of the list.

export interface Edit {
  /**
   * The product as whoever typed knew it. Only for the note that someone else has changed it since.
   */
  first: PriceRow;
  /** As it was last read. What counts as a change is decided against this. */
  row: PriceRow;
  /** As typed, or null to remove the override. */
  next: string | null;
}

/** By product, in the order they were made. */
export type Edits = Readonly<Record<string, Edit>>;
/** What to make of the edits as they are by then. */
export type Update = (edits: Edits) => Edits;

/** What an edit comes to. All that is said, counted and sent follows from this. */
export interface Standing {
  /** What to send. Undefined if saving it would change nothing, or can't be done. */
  change?: PriceChange;
  /** Why it can't be saved. */
  problem?: string;
  /** There is one of the two. */
  isPending: boolean;
  /** What buyers will see once the change is saved. */
  price?: string;
  /** Someone else has set another override since. Saving this one replaces that. */
  isOvertaken: boolean;
}

/** As the API takes it. */
const isAmount = (text: string) =>
  /^\d{1,10}(\.\d{1,2})?$/.test(text) &&
  money(text).greaterThanOrEqualTo('0.01') &&
  money(text).lessThanOrEqualTo('99999.99');

function problemOf({ row, next }: Edit): string | undefined {
  if (next === null || isAmount(next)) return undefined;
  if (next === '') {
    return row.overrideMyr === null ? undefined : 'Enter a price, or press “Remove override”.';
  }
  return 'Enter an amount from 0.01 to 99999.99, such as 17.28.';
}

const isSame = (a: string | null, b: string | null) =>
  a === null || b === null ? a === b : money(a).equals(money(b));

export function standingOf(edit: Edit): Standing {
  const { first, row } = edit;
  const problem = problemOf(edit);
  const isTheirs = !isSame(row.overrideMyr, first.overrideMyr);
  if (problem) return { problem, isPending: true, isOvertaken: isTheirs };
  // An empty field where there is no override.
  const overrideMyr = edit.next === '' ? null : edit.next;
  if (isSame(overrideMyr, row.overrideMyr)) return { isPending: false, isOvertaken: false };
  return {
    change: { productId: row.productId, overrideMyr },
    isPending: true,
    price: overrideMyr === null ? row.defaultMyr : toText(money(overrideMyr)),
    isOvertaken: isTheirs,
  };
}

/** Those that are changed, or can't be saved. */
export const pendingOf = (edits: Edits): Edit[] =>
  Object.values(edits).filter((edit) => standingOf(edit).isPending);
export const isPending = (edits: Edits): boolean => pendingOf(edits).length > 0;
export const changesOf = (edits: Edits): PriceChange[] =>
  Object.values(edits).flatMap((edit) => standingOf(edit).change ?? []);

function read(edit: Edit, row: PriceRow): Edit | null {
  if (row.readAt < edit.row.readAt) return edit;
  const now = { ...edit, row };
  const hasMoved = !isSame(row.overrideMyr, edit.row.overrideMyr);
  // It said what was there already: saved, or typed back. So it is finished, and the price that
  // someone has set since is not to be replaced by it. Until then it stays as it was typed, as there
  // may be more to come.
  if (hasMoved && !standingOf(edit).isPending) return null;
  // What was typed is there now, such as after a lost answer. So it is known.
  return hasMoved && !standingOf(now).isPending ? { ...now, first: row } : now;
}

/** Takes in what was read since. A row that was asked for earlier than what is known doesn't count. */
export function withRead(edits: Edits, rows: PriceRow[]): Edits {
  const byProduct = new Map(rows.map((row) => [row.productId, row]));
  return Object.fromEntries(
    Object.entries(edits).flatMap(([id, edit]) => {
      const row = byProduct.get(id);
      const now = row ? read(edit, row) : edit;
      return now ? [[id, now]] : [];
    }),
  );
}

/** `row` or, if that is newer, what is known of the product from elsewhere in the list. */
export const rowOf = (edits: Edits, row: PriceRow): PriceRow => {
  const known = edits[row.productId]?.row;
  return known && known.readAt > row.readAt ? known : row;
};

function withEdit(edits: Edits, shown: PriceRow, next: string | null): Edits {
  const row = rowOf(edits, shown);
  return { ...edits, [row.productId]: { first: edits[row.productId]?.first ?? row, row, next } };
}

export const undo = (edits: Edits, productId: string): Edits =>
  Object.fromEntries(Object.entries(edits).filter(([id]) => id !== productId));
export const typeIn = (edits: Edits, row: PriceRow, text: string): Edits =>
  // Nothing is entered then, and nothing has to go.
  text === '' && rowOf(edits, row).overrideMyr === null
    ? undo(edits, row.productId)
    : withEdit(edits, row, text);
export const remove = (edits: Edits, row: PriceRow): Edits => withEdit(edits, row, null);

/** Whether both texts are the same number, such as "4.1" and "4.10". Others have to be equal. */
export const isSameNumber = (a: string, b: string): boolean =>
  [a, b].every((text) => /^\d+(\.\d+)?$/.test(text)) ? money(a).equals(money(b)) : a === b;
