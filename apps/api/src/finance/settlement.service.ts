import { money, toText } from '@esim/domain';
import { Injectable, Logger, Module } from '@nestjs/common';
import type { SettlementInput } from '../channels/channel-adapter.js';
import { ChannelAdapters, ChannelsModule } from '../channels/channels.module.js';
import { reasonOf, tryLater } from '../channels/try-later.js';
import { Clock, ClockModule } from '../clock.js';
import { marketplaceGoLiveAt } from '../config.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Channel, OrderSettlement } from '../generated/prisma/client.js';
import { RetryLater } from '../outbox/handlers.js';
import { FinanceModule, FinanceService } from './finance.service.js';
import {
  isFigureComplete,
  isFigureFinal,
  isLastRead,
  nextReadAfter,
  settledOrderOf,
  type SettledOrder,
} from './settlement-rules.js';

/** After this a read that was started counts as lost, and another one may start. */
const CLAIM_MS = 5 * 60_000;

/** A settlement with what its order says about it. */
interface StoredSettlement {
  settlement: OrderSettlement;
  order: SettledOrder;
  /** Those that aren't cancelled. */
  openItemIds: string[];
}

/** Of a read that was saved. */
export interface ReadResult {
  /** Null too if it failed, but nothing is left for the job to wait for. */
  failure: RetryLater | null;
}

/** Keeps what the marketplaces pay us for each order. */
@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);
  private readonly goLiveAt = marketplaceGoLiveAt();

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
    private readonly finance: FinanceService,
  ) {}

  /**
   * Asks the marketplace, if that is due. Safe to run any number of times at once: of reads that
   * overlap, the one that was started last counts. What it brings, or that it failed, is saved
   * together with the profit that follows from it. Null if nothing was saved. `failure` is what the
   * job has to throw.
   */
  async readIfDue(orderId: string): Promise<ReadResult | null> {
    // Before the call: what happens during it may be missing in the answer.
    const startedAt = await this.clock.now(this.db);
    if (!(await this.claim(orderId, startedAt))) return null;
    const { channel, externalOrderId, orderedAt } = await this.db.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { channel: true, externalOrderId: true, orderedAt: true },
    });
    if (channel === 'WEBSITE') return null;
    if (orderedAt < this.goLiveAt) {
      await this.db.orderSettlement.update({ where: { orderId }, data: { nextReadAt: null } });
      return null;
    }
    try {
      const { final, entries } = await this.adapters.of(channel).fetchSettlement(externalOrderId);
      return await this.save(orderId, startedAt, final, entries);
    } catch (error) {
      return this.saveFailure(orderId, startedAt, error);
    }
  }

  /** False if no read is due. Of any number of jobs at once, only one gets true. */
  private async claim(orderId: string, now: Date): Promise<boolean> {
    const { count } = await this.db.orderSettlement.updateMany({
      where: { orderId, nextReadAt: { lte: now } },
      data: { nextReadAt: new Date(now.getTime() + CLAIM_MS) },
    });
    return count === 1;
  }

  private async save(
    orderId: string,
    startedAt: Date,
    isFinalThere: boolean,
    entries: SettlementInput[],
  ): Promise<ReadResult | null> {
    const saved = await this.db.runInTransaction(async (tx) => {
      // As the order is now: a refund or cancellation may have come during the read.
      const { settlement, order, openItemIds } = await lockSettlement(tx, orderId);
      if (hasNewerRead(settlement, startedAt)) return null;
      const before = await readTotal(tx, orderId);
      const skipped = await saveEntries(tx, orderId, order.channel, startedAt, entries);
      const now = await readTotal(tx, orderId);
      const isSame = settlement.readAt !== null && now.total === before.total;
      const sameTotalSince = (isSame && settlement.sameTotalSince) || startedAt;
      const read = {
        startedAt,
        isFinalThere,
        hasSkipped: skipped.length > 0,
        hasAllItems: openItemIds.every((id) => now.itemIds.has(id)),
        sameTotalSince,
      };
      const isFinal = isFigureFinal(order, read);
      const isOver = !isFinal && isLastRead(order, startedAt);
      // One more, once, if all that is missing is that the total stays the same.
      const isExtraRead = isOver && !settlement.isExtraRead && isFigureComplete(order, read);
      const hasGivenUp = isOver && !isExtraRead;
      await tx.orderSettlement.update({
        where: { orderId },
        data: {
          isFinal,
          isExtraRead,
          readAt: startedAt,
          sameTotalSince,
          nextReadAt: isFinal || hasGivenUp ? null : nextReadAfter(order, startedAt),
          failedReads: 0,
          failingSince: null,
          isTriedDaily: false,
        },
      });
      await this.finance.recompute([orderId]);
      return { channel: order.channel, skipped, hasGivenUp };
    });
    if (!saved) return null;
    const { channel, skipped, hasGivenUp } = saved;
    if (skipped.length > 0) {
      this.logger.warn(
        `Order ${orderId}: ${channel} transactions that belong to another order were left out: ` +
          skipped.join(', '),
      );
    }
    if (hasGivenUp) this.warnGivenUp(orderId, 'the marketplace has no final figure');
    return { failure: null };
  }

  private async saveFailure(
    orderId: string,
    startedAt: Date,
    error: unknown,
  ): Promise<ReadResult | null> {
    const reason = reasonOf(error);
    const saved = await this.db.runInTransaction(async (tx) => {
      const { settlement, order } = await lockSettlement(tx, orderId);
      // Nothing is left to read once the figure is final, even if this read was started later.
      if (hasNewerRead(settlement, startedAt) || settlement.isFinal) return null;
      const failingSince = settlement.failingSince ?? startedAt;
      const failure = tryLater(error, startedAt.getTime() - failingSince.getTime());
      const retry = failure instanceof RetryLater ? failure : null;
      const hasGivenUp = !retry && isLastRead(order, startedAt);
      // Not due before that, so that other changes to the order don't ask again meanwhile.
      const nextReadAt = nextReadAfter(order, startedAt, retry?.delayMs);
      await tx.orderSettlement.update({
        where: { orderId },
        data: {
          failedReads: { increment: 1 },
          failingSince,
          isTriedDaily: !retry,
          isExtraRead: settlement.isExtraRead && !hasGivenUp,
          nextReadAt: hasGivenUp ? null : nextReadAt,
        },
      });
      await this.finance.recompute([orderId]);
      // After a refund or cancellation during the read, there is nothing that the job could wait for.
      const isPutOff = retry && nextReadAt.getTime() > startedAt.getTime() + retry.delayMs;
      const isNewlyDaily = !retry && !settlement.isTriedDaily;
      return { failure: isPutOff ? null : retry, retry, hasGivenUp, isNewlyDaily };
    });
    if (!saved) return null;
    const what = `The settlement of order ${orderId}`;
    if (saved.hasGivenUp) this.warnGivenUp(orderId, reason);
    else if (saved.retry) this.logger.warn(`${what} has to wait: ${reason}`);
    else if (saved.isNewlyDaily) {
      this.logger.warn(`${what} could not be read for 24 hours, and is tried once a day now: ${reason}`);
    }
    return { failure: saved.failure };
  }

  private warnGivenUp(orderId: string, reason: string): void {
    this.logger.warn(`Order ${orderId}: gave up on its settlement, the profit stays an estimate: ${reason}`);
  }
}

