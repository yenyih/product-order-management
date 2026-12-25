import { Logger } from '@nestjs/common';
import pg from 'pg';

const SLOW_MS = 500;
const logger = new Logger('Database');

/** `config` has the values beside the text. Only the text, with its $1, may be logged. */
function logIfSlow(config: unknown, started: number): void {
  const durationMs = Math.round(performance.now() - started);
  if (durationMs <= SLOW_MS) return;
  const text = typeof config === 'string' ? config : (config as { text?: unknown } | null)?.text;
  const sql = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : 'unknown';
  logger.warn({ sql, durationMs }, 'Slow query');
}

/** Logs statements that take over 500 ms, waiting for locks included, and also if they fail. */
export class TimedClient extends pg.Client {
  // Every statement of Prisma and of the pool goes through here. pg has many ways to call it.
  override query = ((...args: unknown[]) => {
    const started = performance.now();
    const done = () => logIfSlow(args[0], started);
    const send = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      return send.call(this, ...args.slice(0, -1), (...result: unknown[]) => {
        done();
        callback(...result);
      });
    }
    const result = send.call(this, ...args);
    if (result instanceof Promise) result.then(done, done);
    return result;
  }) as typeof pg.Client.prototype.query;
}
