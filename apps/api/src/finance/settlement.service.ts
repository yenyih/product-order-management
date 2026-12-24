import { toText } from '@esim/domain';
import { Injectable, Logger, Module } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import type { SettlementInput } from '../channels/channel-adapter.js';
import { ChannelAdapters, ChannelsModule } from '../channels/channels.module.js';
import { reasonOf, tryLater } from '../channels/try-later.js';
import { Clock, ClockModule } from '../clock.js';
import { marketplaceGoLiveAt } from '../config.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { type Channel, type OrderSettlement, Prisma } from '../generated/prisma/client.js';
import { RetryLater } from '../outbox/handlers.js';

const DAY_MS = 24 * 60 * 60_000;
const READ_EVERY_MS = DAY_MS;
/**
 * UNCONFIRMED: how long after paying a refund a marketplace takes it out of its figure. Until the
 * figure changes, or this has passed, we take it that the refund is missing.
 */
const REFUND_POSTED_WITHIN_MS = 14 * DAY_MS;
/** After the order. */
const GIVE_UP_AFTER_MS = 120 * DAY_MS;

type StoredSettlement = OrderSettlement & {
  order: { channel: Channel; orderedAt: Date };
};

/** Keeps what the marketplaces pay us for each order. */
@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);
  private readonly goLiveAt = marketplaceGoLiveAt();

  constructor(
    private readonly db: PrismaService,
    private readonly clock: Clock,
    private readonly adapters: ChannelAdapters,
  ) {}

  /**
   * Asks the marketplace, if that is due. Safe to run any number of times at once: of reads that
   * overlap, the one that was started last counts. If it fails, that is saved, and this returns what
   * the job has to throw.
   */
  async readIfDue(orderId: string): Promise<RetryLater | UnrecoverableError | null> {
    // Before the call: a refund that is paid during it may be missing in the answer.
    const startedAt = await this.clock.now(this.db);
    const due = await this.db.orderSettlement.findFirst({
      where: { orderId, nextReadAt: { lte: startedAt } },
      select: { order: { select: { channel: true, externalOrderId: true, orderedAt: true } } },
    });
    if (!due || due.order.channel === 'WEBSITE') return null;
    const { channel, externalOrderId, orderedAt } = due.order;
    if (orderedAt < this.goLiveAt) {
      await this.db.orderSettlement.update({ where: { orderId }, data: { nextReadAt: null } });
      return null;
    }
    try {
      const { final, entries } = await this.adapters.of(channel).fetchSettlement(externalOrderId);
      await this.save(orderId, startedAt, final, entries);
      return null;
    } catch (error) {
      return this.saveFailure(orderId, startedAt, error);
    }
  }

  private async save(
    orderId: string,
    startedAt: Date,
    isFinalThere: boolean,
    entries: SettlementInput[],
  ): Promise<void> {
    const saved = await this.db.runInTransaction(async (tx) => {
      const settlement = await lockSettlement(tx, orderId);
      if (hasNewerRead(settlement, startedAt)) return null;
      const skipped = await saveEntries(tx, settlement, startedAt, entries);
      const { _sum } = await tx.settlementEntry.aggregate({
        where: { orderId },
        _sum: { amountMyr: true },
      });
      const netMyr = _sum.amountMyr ?? new Prisma.Decimal(0);
      const { refundedAt, beforeRefundMyr, order } = settlement;
      const isAfterRefund = refundedAt === null || startedAt > refundedAt;
      const isSame = beforeRefundMyr !== null && toText(beforeRefundMyr) === toText(netMyr);
      const mayBePosted =
        refundedAt === null || startedAt.getTime() - refundedAt.getTime() >= REFUND_POSTED_WITHIN_MS;
      const isStale = settlement.isStale && (!isAfterRefund || (isSame && !mayBePosted));
      // A figure that lacks one of its parts would look like the whole.
      const isFinal = isFinalThere && skipped.length === 0;
      const isOver = startedAt >= givingUpAt(settlement);
      const isDone = isFinal && !isStale;
      const next = isDone || isOver ? null : new Date(startedAt.getTime() + READ_EVERY_MS);
      await tx.orderSettlement.update({
        where: { orderId },
        data: {
          isFinal,
          isStale,
          readAt: startedAt,
          // The refund came during this read, so the next one is due already.
          nextReadAt: isAfterRefund ? next : settlement.nextReadAt,
          ...(!isAfterRefund && { beforeRefundMyr: netMyr }),
          failedReads: 0,
          failingSince: null,
        },
      });
      return { channel: order.channel, skipped, hasGivenUp: isAfterRefund && isOver && !isDone };
    });
    if (!saved) return;
    const { channel, skipped, hasGivenUp } = saved;
    if (skipped.length > 0) {
      this.logger.warn(
        `Order ${orderId}: ${channel} transactions that belong to another order were left out: ` +
          skipped.join(', '),
      );
    }
    if (hasGivenUp) this.warnGivenUp(orderId, 'the marketplace has no final figure');
  }

  private async saveFailure(
    orderId: string,
    startedAt: Date,
    error: unknown,
  ): Promise<RetryLater | UnrecoverableError | null> {
    const reason = reasonOf(error);
    const saved = await this.db.runInTransaction(async (tx) => {
      const settlement = await lockSettlement(tx, orderId);
      if (hasNewerRead(settlement, startedAt)) return null;
      const failingSince = settlement.failingSince ?? startedAt;
      const failure = tryLater(error, startedAt.getTime() - failingSince.getTime());
      const isWaiting = failure instanceof RetryLater;
      const hasGivenUp = !isWaiting && startedAt >= givingUpAt(settlement);
      // Not due before that, so that other changes to the order don't ask again meanwhile.
      const delayMs = isWaiting ? failure.delayMs : READ_EVERY_MS;
      await tx.orderSettlement.update({
        where: { orderId },
        data: {
          failedReads: { increment: 1 },
          failingSince,
          nextReadAt: hasGivenUp ? null : new Date(startedAt.getTime() + delayMs),
        },
      });
      return { failure, hasGivenUp };
    });
    if (!saved) return null;
    if (saved.hasGivenUp) this.warnGivenUp(orderId, reason);
    else this.logger.warn(`The settlement of order ${orderId} has to wait: ${reason}`);
    return saved.failure;
  }

  private warnGivenUp(orderId: string, reason: string): void {
    this.logger.warn(`Order ${orderId}: gave up on its settlement, the profit stays an estimate: ${reason}`);
  }
}

