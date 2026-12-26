import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { CatalogueSync } from '../catalogue/catalogue-sync.service.js';
import { MarketplacePoller, POLL_SOURCES } from '../channels/poller.js';
import { ReconcileService } from '../fulfilment/reconcile.service.js';
import { Cleanup } from './cleanup.js';
import { JobConsumer } from './consumer.js';
import { OutboxHandlers } from './handlers.js';
import type { JobWorker } from './queues.js';
import { OutboxRelay, RELAY_BATCH } from './relay.js';
import { Sweeper } from './sweeper.js';
import { startTimer } from './timer.js';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

/**
 * Everything a worker process does on its own. The timers live here and not in Valkey, which
 * would lose them together with the jobs they bring back.
 */
@Injectable()
export class OutboxWorker implements OnModuleDestroy {
  private readonly logger = new Logger(OutboxWorker.name);
  private workers: JobWorker[] = [];
  private stopTimers: (() => Promise<void>)[] = [];

  constructor(
    private readonly relay: OutboxRelay,
    private readonly sweeper: Sweeper,
    private readonly cleanup: Cleanup,
    private readonly consumer: JobConsumer,
    private readonly handlers: OutboxHandlers,
    private readonly reconcile: ReconcileService,
    private readonly poller: MarketplacePoller,
    private readonly catalogue: CatalogueSync,
  ) {}

  /**
   * `onRelayProgress` is called each time a relay run ends, also with an error: an outage is not
   * a reason to restart the process, but a run that never ends is.
   */
  start({ onRelayProgress = () => {} }: { onRelayProgress?: () => void } = {}): void {
    const missing = this.handlers.typesWithoutHandler();
    if (missing.length > 0) this.logger.warn(`No handler for ${missing.join(', ')}`);

    this.workers = this.consumer.createWorkers({ autorun: true });
    this.stopTimers = [
      startTimer('relay', SECOND_MS, async () => {
        try {
          // A full batch means there may be more waiting.
          return (await this.relay.runOnce()) === RELAY_BATCH;
        } finally {
          onRelayProgress();
        }
      }),
      startTimer('unknown event types', 30 * SECOND_MS, () => this.relay.reportUnknownTypes()),
      startTimer('sweeper', 5 * MINUTE_MS, () => this.sweeper.runOnce()),
      startTimer('reconcile', MINUTE_MS, () => this.reconcile.runOnce()),
      // One each, so that a slow marketplace doesn't hold up the others.
      ...POLL_SOURCES.map((source) =>
        startTimer(`poll ${source.marketplace} ${source.kind}`, 5 * MINUTE_MS, () =>
          this.poller.poll(source),
        ),
      ),
      // It keeps in the database when the next run is due, so that a restart doesn't start one.
      startTimer('catalogue sync', 5 * MINUTE_MS, () => this.catalogue.runIfDue()),
      startTimer('cleanup', 60 * MINUTE_MS, () => this.cleanup.runOnce()),
    ];
  }

  /** Takes no new work and waits for what is running. */
  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      ...this.stopTimers.map((stop) => stop()),
      this.consumer.closeWorkers(this.workers),
    ]);
  }
}
