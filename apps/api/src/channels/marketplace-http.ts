import type { Logger } from '@nestjs/common';
import { MarketplaceError } from './channel-adapter.js';
import { parseJson } from './wire.js';

type Json = Record<string, unknown>;

export interface MarketplaceReply {
  /** The marketplace's error code, or '' for success. */
  code: string;
  body: Json;
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Stands for a code that isn't plain, so nobody knows what it means. */
export const UNREADABLE_CODE = 'unreadable code';

/** Codes come from outside and end up in logs, so only short plain ones are kept. */
export const plainCode = (value: unknown): string =>
  typeof value === 'string' && /^[\w.-]{1,80}$/.test(value) ? value : UNREADABLE_CODE;

const MAX_DETAIL = 200;

/** A marketplace's own words, as they can be stored and shown. */
export const plainText = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value.replace(/[\p{Cc}\p{Cs}]+/gu, ' ').trim().slice(0, MAX_DETAIL) || undefined
    : undefined;

/** Names the problem only: the message of a failed fetch can hold the address, and so a token. */
function reasonOf(error: unknown): string {
  if (error instanceof MarketplaceError) return error.reason;
  if (error instanceof SyntaxError) return 'unreadable response';
  const { name, cause } = Object(error) as { name?: string; cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? cause.code : (name ?? 'unknown error');
}

/**
 * Sends one request to a marketplace. Throws MarketplaceError unless a reply came that `codeOf` can
 * read. Outside 2xx a reply counts only as an error, whatever it says. Logs the call's name, code
 * and duration.
 */
export async function sendToMarketplace(
  logger: Logger,
  call: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  codeOf: (body: Json) => unknown,
): Promise<MarketplaceReply> {
  const started = performance.now();
  let outcome = '';
  try {
    const response = await fetch(url, {
      ...init,
      // A redirect is not an answer: tokens must not go to where it points.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await response
      .text()
      .then(parseJson)
      .catch((error: unknown) => {
        if (response.ok) throw error;
      });
    const code = isObject(body) ? codeOf(body) : undefined;
    // A 5xx is an outage, also when a body comes with it.
    if (!response.ok && (response.status >= 500 || !code)) {
      throw new MarketplaceError(call, `HTTP ${response.status}`);
    }
    if (!isObject(body) || typeof code !== 'string') {
      throw new MarketplaceError(call, 'unreadable response');
    }
    const reply = { code: code && plainCode(code), body };
    outcome = reply.code || 'ok';
    return reply;
  } catch (error) {
    outcome = reasonOf(error);
    throw new MarketplaceError(call, outcome);
  } finally {
    logger.log(`${call} ${outcome} ${Math.round(performance.now() - started)} ms`);
  }
}
