import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Clock } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import { OrderIntakeService } from '../orders/order-intake.service.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { MARKETPLACES, NotFoundError, WrongCurrencyError } from './channel-adapter.js';
import { ChannelAdapters } from './channels.module.js';
import { ageOfEvent, reasonOf, tryLater } from './try-later.js';

/** A push can overtake the marketplace's own API. An order still unknown by then isn't ours. */
const UNKNOWN_AFTER_MS = 5 * 60_000;

/**
 * Fetches what a push or a poll found, and passes it on. Both only name an order, so it doesn't
 * matter which came first, or how often.
 */
@Injectable()
export class FetchHandler implements OnModuleInit {
  private readonly logger = new Logger(FetchHandler.name);

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly intake: OrderIntakeService,
    private readonly handlers: OutboxHandlers,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('order.fetch', (id, eventId) => this.handle(id, eventId));
  }

  private async handle(entityId: string, eventId: string): Promise<void> {
    const { marketplace, kind, externalId } = parseEntityId(entityId);
    if (kind === 'REFUND') {
      // The refund task replaces this.
      this.logger.log(`Refunds are not handled yet: ${entityId}`);
      return;
    }
    try {
      await this.intake.upsert(await this.adapters.of(marketplace).fetchOrder(externalId));
    } catch (error) {
      if (error instanceof WrongCurrencyError) {
        this.logger.error(`${entityId} was not taken in, and nothing is bought: ${error.message}`);
        return;
      }
      const age = await ageOfEvent(this.db, this.clock, eventId);
      if (error instanceof NotFoundError && age >= UNKNOWN_AFTER_MS) {
        this.logger.log(`${entityId} is unknown to the marketplace`);
        return;
      }
      this.logger.warn(`${entityId} has to wait: ${reasonOf(error)}`);
      throw tryLater(error, age);
    }
  }
}

function parseEntityId(entityId: string) {
  const [, channel, kind, externalId] = /^(\w+):(ORDER|REFUND):(.+)$/.exec(entityId) ?? [];
  const marketplace = MARKETPLACES.find((name) => name === channel);
  if (!marketplace || !kind || !externalId) throw new Error(`Not an order to fetch: ${entityId}`);
  return { marketplace, kind, externalId };
}
