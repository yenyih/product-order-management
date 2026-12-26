/**
 * The X-Forwarded-For to pass on: what the request came with, and then who really connected. The
 * API believes only the last ones, as many as TRUST_PROXY says, so a client can't choose its own.
 */
export function forwardedFor(
  received: string | string[] | undefined,
  connectedFrom: string | undefined,
): string {
  return [received, connectedFrom]
    .flat()
    .filter((part) => part)
    .join(', ');
}