async function lockSettlement(tx: Tx, orderId: string): Promise<StoredSettlement> {
  await lockOrders(tx, [orderId]);
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { channel: true, orderedAt: true, cancelledAt: true },
  });
  const items = await tx.orderItem.findMany({
    where: { orderId },
    select: { id: true, cancelledAt: true },
  });
  const settlement = await tx.orderSettlement.findUniqueOrThrow({ where: { orderId } });
  const isOpen = (item: { cancelledAt: Date | null }) => !order.cancelledAt && !item.cancelledAt;
  return {
    settlement,
    order: settledOrderOf({ ...order, items }, settlement.refundedAt),
    openItemIds: items.filter(isOpen).map(({ id }) => id),
  };
}

const hasNewerRead = ({ readAt }: OrderSettlement, startedAt: Date) =>
  readAt !== null && readAt >= startedAt;

/** What the stored entries of an order add up to, and the items that they name. */
async function readTotal(
  tx: Tx,
  orderId: string,
): Promise<{ total: string; itemIds: Set<string | null> }> {
  const entries = await tx.settlementEntry.findMany({
    where: { orderId },
    select: { orderItemId: true, amountMyr: true },
  });
  return {
    total: toText(entries.reduce((sum, { amountMyr }) => sum.plus(money(amountMyr)), money('0'))),
    itemIds: new Set(entries.map(({ orderItemId }) => orderItemId)),
  };
}

/**
 * Makes the stored entries of the order the same as the list, which has to be complete. Shopee has
 * one for each order, Lazada one for each transaction. Returns the numbers that another order has
 * already. Those stay there, and are left out here.
 */
async function saveEntries(
  tx: Tx,
  orderId: string,
  channel: Channel,
  fetchedAt: Date,
  entries: SettlementInput[],
): Promise<string[]> {
  // Pages can shift while they are read, and ranges of days overlap. Both bring some twice.
  const rows = [...new Map(entries.map((entry) => [entry.externalId, entry])).values()].map(
    (entry) => ({ ...entry, amountMyr: toText(entry.amountMyr) }),
  );
  await tx.$executeRaw`
    DELETE FROM "SettlementEntry" WHERE "orderId" = ${orderId}::uuid
      AND "externalId" <> ALL(${rows.map(({ externalId }) => externalId)}::text[])`;
  if (rows.length === 0) return [];
  const saved = await tx.$queryRaw<{ externalId: string }[]>`
    INSERT INTO "SettlementEntry" ("orderId", "orderItemId", source, "externalId", type,
      "amountMyr", "occurredAt", "fetchedAt")
    SELECT ${orderId}::uuid, i.id, ${channel}::"IntegrationSource", new."externalId", new.type,
      new."amountMyr", new."occurredAt", ${fetchedAt}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS new(
      "externalId" text, "externalLineId" text, type text, "amountMyr" numeric,
      "occurredAt" timestamptz)
    LEFT JOIN "OrderItem" i
      ON i."orderId" = ${orderId}::uuid AND i."externalLineId" = new."externalLineId"
    ORDER BY new."externalId"
    ON CONFLICT (source, "externalId") DO UPDATE SET "orderItemId" = EXCLUDED."orderItemId",
      type = EXCLUDED.type, "amountMyr" = EXCLUDED."amountMyr",
      "occurredAt" = EXCLUDED."occurredAt", "fetchedAt" = EXCLUDED."fetchedAt", "updatedAt" = now()
    WHERE "SettlementEntry"."orderId" = EXCLUDED."orderId"
    RETURNING "externalId"`;
  const ours = new Set(saved.map(({ externalId }) => externalId));
  return rows.map(({ externalId }) => externalId).filter((externalId) => !ours.has(externalId));
}

@Module({
  imports: [ClockModule, ChannelsModule, FinanceModule],
  providers: [SettlementService],
  exports: [SettlementService],
})
export class SettlementModule {}
