import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { type Job, Queue, type Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { ValkeyService } from '../valkey/valkey.service.js';
import { QUEUE_NAMES, QUEUE_OF, type OutboxType, type QueueName } from './events.js';

export interface JobData {
  entityId: string;
}
export type OutboxJob = Job<JobData, void, OutboxType>;
export type JobWorker = Worker<JobData, void, OutboxType>;

const HOUR_S = 60 * 60;
const JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5000 },
  // BullMQ ignores a new job whose id it still holds, so this is how long repeats are dropped.
  removeOnComplete: { age: HOUR_S },
  removeOnFail: { age: 7 * 24 * HOUR_S },
};

const SEND_TIMEOUT_MS = 5000;

/** The queues and the connection they share with the workers. */
@Injectable()
export class JobQueues implements OnModuleDestroy {
  /**
   * BullMQ needs a connection that waits out an outage instead of failing, so callers that must
   * not wait check `ValkeyService` first.
   */
  readonly connection = new Redis(loadConfig().valkeyUrl, { maxRetriesPerRequest: null });
  private readonly queues: Record<QueueName, Queue<JobData, void, OutboxType>>;

  constructor(private readonly valkey: ValkeyService) {
    // Every connection of the process fails together, and ValkeyService logs it.
    this.connection.on('error', () => {});
    this.queues = Object.fromEntries(
      QUEUE_NAMES.map((name) => {
        const queue = new Queue<JobData, void, OutboxType>(name, {
          connection: this.connection,
          defaultJobOptions: JOB_OPTIONS,
        });
        queue.on('error', () => {});
        return [name, queue];
      }),
    ) as Record<QueueName, Queue<JobData, void, OutboxType>>;
  }

  get all() {
    return Object.values(this.queues);
  }

  /** Throws when Valkey can't be reached. */
  async ping(): Promise<void> {
    await this.valkey.ping();
  }

  /** Uses each event's id as the job id. Throws unless Valkey confirmed every job. */
  async send(events: { id: string; type: OutboxType; entityId: string }[]): Promise<void> {
    const batches = QUEUE_NAMES.map((name) => ({
      queue: this.queues[name],
      jobs: events
        .filter(({ type }) => QUEUE_OF[type] === name)
        .map(({ id, type, entityId }) => ({ name: type, data: { entityId }, opts: { jobId: id } })),
    })).filter(({ jobs }) => jobs.length > 0);
    const sending = Promise.all(batches.map(({ queue, jobs }) => queue.addBulk(jobs)));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Valkey did not take the jobs in ${SEND_TIMEOUT_MS} ms`)),
        SEND_TIMEOUT_MS,
      );
    });
    try {
      // Jobs that still arrive after the timeout are dropped as repeats when sent again.
      await Promise.race([sending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.all.map((queue) => queue.close()));
    this.connection.disconnect();
  }
}
