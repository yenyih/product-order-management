import type { INestApplicationContext, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JobConsumer } from '../../src/outbox/consumer.js';
import { OutboxHandlers } from '../../src/outbox/handlers.js';
import { type JobWorker, JobQueues } from '../../src/outbox/queues.js';
import { OutboxRelay } from '../../src/outbox/relay.js';
import { PrismaService } from '../../src/db/prisma.service.js';
import { WorkerModule } from '../../src/worker.module.js';

const TOKEN = 'run-all-jobs';

export interface TestWorker {
  app: INestApplicationContext;
  handlers: OutboxHandlers;
  relay: OutboxRelay;
  queues: JobQueues;
  /**
   * Relays events and runs jobs, one at a time per queue, until no event is unpublished and no
   * job is left. Retries run at once instead of after their delay. Jobs that used up their tries
   * don't stop it; look for them with `failedJobs`. Not for use after `OutboxWorker.start()`.
   */
  runAllJobs: (options?: { timeoutMs?: number }) => Promise<void>;
  failedJobs: () => Promise<{ type: string; entityId: string; reason: string }[]>;
  close: () => Promise<void>;
}

/**
 * Boots the worker's modules against the databases of the last `startTestApp`. Nothing runs by
 * itself: call `runAllJobs()`, or `app.get(OutboxWorker).start()` for the real loops. Providers in
 * `without` are left out, e.g. a feature's handler, so that a test can register its own.
 */
export async function startTestWorker({
  without = [],
}: { without?: Type[] } = {}): Promise<TestWorker> {
  // High, so that `runAllJobs` never has to wait for the purchase limit.
  const setQps = process.env.PROVIDER_CREATE_QPS === undefined;
  process.env.PROVIDER_CREATE_QPS ??= '1000';
  const builder = Test.createTestingModule({ imports: [WorkerModule] });
  without.forEach((provider) => builder.overrideProvider(provider).useValue({}));
  const module = await builder.compile();
  const app = await module.init();
  const relay = app.get(OutboxRelay);
  const queues = app.get(JobQueues);
  const db = app.get(PrismaService);
  let workers: JobWorker[] | undefined;

  const countLeft = async () => {
    const [unpublished, jobs] = await Promise.all([
      db.outboxEvent.count({ where: { publishedAt: null } }),
      Promise.all(queues.all.map((queue) => queue.getJobCounts('waiting', 'active', 'delayed'))),
    ]);
    const left = jobs.flatMap((counts, index) =>
      Object.entries(counts)
        .filter(([, count]) => count > 0)
        .map(([state, count]) => `${count} ${state} in ${queues.all[index]!.name}`),
    );
    return unpublished > 0 ? [`${unpublished} unpublished`, ...left] : left;
  };

  const runAllJobs = async ({ timeoutMs = 10_000 } = {}) => {
    workers ??= app.get(JobConsumer).createWorkers({ autorun: false });
    const running = workers;
    let expired = false;

    const runWaiting = async (worker: JobWorker): Promise<number> => {
      const job = expired ? undefined : await worker.getNextJob(TOKEN, { block: false });
      if (!job) return 0;
      await worker.processJob(job, TOKEN, () => false);
      return 1 + (await runWaiting(worker));
    };
    const round = async (): Promise<void> => {
      await Promise.all(queues.all.map((queue) => queue.promoteJobs()));
      const relayed = await relay.runOnce();
      const ran = await Promise.all(running.map(runWaiting));
      if (expired) return;
      if (relayed > 0 || ran.some((count) => count > 0)) return round();
      const left = await countLeft();
      if (left.length > 0) {
        throw new Error(`runAllJobs is stuck: ${left.join(', ')}, claimed by something else`);
      }
    };

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(resolve, timeoutMs, 'timeout');
    });
    try {
      if ((await Promise.race([round(), timeout])) === 'timeout') {
        expired = true;
        const left = await countLeft();
        throw new Error(`runAllJobs did not finish in ${timeoutMs} ms: ${left.join(', ')}`);
      }
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    app,
    handlers: app.get(OutboxHandlers),
    relay,
    queues,
    runAllJobs,
    failedJobs: async () => {
      const failed = await Promise.all(queues.all.map((queue) => queue.getFailed()));
      return failed.flat().map((job) => ({
        type: job.name,
        entityId: job.data.entityId,
        reason: job.failedReason,
      }));
    },
    close: async () => {
      if (workers) await app.get(JobConsumer).closeWorkers(workers);
      await app.close();
      if (setQps) delete process.env.PROVIDER_CREATE_QPS;
    },
  };
}