async function lockSettlement(tx: Tx, orderId: string): Promise<StoredSettlement> {
  await lockOrders(tx, [orderId]);
  return tx.orderSettlement.findUniqueOrThrow({
    where: { orderId },
    include: { order: { select: { channel: true, orderedAt: true } } },
  });
}

const hasNewerRead = ({ readAt }: OrderSettlement, startedAt: Date) =>
  readAt !== null && readAt >= startedAt;

/** A refund after that gets the time that a marketplace may take to post it. */
function givingUpAt({ order, refundedAt }: StoredSettlement): Date {
  return new Date(
    Math.max(
      order.orderedAt.getTime() + GIVE_UP_AFTER_MS,
      (refundedAt?.getTime() ?? 0) + REFUND_POSTED_WITHIN_MS,
    ),
  );
}

/**
 * Adds the entries, or replaces those that we have under the same number. Shopee has one for each
 * order, Lazada one for each transaction. Returns the numbers that another order has already.
 */
async function saveEntries(
  tx: Tx,
  { orderId, order }: StoredSettlement,
  fetchedAt: Date,
  entries: SettlementInput[],
): Promise<string[]> {
  // Pages can shift while they are read, and bring one twice.
  const rows = [...new Map(entries.map((entry) => [entry.externalId, entry])).values()].map(
    (entry) => ({ ...entry, amountMyr: toText(entry.amountMyr) }),
  );
  if (rows.length === 0) return [];
  const saved = await tx.$queryRaw<{ externalId: string }[]>`
    INSERT INTO "SettlementEntry" ("orderId", "orderItemId", source, "externalId", type,
      "amountMyr", "occurredAt", "fetchedAt")
    SELECT ${orderId}::uuid, i.id, ${order.channel}::"IntegrationSource", new."externalId", new.type,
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
  imports: [ClockModule, ChannelsModule],
  providers: [SettlementService],
  exports: [SettlementService],
})
export class SettlementModule {}
