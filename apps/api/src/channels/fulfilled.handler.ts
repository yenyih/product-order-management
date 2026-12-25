import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { Clock } from '../clock.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { isFulfilled } from '../orders/fulfilled.js';
import { raise, refreshOrderStatus } from '../orders/order-status.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { hasNewerEvent } from '../outbox/newer-event.js';
import { Sweeper } from '../outbox/sweeper.js';
import { ChannelAdapters } from './channels.module.js';
import { reasonOf, tryLater } from './try-later.js';

/** The sweep leaves an order alone for this long after its last event. */
const SWEEP_AFTER_MS = 10 * 60_000;

/** Tells a marketplace when the buyer has every eSIM of an order. */
@Injectable()
export class FulfilledHandler implements OnModuleInit {
  private readonly logger = new Logger(FulfilledHandler.name);

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly handlers: OutboxHandlers,
    private readonly sweeper: Sweeper,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('order.fulfilled', (id, eventId) => this.handle(id, eventId));
    this.sweeper.register('channel-confirmations', {
      type: 'order.fulfilled',
      due: async () => {
        const now = await this.clock.now(this.db);
        return unconfirmedOrders(new Date(now.getTime() - SWEEP_AFTER_MS));
      },
    });
  }

  private async handle(orderId: string, eventId: string): Promise<void> {
    const order = await this.db.order.findUnique({
      where: { id: orderId },
      select: { channel: true, externalOrderId: true, channelConfirmedAt: true },
    });
    // The website learns nothing from this: we emailed the buyer ourselves.
    if (!order || order.channel === 'WEBSITE' || order.channelConfirmedAt) return;
    try {
      await this.adapters.of(order.channel).confirmFulfilment(order.externalOrderId);
    } catch (error) {
      return this.saveFailure(orderId, eventId, error);
    }
    await this.db.runInTransaction(async (tx) => {
      await lockOrders(tx, [orderId]);
      const channelConfirmedAt = await this.clock.now(tx);
      await tx.order.update({ where: { id: orderId }, data: { channelConfirmedAt } });
      await refreshOrderStatus(tx, orderId, { remove: ['CONFIRM_FAILED'] });
    });
  }

  /** Throws what makes the job wait or fail, unless another job goes on in its place. */
  private async saveFailure(orderId: string, eventId: string, error: unknown): Promise<void> {
    const failure = tryLater(error, await this.triedFor(orderId));
    if (failure instanceof UnrecoverableError) {
      if (!(await this.giveUp(orderId))) return;
      this.logger.error(`Order ${orderId} was not confirmed: ${failure.message}`);
      throw failure;
    }
    this.logger.warn(`Order ${orderId} is not confirmed yet: ${reasonOf(error)}`);
    if (await hasNewerEvent(this.db, 'order.fulfilled', orderId, eventId)) return;
    throw failure;
  }

  /** Milliseconds since the first job for this order went out, the sweep's later ones aside. */
  private async triedFor(orderId: string): Promise<number> {
    const { _min } = await this.db.outboxEvent.aggregate({
      where: { type: 'order.fulfilled', entityId: orderId },
      _min: { publishedAt: true },
    });
    const now = await this.clock.now(this.db);
    // The relay notes the time just after it sent the job, which may already run by then.
    return _min.publishedAt ? now.getTime() - _min.publishedAt.getTime() : 0;
  }

  /** False if another job has confirmed the order meanwhile. */
  private giveUp(orderId: string): Promise<boolean> {
    return this.db.runInTransaction(async (tx) => {
      await lockOrders(tx, [orderId]);
      const { channelConfirmedAt } = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { channelConfirmedAt: true },
      });
      if (channelConfirmedAt) return false;
      await refreshOrderStatus(tx, orderId, { add: [raise('CONFIRM_FAILED', null)] });
      return true;
    });
  }
}

/**
 * Marketplace orders whose buyer has everything, except those that were given up. PROCESSING means
 * that nothing was delivered. The newest event is looked up for each order: NOT EXISTS would read
 * the whole table.
 */
const unconfirmedOrders = (lastEventBefore: Date) => Prisma.sql`
  SELECT o.id::text AS "entityId" FROM "Order" o
  WHERE o.channel <> 'WEBSITE' AND o."channelConfirmedAt" IS NULL AND o.status <> 'PROCESSING'
    AND ${isFulfilled}
    AND 'CONFIRM_FAILED' <> ALL(string_to_array(COALESCE(o."attentionReason", ''), ','))
    AND COALESCE((
      SELECT max(event."createdAt") FROM "OutboxEvent" event
      WHERE event."entityId" = o.id::text AND event.type = 'order.fulfilled'
    ), '-infinity') <= ${lastEventBefore}::timestamptz`;
