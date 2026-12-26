import { loginPath } from './return-path.ts';

/** Anything but a good answer. `message` can be shown to staff as it is. */
export class ApiError extends Error {
  override name = 'ApiError';

  constructor(
    /** 0 if there was no answer. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/**
 * Whether what was sent may have been done all the same: nothing, or only a fault, came back. BUSY
 * is a 503 too, but says that the API has turned it away before it began.
 */
export const isUnsure = (error: unknown): boolean =>
  !(error instanceof ApiError) ||
  error.status === 0 ||
  (error.status >= 500 && error.code !== 'BUSY');

const UNSURE = 'If you were saving something, reload to see whether it was saved.';

/** The API's one shape. Anything else comes from a proxy, or from an API that isn't there. */
function errorOf(status: number, text: string): ApiError {
  try {
    const { code, message, details } = JSON.parse(text) as Record<string, unknown>;
    if (typeof code === 'string' && typeof message === 'string') {
      return new ApiError(status, code, message, details);
    }
  } catch {
    // Not JSON.
  }
  return new ApiError(status, 'NO_ANSWER', `The server is not working right now. ${UNSURE}`);
}

const GIVE_UP_AFTER_MS = 30_000;

/**
 * Calls the API under /admin, through this app. Throws ApiError. Without a session it goes to the
 * login, which comes back to this page, and never resolves: whoever waits is about to be left.
 * `giveUpAfterMs` is for what takes long. next.config.ts has the longest that this app waits.
 */
export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  giveUpAfterMs = GIVE_UP_AFTER_MS,
): Promise<T> {
  let response: Response;
  let text: string;
  const waiting = new AbortController();
  // Until the whole answer is here.
  const timer = setTimeout(() => waiting.abort(), giveUpAfterMs);
  try {
    response = await fetch(path, {
      ...init,
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      cache: 'no-store',
      signal: waiting.signal,
    });
    text = await response.text();
  } catch {
    if (waiting.signal.aborted) {
      throw new ApiError(0, 'TIMEOUT', `The server did not answer in time. ${UNSURE}`);
    }
    throw new ApiError(0, 'NO_CONNECTION', `The server could not be reached. ${UNSURE}`);
  } finally {
    clearTimeout(timer);
  }
  if (response.ok) return (text === '' ? undefined : JSON.parse(text)) as T;
  const error = errorOf(response.status, text);
  // Not for a wrong password, which is a 401 too.
  if (error.status === 401 && error.code === 'UNAUTHORIZED') {
    window.location.assign(loginPath(window.location));
    return new Promise<never>(() => {});
  }
  throw error;
}

export const apiPost = <T = void>(path: string, body: object = {}): Promise<T> =>
  apiFetch<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const apiPut = <T = void>(path: string, body: object): Promise<T> =>
  apiFetch<T>(path, { method: 'PUT', body: JSON.stringify(body) });

/** `path` with those of `query` that have a value. */
export function withQuery(path: string, query: Record<string, string | undefined>): string {
  const given = Object.entries(query).filter((entry): entry is [string, string] => !!entry[1]);
  const search = new URLSearchParams(given).toString();
  return search ? `${path}?${search}` : path;
}

/** What every list answers with. */
export interface Page<T> {
  items: T[];
  /** Null on the last page. */
  nextCursor: string | null;
}
