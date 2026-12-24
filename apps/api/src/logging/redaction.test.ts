import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { redaction } from './redaction.js';

const SENSITIVE = [
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'token',
  'accessToken',
  'secret',
  'sign',
  'qrCode',
  'buyerEmail',
  'email',
];
const LPA = 'LPA:1$smdp.example.com$MATCH-42';

/** What a logger with the redaction settings writes for one call. */
function write(...args: unknown[]): string {
  let written = '';
  const logger = pino(redaction, { write: (line: string) => (written += line) });
  (logger.info as (...values: unknown[]) => void)(...args);
  return written;
}

const logged = (...args: unknown[]) => JSON.parse(write(...args)) as Record<string, unknown>;

describe('redaction of keys', () => {
  it.each(SENSITIVE)('hides %s at any depth, in any letter case', (key) => {
    const value = { [key]: 'hide-me', [key.toUpperCase()]: 'hide-me-too' };
    const line = write({ ...value, a: { b: [{ c: value }] } }, 'x');
    expect(line).not.toContain('hide-me');
    expect(JSON.parse(line).a.b[0].c[key]).toBe('[redacted]');
  });

  it('matches whole names only', () => {
    const value = { designation: 'a', signal: 'b', tokens: 'c', emailCount: 'd' };
    expect(logged(value)).toMatchObject(value);
  });

  it('hides them in errors, their causes and their own properties', () => {
    const cause = Object.assign(new Error('inner'), { password: 'hide-me' });
    const error = Object.assign(new Error('outer', { cause }), {
      config: { headers: { Authorization: 'hide-me' } },
    });
    const line = write({ err: error, nested: [error] });
    expect(line).not.toContain('hide-me');
    expect(JSON.parse(line).err).toMatchObject({
      type: 'Error',
      message: 'outer',
      stack: expect.stringContaining('outer'),
      cause: { message: 'inner', password: '[redacted]' },
      config: { headers: { Authorization: '[redacted]' } },
    });
  });

  it('hides them in values formatted into the message', () => {
    expect(write('got %o', { password: 'hide-me' })).not.toContain('hide-me');
    expect(write({ a: 1 }, 'got %j', { token: 'hide-me' })).not.toContain('hide-me');
  });
});

describe('masking of text', () => {
  it.each([
    LPA,
    `install ${LPA} now`,
    encodeURIComponent(LPA),
    `?q=${encodeURIComponent(encodeURIComponent(LPA))}&x=1`,
    LPA.toLowerCase(),
  ])('hides an LPA string in %s', (text) => {
    const error = new Error(`bad code ${text}`);
    for (const line of [
      write(text),
      write({ note: [text] }),
      write({ err: error }),
      write(error),
      write({ [text]: 1 }),
    ]) {
      expect(line).not.toMatch(/MATCH-42/i);
      expect(line).toContain('[redacted]');
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('hides the order page token wherever the path turns up', () => {
    expect(write('Cannot GET /v1/order-page/hide-me?x=1')).toContain('/v1/order-page/[redacted]?x=1');
    expect(logged({ url: '/v1/ORDER-PAGE/hide-me/qr' }).url).toBe('/v1/ORDER-PAGE/[redacted]/qr');
    expect(logged('Mapped {/v1/order-page/:token, GET} route').msg).toContain(':token');
  });
});

describe('limits', () => {
  it('copes with circular references', () => {
    const value: Record<string, unknown> = { id: 1 };
    value.self = value;
    value.list = [value];
    expect(logged({ value }).value).toEqual({ id: 1, self: '[circular]', list: ['[circular]'] });
  });

  it('keeps an object used twice', () => {
    const shared = { id: 1 };
    expect(logged({ a: shared, b: shared })).toMatchObject({ a: shared, b: shared });
  });

  it('cuts off deep nesting, long lists and long text', () => {
    let deep: unknown = { password: 'hide-me' };
    for (let i = 0; i < 50; i++) deep = { deep };
    const line = write({ deep, list: Array.from({ length: 10_000 }, () => 'a'), text: 'b'.repeat(50_000) });
    expect(line).not.toContain('hide-me');
    expect(line).toContain('[truncated]');
    expect(line.length).toBeLessThan(20_000);
  });

  it("never changes the caller's object", () => {
    const value = { password: 'p', inner: { list: [{ token: 't' }] }, note: LPA };
    const copy = structuredClone(value);
    write(value);
    expect(value).toEqual(copy);
  });

  it('writes values that JSON cannot take as they are', () => {
    const broken = {
      get boom(): never {
        throw new Error('no');
      },
    };
    expect(
      logged({
        big: 10n,
        date: new Date(0),
        bytes: Buffer.from('hide-me'),
        map: new Map([['password', 'hide-me']]),
        set: new Set([1]),
        custom: { toJSON: () => ({ token: 'hide-me' }) },
        broken,
      }),
    ).toMatchObject({
      big: '10',
      date: '1970-01-01T00:00:00.000Z',
      bytes: '[binary]',
      map: { password: '[redacted]' },
      set: [1],
      custom: { token: '[redacted]' },
      broken: { boom: '[unreadable]' },
    });
  });
});
