// CSV as RFC 4180 has it, for people who open the file in Excel.

/** Without it, Excel doesn't read the file as UTF-8. */
const BYTE_ORDER_MARK = '\uFEFF';

/** A spreadsheet takes a cell with one of these first for a formula. */
const FORMULA = /^[=+\-@\t\r]/;
/** Such as -7.52, which runs nothing and has to stay a number. */
const NUMBER = /^[+-]?\d+(\.\d+)?$/;

type Cell = string | number | null | undefined;

/** A line of `columns`, and one for each row with its values in that order. Nothing for null. */
export function toCsv<C extends string>(
  columns: readonly C[],
  rows: readonly Partial<Record<C, Cell>>[],
): string {
  const lines = [columns, ...rows.map((row) => columns.map((column) => row[column]))];
  return BYTE_ORDER_MARK + lines.map((cells) => `${cells.map(written).join(',')}\r\n`).join('');
}

function written(value: Cell): string {
  const text = String(value ?? '');
  const safe = FORMULA.test(text) && !NUMBER.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
