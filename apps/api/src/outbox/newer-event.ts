import type { PrismaService } from '../db/prisma.service.js';
import type { OutboxType } from './events.js';

/**
 * Whether a newer event of this type exists for the entity. A sweep can't see jobs that wait, and
 * adds another for as long as the work is unfinished. Only the newest should wait again, or they
 * would pile up. If that one has already ended, no job is left, and the sweep adds the next one.
 */
export async function hasNewerEvent(
  db: PrismaService,
  type: OutboxType,
  entityId: string,
  eventId: string,
): Promise<boolean> {
  try {
    const newer = await db.outboxEvent.findFirst({
      where: { type, entityId, id: { gt: eventId } },
      select: { id: true },
    });
    return newer !== null;
  } catch {
    // The job then waits as it asked to. An error here would use up one of its tries.
    return false;
  }
}
