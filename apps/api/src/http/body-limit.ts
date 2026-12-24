import type { IncomingMessage } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MARKETPLACES } from '../channels/channel-adapter.js';

/** The provider can put many eSIMs in one event. */
const LARGE_BODIES = 'POST /webhooks/provider';

/** As the router compares them: any letter case, and a slash at the end or not. */
const routeOf = (req: IncomingMessage) =>
  `${req.method} ${req.url?.split('?', 1)[0]?.toLowerCase().replace(/\/$/, '')}`;

const takesLargeBody = (req: IncomingMessage) =>
  routeOf(req) === LARGE_BODIES &&
  /^application\/json\b/i.test(req.headers['content-type'] ?? '');

/** Their signatures cover the exact bytes, so these are checked before anything parses them. */
const RAW_BODIES = MARKETPLACES.map((name) => `POST /webhooks/${name.toLowerCase()}`);

const staysRaw = (req: IncomingMessage) => RAW_BODIES.includes(routeOf(req));

/**
 * Lets the provider's webhooks have 1 MB. Every other route keeps the default of 100 KB, and the
 * marketplaces' pushes arrive as a Buffer. Call it before the app starts: Nest adds its own JSON
 * parser only if there is none by then.
 */
export function limitBodies(app: NestExpressApplication): void {
  app.useBodyParser('raw', { type: staysRaw });
  app.useBodyParser('json', { limit: '1mb', type: takesLargeBody });
  // Leaves alone what the others have read.
  app.useBodyParser('json');
}
