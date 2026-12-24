import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { Clock } from '../clock.js';
import { marketplaceGoLiveAt } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import { OrderIntakeService } from '../orders/order-intake.service.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { Sweeper } from '../outbox/sweeper.js';
import { RefundService } from '../refunds/refund.service.js';
import { type Marketplace, MARKETPLACES, WrongCurrencyError } from './channel-adapter.js';
import { ChannelAdapters } from './channels.module.js';
import { MarketplaceFetches, type StartedFetch, unfinishedFetches } from './marketplace-fetches.js';
import { reasonOf, tryLater } from './try-later.js';

/** The sweep leaves a fetch alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * 60_000;

/**
 * Fetches what a push or a poll found, and passes it on. Both only name an order or refund, so it doesn't
 * matter which came first, or how often.
 */
@Injectable()
export class FetchHandler implements OnModuleInit {
  private readonly logger = new Logger(FetchHandler.name);
  private readonly goLiveAt = marketplaceGoLiveAt();

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly fetches: MarketplaceFetches,
    private readonly intake: OrderIntakeService,
    private readonly refunds: RefundService,
    private readonly handlers: OutboxHandlers,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('order.fetch', (id, eventId) => this.handle(id, eventId));
    this.sweeper.register('marketplace-fetches', {
      type: 'order.fetch',
      due: async () => {
        const now = await this.clock.now(this.db);
        return unfinishedFetches(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }

  private async handle(entityId: string, eventId: string): Promise<void> {
    const { marketplace, kind, externalId } = parseEntityId(entityId);
    const started = await this.fetches.start(marketplace, kind, externalId);
    if (!started) return;
    try {
      if (kind === 'REFUND') await this.takeInRefund(marketplace, externalId, entityId);
      else await this.takeIn(marketplace, externalId, entityId);
    } catch (error) {
      return this.saveFailure(entityId, eventId, started, error);
    }
    await this.fetches.finish(started);
  }

  /** False if the order is left out. */
  private async takeIn(
    marketplace: Marketplace,
    externalId: string,
    entityId: string,
  ): Promise<boolean> {
    const order = await this.adapters.of(marketplace).fetchOrder(externalId);
    // An old order is still pushed and listed whenever it changes. Whoever served it before this
    // system existed did so without us.
    if (order.orderedAt < this.goLiveAt) {
      this.logger.log(`${entityId} is left out: it was placed before MARKETPLACE_GO_LIVE_AT`);
      return false;
    }
    await this.intake.upsert(order);
    return true;
  }

  /** The push or poll of its order may still be on the way, so an unknown order is fetched first. */
  private async takeInRefund(marketplace: Marketplace, externalId: string, entityId: string) {
    const readAt = await this.clock.now(this.db);
    const refund = await this.adapters.of(marketplace).fetchRefund(externalId);
    const { externalOrderId } = refund;
    const known = await this.db.order.findUnique({
      where: { channel_externalOrderId: { channel: marketplace, externalOrderId } },
      select: { id: true },
    });
    if (!known && !(await this.takeIn(marketplace, externalOrderId, entityId))) return;
    if (await this.refunds.applyMarketplace(marketplace, refund, readAt)) return;
    this.logger.warn(`${entityId} does not fit its order, and was not stored`);
  }

  /** Throws what makes the job wait or fail, unless another job goes on in its place. */
  private async saveFailure(
    entityId: string,
    eventId: string,
    started: StartedFetch,
    error: unknown,
  ): Promise<void> {
    const reason = reasonOf(error);
    if (error instanceof WrongCurrencyError) {
      await this.fetches.finish(started, reason);
      this.logger.error(`${entityId} was not taken in: ${reason}`);
      return;
    }
    const age = (await this.clock.now(this.db)).getTime() - started.firstTriedAt.getTime();
    const failure = tryLater(error, age);
    if (failure instanceof UnrecoverableError) {
      if (!(await this.fetches.finish(started, reason))) return;
      this.logger.error(`${entityId} was not taken in: ${failure.message}`);
      throw failure;
    }
    await this.fetches.noteError(started, reason);
    this.logger.warn(`${entityId} has to wait: ${reason}`);
    if (await hasNewerEvent(this.db, 'order.fetch', entityId, eventId)) return;
    throw failure;
  }
}

function parseEntityId(entityId: string) {
  const [, channel, kind, externalId] = /^(\w+):(ORDER|REFUND):(.+)$/.exec(entityId) ?? [];
  const marketplace = MARKETPLACES.find((name) => name === channel);
  if (!marketplace || !externalId) throw new Error(`Not an order to fetch: ${entityId}`);
  return { marketplace, kind: kind as 'ORDER' | 'REFUND', externalId };
}
