import { Injectable, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock, ClockModule } from '../clock.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { UsageAtRequest } from '../generated/prisma/client.js';
import { check, notFound } from '../http/refusal.js';
import { ProviderClient } from '../provider/provider.client.js';
import { ProviderModule } from '../provider/provider.module.js';
import { ProviderError, type ProviderOrder } from '../provider/provider.types.js';
import { readRefundOrder } from './refund-order.js';
import { refuseChecking } from './refund-rules.js';

/** Calls to the provider at once. Each eSIM takes three, and it allows 50 a second. */
const AT_ONCE = 5;

/** The eSIM of one line. */
interface Esim {
  lineId: string;
  dueAt: Date | null;
  channelOrderNo: string;
  providerOrderNo: string;
  iccid: string;
  activatedAt: Date | null;
}

interface Usage {
  lineId: string;
  usage: UsageAtRequest;
  profileState: string | null;
  usedMb: string | null;
  totalMb: string | null;
  /** Why it is UNKNOWN. */
  error: ProviderError | null;
}

/** What the provider left open, and since when it is asked. */
export interface Unanswered {
  error: ProviderError;
  since: Date;
}

/** Asks the provider about the eSIMs of refunds, and never while a transaction is open. */
@Injectable()
export class RefundChecks {
  constructor(
    private readonly db: PrismaService,
    private readonly provider: ProviderClient,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  /** Asks again how far the eSIMs of a refund were used, for staff who have to decide. */
  async checkUsage(refundId: string, actorId: string): Promise<void> {
    const found = await this.db.refund.findUnique({
      where: { id: refundId },
      select: { orderId: true },
    });
    const order = found && (await readRefundOrder(this.db, found.orderId));
    const refund = order?.refunds.find(({ id }) => id === refundId);
    if (!refund) throw notFound({ code: 'REFUND_NOT_FOUND', message: 'No such refund' });
    check(refuseChecking(order!, refund));
    await this.askAndSave(refundId, await this.esimsOf(refundId), actorId);
  }

  /** The first check, by a job. Null if nothing is left to ask. */
  async checkDueUsage(refundId: string): Promise<Unanswered | null> {
    const due = (await this.esimsOf(refundId)).filter(({ dueAt }) => dueAt !== null);
    const answers = await this.askAndSave(refundId, due, null);
    const error = answers.find((answer) => answer.error)?.error;
    if (!error) return null;
    const since = Math.min(...due.map(({ dueAt }) => dueAt!.getTime()));
    return { error, since: new Date(since) };
  }

  /** The usage stays UNKNOWN, until staff ask. */
  async stopChecking(refundId: string): Promise<void> {
    await this.db.refundLine.updateMany({
      where: { refundId, usageDueAt: { not: null } },
      data: { usageDueAt: null },
    });
  }

  private async esimsOf(refundId: string): Promise<Esim[]> {
    return this.db.$queryRaw<Esim[]>`
      SELECT l.id AS "lineId", l."usageDueAt" AS "dueAt", p."channelOrderNo",
             p."providerOrderNo", p.iccid, p."activatedAt"
      FROM "RefundLine" l JOIN "EsimPurchase" p ON p."unitId" = l."unitId"
      WHERE l."refundId" = ${refundId}::uuid AND l.active AND p.status = 'SUCCEEDED'
        AND p."providerOrderNo" IS NOT NULL AND p.iccid IS NOT NULL
      ORDER BY l.id`;
  }

  private async askAndSave(
    refundId: string,
    esims: Esim[],
    actorId: string | null,
  ): Promise<Usage[]> {
    if (esims.length === 0) return [];
    // From before the answers, so that a check never looks newer than it is.
    const checkedAt = await this.clock.now(this.db);
    const answers = await inGroups(esims, AT_ONCE, (esim) => this.usageOf(esim));
    await this.db.runInTransaction(async (tx) => {
      const { orderId } = await tx.refund.findUniqueOrThrow({
        where: { id: refundId },
        select: { orderId: true },
      });
      await lockOrders(tx, [orderId]);
      const rows = answers.map(({ error, ...answer }) => ({ ...answer, isOpen: error !== null }));
      // Once the refund is decided, what it was decided on stays.
      const saved = await tx.$executeRaw`
        UPDATE "RefundLine" l SET "usageAtRequest" = new.usage,
          "usageCheckedAt" = ${checkedAt}::timestamptz, "profileState" = new."profileState",
          "usedMb" = new."usedMb", "totalMb" = new."totalMb",
          "usageDueAt" = CASE WHEN new."isOpen" THEN l."usageDueAt" END, "updatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS new(
          "lineId" uuid, usage "UsageAtRequest", "profileState" text, "usedMb" text,
          "totalMb" text, "isOpen" boolean), "Refund" r
        WHERE l.id = new."lineId" AND r.id = l."refundId" AND l.active
          AND (r.status = 'REQUESTED' OR l."usageDueAt" IS NOT NULL)`;
      if (saved === 0) return;
      const lines = answers.map(({ lineId, usage }) => ({ lineId, usage }));
      await this.audit.record(tx, [
        {
          actorId,
          action: 'refund.check_usage',
          entity: 'Order',
          entityId: orderId,
          before: null,
          after: { refundId, lines },
        },
      ]);
    });
    return answers;
  }

  private async usageOf(esim: Esim): Promise<Usage> {
    const { lineId, channelOrderNo, providerOrderNo, iccid, activatedAt } = esim;
    const [order, profile, data] = await Promise.all([
      answerOf(this.provider.findOrder(channelOrderNo)),
      answerOf(this.provider.getProfile(iccid)),
      answerOf(this.provider.getUsage(providerOrderNo)),
    ]);
    const hasData = !(data instanceof ProviderError) && data.kind === 'OK';
    const isUsed = activatedAt !== null || (isOrder(order) && wasActivated(order));
    const error = isUsed ? null : problemOf(order, profile);
    return {
      lineId,
      usage: isUsed ? 'USED' : error ? 'UNKNOWN' : 'NOT_ACTIVATED',
      profileState: profile instanceof ProviderError ? null : profile.state,
      usedMb: hasData ? data.usedMb : null,
      totalMb: hasData ? (data.totalMb ?? null) : null,
      error,
    };
  }
}

type Answer<T> = T | ProviderError;

const answerOf = <T>(asked: Promise<T>): Promise<Answer<T>> =>
  asked.catch((error: unknown) => {
    if (error instanceof ProviderError) return error;
    throw error;
  });

const isOrder = (order: Answer<ProviderOrder | null>): order is ProviderOrder =>
  order !== null && !(order instanceof ProviderError);

/** The order statuses in which the eSIM's days have begun, whatever became of it then. */
const ACTIVATED = ['ACTIVATED', 'INUSE', 'USED', 'TERMINATION'];
/** Over, and never used unless it has a start. */
const NOT_ACTIVATED = ['NOTACTIVE', 'EXPIRED', 'ABANDON'];

const wasActivated = ({ orderStatus, activatedStartTime }: ProviderOrder) =>
  ACTIVATED.includes(orderStatus) || activatedStartTime !== undefined;

/** Why the answers don't prove that the eSIM wasn't used. */
function problemOf(order: Answer<ProviderOrder | null>, profile: unknown): ProviderError | null {
  if (order instanceof ProviderError) return order;
  if (!order) return new ProviderError('order/orders', 'no such order');
  if (!NOT_ACTIVATED.includes(order.orderStatus)) {
    return new ProviderError('order/orders', 'unknown order status');
  }
  return profile instanceof ProviderError ? profile : null;
}

/** Runs `work` for `size` items at a time. */
export async function inGroups<T, R>(
  items: T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const done = await Promise.all(items.slice(0, size).map(work));
  return [...done, ...(await inGroups(items.slice(size), size, work))];
}

/** Needs the provider's settings. */
@Module({
  imports: [ClockModule, AuditModule, ProviderModule],
  providers: [RefundChecks],
  exports: [RefundChecks],
})
export class RefundChecksModule {}
