import { Injectable, Logger } from '@nestjs/common';
import { runExclusively } from '../db/advisory-lock.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import type { OutboxType } from './events.js';

/** The most events that one sweep adds at a time. */
export const SWEEP_ROWS = 1000;

export interface Sweep {
  type: OutboxType;
  /**
   * A SELECT with one text column named "entityId", returning each entity whose work should be
   * finished by now but isn't. It must exclude work that was given up on: a handler that gives up
   * ends only that job, so it first saves a final state for this to leave out. A function if it
   * depends on the time.
   */
  due: Prisma.Sql | (() => Promise<Prisma.Sql>);
}

/**
 * Finds unfinished work in PostgreSQL and adds new events for it. This is what brings jobs back
 * after Valkey lost its data or a job used up its tries.
 */
@Injectable()
export class Sweeper {
  private readonly logger = new Logger(Sweeper.name);
  private readonly sweeps = new Map<string, Sweep>();

  constructor(private readonly db: PrismaService) {
    this.register('inbound-events', {
      type: 'inbound.received',
      due: Prisma.sql`
        SELECT id::text AS "entityId" FROM "InboundEvent"
        WHERE "processedAt" IS NULL AND "createdAt" < now() - interval '2 minutes'`,
    });
  }

  register(name: string, sweep: Sweep): void {
    if (this.sweeps.has(name)) throw new Error(`Sweep "${name}" is already registered`);
    this.sweeps.set(name, sweep);
  }

  /** Returns how many events each sweep added. One that fails doesn't stop the others. */
  async runOnce(): Promise<Record<string, number>> {
    const sweeps = [...this.sweeps];
    const results = await Promise.allSettled(sweeps.map(([name, sweep]) => this.run(name, sweep)));
    const failures = results.flatMap((result, index) =>
      result.status === 'rejected' ? [`${sweeps[index]![0]}: ${result.reason.message}`] : [],
    );
    if (failures.length > 0) throw new Error(`Sweeps failed: ${failures.join('; ')}`);
    return Object.fromEntries(
      results.map((result, index) => [
        sweeps[index]![0],
        result.status === 'fulfilled' ? result.value : 0,
      ]),
    );
  }

  private async run(name: string, { type, due }: Sweep): Promise<number> {
    const entities = typeof due === 'function' ? await due() : due;
    // New rows, not the old ones again: BullMQ ignores a job id it still holds, such as a failed
    // job's. Random order, so that more than SWEEP_ROWS hopeless entities can't block the rest.
    const added = await runExclusively(
      this.db,
      `sweep:${name}`,
      (tx) => tx.$executeRaw`
        INSERT INTO "OutboxEvent" (type, "entityId")
        SELECT ${type}, due."entityId" FROM (${entities}) due
        WHERE NOT EXISTS (
          SELECT 1 FROM "OutboxEvent" queued
          WHERE queued."publishedAt" IS NULL
            AND queued.type = ${type} AND queued."entityId" = due."entityId")
        ORDER BY random() LIMIT ${SWEEP_ROWS}`,
    );
    if (added) this.logger.log(`${name}: queued ${added} again`);
    return added ?? 0;
  }
}
