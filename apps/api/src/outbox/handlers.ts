import { Injectable } from '@nestjs/common';
import { OUTBOX_TYPES, type OutboxType } from './events.js';

/**
 * Thrown by a handler to run its job again after `delayMs`, without using up one of its tries.
 * To give up at once instead, throw BullMQ's `UnrecoverableError`. Any other error is retried
 * with growing delays until the tries run out.
 *
 * Giving up ends only that job, not the work: the sweeper queues it again for as long as its
 * sweep matches it. So first save a final state that the sweep excludes.
 */
export class RetryLater extends Error {
  constructor(
    readonly delayMs: number,
    reason: string,
  ) {
    super(reason);
  }
}

/**
 * Reads current state by id: a job can arrive late or more than once. Event ids grow with time, so
 * they tell which of two jobs for one entity is newer.
 */
export type OutboxHandler = (entityId: string, eventId: string) => Promise<void>;

@Injectable()
export class OutboxHandlers {
  private readonly handlers = new Map<OutboxType, OutboxHandler>();

  /** Call it from `onModuleInit`: jobs only start after that. */
  registerHandler(type: OutboxType, handle: OutboxHandler): void {
    if (this.handlers.has(type)) throw new Error(`"${type}" already has a handler`);
    this.handlers.set(type, handle);
  }

  async handle(type: OutboxType, entityId: string, eventId: string): Promise<void> {
    const handle = this.handlers.get(type);
    if (!handle) throw new Error(`No handler registered for "${type}"`);
    await handle(entityId, eventId);
  }

  typesWithoutHandler(): OutboxType[] {
    return OUTBOX_TYPES.filter((type) => !this.handlers.has(type));
  }
}
