import { describe, expect, it } from 'vitest';
import { toCsv } from './csv.js';

/** The cells of the one data row, as written. */
const cell = (value: string | number | null) =>
  toCsv(['a'], [{ a: value }]).slice('\uFEFFa\r\n'.length, -'\r\n'.length);

describe('toCsv', () => {
  it('writes the columns in order, with a byte order mark and CRLF', () => {
    expect(toCsv(['b', 'a'], [{ a: 1, b: 'x' }, { a: null, b: 'y' }])).toBe(
      '\uFEFFb,a\r\nx,1\r\ny,\r\n',
    );
  });

  it.each([
    ['China, Japan', '"China, Japan"'],
    ['The "best" one', '"The ""best"" one"'],
    ['two\nlines', '"two\nlines"'],
    ['two\r\nlines', '"two\r\nlines"'],
  ])('quotes %j', (value, written) => {
    expect(cell(value)).toBe(written);
  });

  it.each([
    ['=1+1', "'=1+1"],
    ['+cmd', "'+cmd"],
    ['-cmd', "'-cmd"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['\tx', "'\tx"],
    ['\rx', '"\'\rx"'],
    ['-1+1', "'-1+1"],
    ['=HYPERLINK("a","b")', '"\'=HYPERLINK(""a"",""b"")"'],
  ])('keeps a spreadsheet from running %j', (value, written) => {
    expect(cell(value)).toBe(written);
  });

  it.each(['-7.52', '+3', '-0.00', '12', '25.00'])('leaves the number %s alone', (value) => {
    expect(cell(value)).toBe(value);
  });
});
