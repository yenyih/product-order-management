import { format } from 'node:util';

/** Each pattern's first group is kept, and the rest of the match is hidden. */
const PRIVATE = [
  // The token of a buyer's page, in our address or in the API's.
  /(\/order(?:-page)?\/)[\w-]{20,}/g,
  /()LPA(?::|%3A)1(?:\$|%24)[^\s"'<>&\\]*/gi,
  // Searches hold email addresses. Next.js logs the whole address if the API can't be reached.
  /(\/admin\/[\w/-]*\?)[^\s"'<>]+/g,
];

export const hidePrivate = (text: string): string =>
  PRIVATE.reduce((masked, pattern) => masked.replace(pattern, '$1[hidden]'), text);

/** Everything that Next.js and we log goes through `console`. */
export function keepLogsPrivate(target: Console): void {
  for (const level of ['debug', 'error', 'info', 'log', 'warn'] as const) {
    const write = target[level].bind(target);
    target[level] = (...args: unknown[]) => write(hidePrivate(format(...args)));
  }
}
