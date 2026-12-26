import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { maskText, redaction } from './redaction.js';

const SENSITIVE = [
  'authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
  'password',
  'token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'secret',
  'sign',
  'qrCode',
  'iccid',
  'buyerEmail',
  'correctedEmail',
  'buyerExternalId',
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

  const TOKEN = 'x-_1'.repeat(10) + 'abc';

  it.each(['http://localhost:3001/order', 'https://shop.example/o', 'https://shop.example/en/my-esim'])(
    'hides the token in a link emailed with %s',
    (base) => {
      const link = `${base}/${TOKEN}`;
      for (const [text, masked] of [
        [link, `${base}/[redacted]`],
        [`Sending ${link}.`, `Sending ${base}/[redacted].`],
        [`Sending ${link}. Done`, `Sending ${base}/[redacted]. Done`],
        [`Open ${link}\n\nBye`, `Open ${base}/[redacted]\n\nBye`],
        [`<a href="${link}">`, `<a href="${base}/[redacted]">`],
        [`${link}?from=mail`, `${base}/[redacted]?from=mail`],
        [`(${link}), then`, `(${base}/[redacted]), then`],
      ]) {
        expect(maskText(text!)).toBe(masked);
      }
    },
  );

  const LINK = `http://localhost:3001/order/${TOKEN}`;
  const MASKED = 'http://localhost:3001/order/[redacted]';

  it.each([': timeout', ':', '.)', '.,', '...', '!', '&', '|', '=', '`', '/', '?a=1&b=2', '#top', '\nBye'])(
    'hides the token in a link followed by %j',
    (after) => {
      expect(maskText(`${LINK}${after}`)).toBe(`${MASKED}${after}`);
    },
  );

  it('hides the token in a link between backticks, or inside JSON text', () => {
    expect(maskText(`\`${LINK}\``)).toBe(`\`${MASKED}\``);
    const json = JSON.stringify({ text: `Open ${LINK}\nBye`, url: LINK });
    expect(maskText(json)).toBe(JSON.stringify({ text: `Open ${MASKED}\nBye`, url: MASKED }));
    expect(logged(json).msg).not.toContain(TOKEN);
  });

  it.each(['%2F', '%2f', '%252F'])('hides the token in a link with %s for slashes', (slash) => {
    const base = ['http%3A', '', 'localhost%3A3001', 'order', ''].join(slash);
    expect(maskText(`?next=${base}${TOKEN}&a=1`)).toBe(`?next=${base}[redacted]&a=1`);
    expect(maskText(`${base}${TOKEN}`)).toBe(`${base}[redacted]`);
    const longer = `${base}${TOKEN}${slash}dist`;
    expect(maskText(longer)).toBe(longer);
  });

  it.each([
    `/v1/orders/${'a'.repeat(42)}`,
    `/v1/orders/${'a'.repeat(44)}`,
    `/app/${TOKEN}/dist/main.js`,
    `at /app/dist/${TOKEN}.js:1:2`,
  ])('keeps %s', (path) => {
    expect(maskText(path)).toBe(path);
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

describe('format arguments', () => {
  const values = [
    ['an object', { k: 1 }],
    ['an Error', new Error('e')],
    ['null', null],
    ['undefined', undefined],
    ['a Date', new Date(0)],
    // As parsed JSON can have: these shadow what turns an object into text.
    ['an object with its own toString', { toString: 'x', valueOf: 'y' }],
    ['an array of them', [{ toString: 1 }]],
    ['an object with methods of those names', { toString: () => 'x', valueOf: () => 1 }],
    ['a Symbol', Symbol('s')],
  ] as const;

  it.each(values)('takes %s in string and number placeholders', (_name, value) => {
    for (const format of ['a %s', 'a %d', 'a %i']) {
      expect(logged(format, value).msg).toMatch(/^a /);
      expect(logged({ context: 'x' }, format, value)).toMatchObject({ context: 'x' });
    }
  });

  const throwing = (): never => {
    throw new Error('no');
  };
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };

  it.each([
    ['toJSON', { toJSON: throwing }],
    ['a getter', Object.defineProperty({}, 'boom', { get: throwing, enumerable: true })],
    ['a revoked proxy', revoked()],
  ])('writes the line although %s throws', (_name, value) => {
    for (const format of ['a %s', 'a %d', 'a %i']) {
      expect(logged(format, value).msg).toMatch(/^a /);
    }
    for (const line of [
      write('a %o', value),
      write({ context: 'x' }, 'a %j', value),
      write({ value }, 'a'),
      write(value, 'a'),
    ]) {
      expect(line).toContain('[unreadable]');
      expect(JSON.parse(line).msg).toMatch(/^a/);
    }
  });

  it('keeps a "__proto__" key as an ordinary one', () => {
    const value: unknown = JSON.parse('{"__proto__": {"password": "hide-me"}}');
    const line = write({ value }, 'got %j', value);
    expect(line).toContain('__proto__');
    expect(line).not.toContain('hide-me');
  });
});

describe('secrets in free text', () => {
  it.each([
    'buyer@x.io',
    'Buyer.Name+tag@mail.example.co.uk',
    'buyer%40x.io',
    'buyer%2Btag%40x.io',
    "o'brien@x.io",
    '13800000000@163.com',
  ])('hides the email address %s', (email) => {
    for (const line of [
      write(`Could not send to ${email}.`),
      write({ note: [`<${email}>`] }),
      write({ err: new Error(`bad ${email}`) }),
      write('to %s', email),
    ]) {
      expect(line.toLowerCase()).not.toMatch(/buyer|brien|13800000000/);
      expect(line).toContain('[redacted]');
    }
  });

  it('keeps package paths and versions', () => {
    const path =
      'at /app/node_modules/.pnpm/pino@10.4.0/node_modules/pino/x.js ' +
      'nestjs-pino@5.3.2_pino-http@11.0.0 @prisma+client@7.10.1_typescript@5.9.3';
    expect(logged(path).msg).toBe(path);
  });

  it('hides an email address that truncation would cut in two', () => {
    const line = write({ text: `${'a '.repeat(4093)}buyer@x.io` });
    expect(line).toContain('[truncated]');
    expect(line).not.toContain('buyer');
  });

  it.each(SENSITIVE)('hides the value after the name %s', (name) => {
    for (const text of [
      `{ ${name}: "hide-me" }`,
      `{ ${name}: 'hide-me' }`,
      `{"${name}":"hide-me"}`,
      `{"${name.toUpperCase()}": "hide-me \\" hide-me"}`,
      `?a=1&${name}=hide-me&b=2`,
      `Key (${name})=(hide-me) already exists.`,
      `data: {\n  ${name}: "hide-me",\n}`,
    ]) {
      for (const line of [write(text), write({ detail: text }), write({ err: new Error(text) })]) {
        expect(line).not.toContain('hide-me');
        expect(line).toContain('[redacted]');
      }
    }
  });

  it.each([
    [`password: 'Abc@my.pw!123'`, `password: '[redacted]'`],
    [`{ password: "Abc@my.pw!123" }`, `{ password: "[redacted]" }`],
    [`password=Abc@my.pw!123&a=1`, `password=[redacted]&a=1`],
    [`Key (password)=(Abc@my.pw!123)`, `Key (password)=([redacted])`],
    [`token: 'LPA:1$a$b{c}'`, `token: '[redacted]'`],
    [`token=LPA:1$a$b{c}`, `token=[redacted]`],
  ])('hides all of a secret that looks like something else: %s', (text, masked) => {
    expect(maskText(text)).toBe(masked);
  });

  it('hides a whole Authorization value in a query', () => {
    expect(write('authorization=Bearer hide-me')).not.toContain('hide-me');
  });

  it('matches whole names only in text', () => {
    const text = 'designation: "a", signal=b, tokens: \'c\', (emailCount)=(d), x-token=e';
    expect(logged(text).msg).toBe(text);
  });

  it('takes linear time on long lines of near-matches', () => {
    const lines = [
      'a',
      'a@',
      'a@b.',
      'a.',
      '%41',
      'a%40',
      '@1.1',
      'token ',
      'token:',
      'token:"',
      '(token)=(',
      'token=',
      'sign\t',
      'LPA:1',
      'order-page/',
    ].map((part) => part.repeat(Math.ceil(100_000 / part.length)));
    lines.push(`token${' '.repeat(100_000)}`, `a@${'b.'.repeat(50_000)}1`);
    lines.push(`token: "${'\\'.repeat(100_000)}`, `token: "${'a'.repeat(100_000)}`);
    for (const line of lines) {
      const started = performance.now();
      maskText(line);
      expect(performance.now() - started, line.slice(0, 20)).toBeLessThan(250);
    }
  });
});

describe('bindings', () => {
  const nested = { a: { b: [{ Password: 'hide-me', token: 123, list: { secret: ['hide-me'] } }] } };

  it.each(['child', 'grandchild', 'setBindings'])('are redacted when added by %s', (how) => {
    let line = '';
    const root = pino(redaction, { write: (written: string) => (line = written) });
    const bindings = { ...nested, email: 'hide-me', note: 'to buyer@x.io' };
    let logger = root.child(how === 'setBindings' ? {} : bindings);
    if (how === 'grandchild') logger = logger.child({ id: 1 });
    if (how === 'setBindings') logger.setBindings(bindings);
    logger.info('x');

    expect(line).not.toMatch(/hide-me|buyer|123,/);
    expect(JSON.parse(line)).toMatchObject({
      email: '[redacted]',
      a: { b: [{ Password: '[redacted]', token: '[redacted]', list: { secret: '[redacted]' } }] },
      msg: 'x',
    });
    expect(line.endsWith('\n')).toBe(true);
  });
});
