import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';

const FIRST_PORT = 10_000;
/** Linux's default. */
const FIRST_OUTGOING_PORT = 32_768;

/** The lowest port the kernel gives to outgoing connections. */
export function firstOutgoingPort(): number {
  try {
    const range = readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8');
    return Number.parseInt(range, 10);
  } catch {
    return FIRST_OUTGOING_PORT;
  }
}

/**
 * A port to publish a container on. The ones Docker picks overlap those of outgoing connections.
 * Under Docker Desktop on WSL, such a connection, even one closed in the last minute, keeps the
 * port from being forwarded for as long as the container lives, and Docker reports no error.
 * Random, so that several runs at once rarely pick the same.
 */
export async function freeHostPort(): Promise<number> {
  const port = randomInt(FIRST_PORT, firstOutgoingPort());
  const isFree = await new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, () => server.close(() => resolve(true)));
  });
  return isFree ? port : freeHostPort();
}
