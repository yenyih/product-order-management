import { money, toText } from '@esim/domain';
import type { PriceChange, PriceRow } from './endpoints/prices.ts';

// The prices that someone has changed on the screen and not saved yet, on every page of the list.

export interface Edit {
  /** The product as it was when it was first changed. */
  row: PriceRow;
  /** As typed, or null to remove the override. */
  next: string | null;
}

/** By product, in the order they were made. */
export type Edits = Readonly<Record<string, Edit>>;

const withEdit = (edits: Edits, row: PriceRow, next: string | null): Edits => ({
  ...edits,
  [row.productId]: { row: edits[row.productId]?.row ?? row, next },
});

export const typeIn = (edits: Edits, row: PriceRow, text: string): Edits =>
  withEdit(edits, row, text);
export const remove = (edits: Edits, row: PriceRow): Edits => withEdit(edits, row, null);
export const undo = (edits: Edits, productId: string): Edits =>
  Object.fromEntries(Object.entries(edits).filter(([id]) => id !== productId));

/** As the API takes it. */
const isAmount = (text: string) =>
  /^\d{1,10}(\.\d{1,2})?$/.test(text) &&
  money(text).greaterThanOrEqualTo('0.01') &&
  money(text).lessThanOrEqualTo('99999.99');

/** Why it can't be saved. */
export function problemOf({ row, next }: Edit): string | undefined {
  if (next === null || isAmount(next)) return undefined;
  if (next === '') {
    return row.overrideMyr === null ? undefined : 'Enter a price, or press “Remove override”.';
  }
  return 'Enter an amount from 0.01 to 99999.99, such as 17.28.';
}

/** Whether both texts are the same number, such as "4.1" and "4.10". Others have to be equal. */
export const isSameNumber = (a: string, b: string): boolean =>
  [a, b].every((text) => /^\d+(\.\d+)?$/.test(text)) ? money(a).equals(money(b)) : a === b;

const isSame = (a: string | null, b: string | null) =>
  a === null || b === null ? a === b : money(a).equals(money(b));

/** Whether saving it changes anything. */
function isChange(edit: Edit): boolean {
  const { row, next } = edit;
  if (problemOf(edit)) return false;
  return !isSame(next === '' ? null : next, row.overrideMyr);
}

export const changesOf = (edits: Edits): PriceChange[] =>
  Object.values(edits)
    .filter(isChange)
    .map(({ row, next }) => ({ productId: row.productId, overrideMyr: next }));

/** Those that can't be saved. */
export const problems = (edits: Edits): Edit[] => Object.values(edits).filter(problemOf);

/** Those that are changed, or can't be saved. */
export const pendingOf = (edits: Edits): Edit[] =>
  Object.values(edits).filter((edit) => isChange(edit) || problemOf(edit));
export const isPending = (edits: Edits): boolean => pendingOf(edits).length > 0;

/** Whether someone else has set another override since. Saving this one replaces that. */
export function isOvertaken({ row, next }: Edit, now: PriceRow): boolean {
  if (isSame(now.overrideMyr, row.overrideMyr)) return false;
  return !(next === null || isAmount(next)) || !isSame(now.overrideMyr, next);
}

/** What buyers will see once it is saved. Undefined if it can't be. */
export function nextPrice(edit: Edit): string | undefined {
  if (problemOf(edit)) return undefined;
  return edit.next ? toText(money(edit.next)) : edit.row.defaultMyr;
}
