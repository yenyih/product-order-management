import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { ChannelAdapters } from './channels.module.js';
import { ageOfEvent, reasonOf, tryLater } from './try-later.js';

/** Tells a marketplace when the buyer has every eSIM of an order. */
@Injectable()
export class FulfilledHandler implements OnModuleInit {
  private readonly logger = new Logger(FulfilledHandler.name);

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly handlers: OutboxHandlers,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('order.fulfilled', (id, eventId) => this.handle(id, eventId));
  }

  private async handle(orderId: string, eventId: string): Promise<void> {
    const order = await this.db.order.findUnique({
      where: { id: orderId },
      select: { channel: true, externalOrderId: true },
    });
    // The website learns nothing from this: we emailed the buyer ourselves.
    if (!order || order.channel === 'WEBSITE') return;
    try {
      await this.adapters.of(order.channel).confirmFulfilment(order.externalOrderId);
    } catch (error) {
      this.logger.warn(`Order ${orderId} is not confirmed yet: ${reasonOf(error)}`);
      throw tryLater(error, await ageOfEvent(this.db, this.clock, eventId));
    }
  }
}
