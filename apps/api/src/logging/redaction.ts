import type { LoggerOptions } from 'pino';

/** Compared with whole key names, ignoring case. */
const SENSITIVE_KEYS = new Set(
  [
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
  ].map((key) => key.toLowerCase()),
);

/** Secrets inside text. Each pattern's first group is kept; the rest of the match is hidden. */
const SECRET_TEXT = [
  // An LPA activation code, plain or URL-encoded once or twice.
  /()LPA(?::|%(?:25)?3A)1(?:\$|%(?:25)?24)[^\s"'<>&\\]*/gi,
  // The token in the order page path. ":token" in a route listing is not one.
  /(order-page\/+)(?!:)[^\s"'<>&\\/?#]+/gi,
];

const REDACTED = '[redacted]';
const MAX_DEPTH = 8;
const MAX_VALUES = 1000;
const MAX_TEXT = 8192;

/** Works on a finished JSON line too: no pattern can run past the end of a JSON string. */
export function maskText(text: string): string {
  return SECRET_TEXT.reduce((masked, pattern) => masked.replace(pattern, `$1${REDACTED}`), text);
}

/**
 * A copy of `value` that is safe to log: sensitive keys hidden, errors spelled out, and depth and
 * size limited. The caller's object is left as it is.
 */
export function sanitize(value: unknown): unknown {
  let values = 0;
  const open = new Set<object>();

  const copy = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') {
      return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}[truncated]` : value;
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object' || value === null) return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
    if (open.has(value)) return '[circular]';
    if (depth > MAX_DEPTH) return '[truncated]';

    open.add(value);
    try {
      const { toJSON } = value as { toJSON?: unknown };
      // Dates, Prisma's Decimal, URLs and the like say themselves what they look like.
      if (typeof toJSON === 'function') return copy(toJSON.call(value), depth + 1);
      if (value instanceof Set) return copy([...value], depth);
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

      // No prototype, so that a "__proto__" key is an ordinary one.
      const result = Object.create(null) as Record<string, unknown>;
      const source = (value instanceof Map ? Object.fromEntries(value) : value) as typeof result;
      const keys = Object.keys(source);
      if (value instanceof Error) {
        result.type = value.constructor.name;
        // An error's own message and stack are not among its keys.
        for (const key of ['message', 'stack', 'cause', 'errors']) {
          if (key in value && !keys.includes(key)) keys.push(key);
        }
      }
      for (const key of keys) {
        if (++values > MAX_VALUES) {
          result['[truncated]'] = true;
          break;
        }
        if (SENSITIVE_KEYS.has(key.toLowerCase())) {
          result[key] = REDACTED;
          continue;
        }
        try {
          result[key] = copy(source[key], depth + 1);
        } catch {
          result[key] = '[unreadable]';
        }
      }
      return result;
    } finally {
      open.delete(value);
    }
  };

  return copy(value, 0);
}

/**
 * Pino settings that keep secrets out of every line. Keys are checked in the logged object and in
 * values formatted into the message; text is masked in the finished line, message included. Keys
 * of `child()` bindings are not checked, so bind only IDs.
 */
export const redaction = {
  formatters: { log: (object) => sanitize(object) as Record<string, unknown> },
  // `formatters.log` has already spelled errors out.
  serializers: { err: (error: unknown) => error },
  hooks: {
    logMethod(args, method) {
      // The first argument is the logged object or the message.
      const safe = args.map((arg, index) => (index === 0 ? arg : sanitize(arg)));
      method.apply(this, safe as Parameters<typeof method>);
    },
    streamWrite: maskText,
  },
} satisfies LoggerOptions;
