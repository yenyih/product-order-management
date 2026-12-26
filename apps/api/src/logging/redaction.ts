import type { LoggerOptions } from 'pino';

/** Compared with whole key names and whole names in text, ignoring case. */
const SENSITIVE_NAMES = [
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
const SENSITIVE_KEYS = new Set(SENSITIVE_NAMES.map((name) => name.toLowerCase()));

const NAME = `(?<![\\w-])(?:${SENSITIVE_NAMES.join('|')})`;

/**
 * Secrets inside text. Each pattern's first group is kept; the rest of the match is hidden. All
 * run in linear time: a match can't start in the middle of a run that an earlier start has read.
 * They apply in this order.
 */
const SECRET_TEXT = [
  // An LPA activation code, plain or URL-encoded once or twice.
  /()LPA(?::|%(?:25)?3A)1(?:\$|%(?:25)?24)[^\s"'<>&\\]*/gi,
  // The token in the order page path. ":token" in a route listing is not one.
  /(order-page\/+)(?!:)[^\s"'<>&\\/?#]+/gi,
  // The token in an emailed link, whose address is configured: 43 base64url characters after a
  // slash, also an encoded one. Kept only if the path visibly goes on, as a file extension or a
  // further segment: any punctuation may follow a link.
  /(\/|%(?:25)?2F)[\w-]{43}(?![\w-]|\.\w|(?:\/|%(?:25)?2F)[\w-])/gi,
  // name: "value", "name":"value" and name="value", then the same in single quotes.
  new RegExp(`(${NAME}["']?\\s*[:=]\\s*")[^"\\\\]*(?:\\\\.[^"\\\\]*)*`, 'gi'),
  new RegExp(`(${NAME}["']?\\s*[:=]\\s*')[^'\\\\]*(?:\\\\.[^'\\\\]*)*`, 'gi'),
  // name=value, as in a query string.
  new RegExp(`(${NAME}=(?:(?:Bearer|Basic) )?)(?!(?:Bearer|Basic) )[^\\s&,;(){}\\[\\]"'<>\\\\]+`, 'gi'),
  // (name)=(value), as PostgreSQL quotes a row.
  new RegExp(`(\\(${NAME}\\)=\\()[^)]*`, 'gi'),
  // An email address, "@" or "%40". "pino@10.4.0" in a stack path is not one.
  // After the names: a password can hold what looks like an address, quote included.
  /()(?<![\p{L}\p{N}_.+'%-])(?:[\p{L}\p{N}_.+'-]|%(?!40)[\da-f]{2})+(?:@|%40)(?!\d+\.\d)(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/giu,
];

const REDACTED = '[redacted]';
const UNREADABLE = '[unreadable]';
const MAX_DEPTH = 8;
const MAX_VALUES = 1000;
const MAX_TEXT = 8192;

export function maskText(text: string): string {
  return SECRET_TEXT.reduce((masked, pattern) => masked.replace(pattern, `$1${REDACTED}`), text);
}

/**
 * A copy of `value` that is safe to log: sensitive keys hidden, errors spelled out, depth and size
 * limited, and nothing in it that throws when turned into text. The caller's object is left as it
 * is.
 */
export function sanitize(value: unknown): unknown {
  let values = 0;
  const open = new Set<object>();

  const copy = (value: unknown, depth: number): unknown => {
    try {
      if (typeof value === 'string') {
        // Masked before it is cut, so that no half of a secret is left.
        return value.length > MAX_TEXT
          ? `${maskText(value).slice(0, MAX_TEXT)}[truncated]`
          : value;
      }
      // Neither JSON nor "%d" takes these.
      if (typeof value === 'bigint' || typeof value === 'symbol') return value.toString();
      if (typeof value === 'function') return undefined;
      if (typeof value !== 'object' || value === null) return value;
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
      if (open.has(value)) return '[circular]';
      if (depth > MAX_DEPTH) return '[truncated]';

      open.add(value);
      try {
        return copyObject(value, depth);
      } finally {
        open.delete(value);
      }
    } catch {
      return UNREADABLE;
    }
  };

  const copyObject = (value: object, depth: number): unknown => {
    const { toJSON } = value as { toJSON?: unknown };
    // Dates, Prisma's Decimal, URLs and the like say themselves what they look like.
    if (typeof toJSON === 'function') return copy(toJSON.call(value), depth + 1);
    if (value instanceof Set) return copy([...value], depth + 1);
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        if (++values > MAX_VALUES) {
          items.push('[truncated]');
          break;
        }
        items.push(copy(item, depth + 1));
      }
      return items;
    }

    const source = (value instanceof Map ? Object.fromEntries(value) : value) as Record<
      string,
      unknown
    >;
    const keys = Object.keys(source);
    const entries: [string, unknown][] = [];
    if (value instanceof Error) {
      entries.push(['type', value.constructor.name]);
      // An error's own message and stack are not among its keys.
      for (const key of ['message', 'stack', 'cause', 'errors']) {
        if (key in value && !keys.includes(key)) keys.push(key);
      }
    }
    for (const key of keys) {
      if (++values > MAX_VALUES) {
        entries.push(['[truncated]', true]);
        break;
      }
      let item: unknown = REDACTED;
      if (!SENSITIVE_KEYS.has(key.toLowerCase())) {
        try {
          item = copy(source[key], depth + 1);
        } catch {
          item = UNREADABLE;
        }
      }
      if (item !== undefined) entries.push([maskText(key), item]);
    }
    // Unlike assignment, this makes "__proto__" an ordinary key.
    const result = Object.fromEntries(entries);
    // Keys of these names would shadow the methods that "%s" and "%d" call, and they would throw.
    if (Object.hasOwn(result, 'toString') || Object.hasOwn(result, 'valueOf')) {
      Object.defineProperty(result, Symbol.toPrimitive, { value: () => '[object Object]' });
    }
    return result;
  };

  return copy(value, 0);
}

/** Turns an argument of a log call into one that pino can't trip over. */
function safeArgument(arg: unknown, index: number): unknown {
  // The message is masked with the finished line.
  if (typeof arg === 'string') return arg;
  let isError = false;
  try {
    isError = arg instanceof Error;
  } catch {
    // A revoked proxy: `sanitize` reports it.
  }
  // Pino takes an error given first as `err`, and can't once it is a plain copy.
  const safe = sanitize(index === 0 && isError ? { err: arg } : arg);
  // Given first, an object is the line's fields; it mustn't turn into the message.
  const becameText = index === 0 && typeof arg === 'object' && typeof safe === 'string';
  return becameText ? { value: safe } : safe;
}

/**
 * The last check, over the whole line: sensitive keys and secrets in text, whether they came from
 * the message, the logged object or `child()` bindings, which pino passes through no formatter.
 */
function redactLine(line: string): string {
  try {
    const record: unknown = JSON.parse(line, (key, value: unknown) => {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) return REDACTED;
      return typeof value === 'string' ? maskText(value) : value;
    });
    return `${JSON.stringify(record)}\n`;
  } catch {
    return `{"level":50,"msg":"${UNREADABLE}"}\n`;
  }
}

/** Pino settings that keep secrets out of every line, and keep log calls from throwing. */
export const redaction = {
  // `sanitize` has already spelled errors out.
  serializers: { err: (error: unknown) => error },
  hooks: {
    logMethod(args, method) {
      method.apply(this, args.map(safeArgument) as Parameters<typeof method>);
    },
    streamWrite: redactLine,
  },
} satisfies LoggerOptions;
