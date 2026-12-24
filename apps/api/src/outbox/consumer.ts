import { Injectable, Logger } from '@nestjs/common';
import { DelayedError, Worker, isNotConnectionError } from 'bullmq';
import { loadConfig } from '../config.js';
import { OutboxHandlers, RetryLater } from './handlers.js';
import { type JobData, JobQueues, type JobWorker, type OutboxJob } from './queues.js';
import type { OutboxType } from './events.js';

/** Jobs one worker process runs at once, per queue. They mostly wait for other services. */
const CONCURRENCY = 5;

@Injectable()
export class JobConsumer {
  private readonly logger = new Logger(JobConsumer.name);
  private readonly running = new Set<Promise<void>>();

  constructor(
    private readonly queues: JobQueues,
    private readonly handlers: OutboxHandlers,
  ) {}

  /** One BullMQ worker per queue. With `autorun: false` the caller fetches jobs itself. */
  createWorkers({ autorun }: { autorun: boolean }): JobWorker[] {
    const purchaseLimit = { max: loadConfig().providerCreateQps, duration: 1000 };
    return this.queues.all.map(({ name }) => {
      const worker: JobWorker = new Worker<JobData, void, OutboxType>(
        name,
        (job, token) => this.process(job, token),
        {
          connection: this.queues.connection,
          concurrency: CONCURRENCY,
          autorun,
          // BullMQ counts this in Valkey, so it holds for all worker processes together.
          ...(name === 'purchases' && { limiter: purchaseLimit }),
        },
      );
      // Connection errors come from every worker at once, and ValkeyService logs them.
      worker.on('error', (error) => {
        if (isNotConnectionError(error)) this.logger.warn(`${name}: ${error.message}`);
      });
      worker.on('failed', (job, error) => this.logFailure(job, error));
      return worker;
    });
  }

  /** Stops taking jobs and waits for the running ones. */
  async closeWorkers(workers: JobWorker[]): Promise<void> {
    const isUp = await this.queues.ping().then(
      () => true,
      () => false,
    );
    // A normal close also saves the results, and would wait for Valkey without limit. When it is
    // down, only let the handlers end: another worker runs their jobs again later.
    await Promise.all(workers.map((worker) => worker.close(!isUp)));
    await Promise.allSettled(this.running);
  }

  private async process(job: OutboxJob, token?: string): Promise<void> {
    const handling = this.handlers.handle(job.name, job.data.entityId);
    this.running.add(handling);
    try {
      await handling;
    } catch (error) {
      if (!(error instanceof RetryLater)) throw error;
      await job.moveToDelayed(Date.now() + error.delayMs, token);
      // Tells BullMQ that the job was moved and has not failed.
      throw new DelayedError(error.message);
    } finally {
      this.running.delete(handling);
    }
  }

  private logFailure(job: OutboxJob | undefined, error: Error): void {
    // BullMQ passes no job when a stalled one was already removed.
    const what = job ? `${job.name} ${job.data.entityId}` : 'A job';
    if (job && !job.finishedOn) {
      this.logger.warn(`${what} failed, will try again: ${error.message}`);
    } else {
      this.logger.error(`${what} failed for good: ${error.message}`);
    }
  }
}
