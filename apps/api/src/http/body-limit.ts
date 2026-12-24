import type { IncomingMessage } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';

/** The provider can put many eSIMs in one event. */
const LARGE_BODIES = 'POST /webhooks/provider';

const takesLargeBody = (req: IncomingMessage) =>
  `${req.method} ${req.url?.split('?', 1)[0]}` === LARGE_BODIES &&
  /^application\/json\b/i.test(req.headers['content-type'] ?? '');

/**
 * Lets the provider's webhooks have 1 MB. Every other route keeps the default of 100 KB. Call it
 * before the app starts: Nest adds its own JSON parser only if there is none by then.
 */
export function limitBodies(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: '1mb', type: takesLargeBody });
  // Leaves alone what the first has read.
  app.useBodyParser('json');
}
