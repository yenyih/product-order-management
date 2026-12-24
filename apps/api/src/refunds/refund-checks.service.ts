import { Injectable, Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock, ClockModule } from '../clock.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import { Prisma, type UsageAtRequest } from '../generated/prisma/client.js';
import { check, notFound } from '../http/refusal.js';
import { ProviderClient } from '../provider/provider.client.js';
import { ProviderModule } from '../provider/provider.module.js';
import { ProviderError, type ProviderOrder } from '../provider/provider.types.js';
import { lockRefundOrder, readRefundOrder } from './refund-order.js';
import { refuseChecking } from './refund-rules.js';

/** Calls to the provider at once. Each eSIM takes three, and it allows 50 a second. */
const AT_ONCE = 5;

/** The eSIM of one line. */
interface Esim {
  lineId: string;
  unitId: string;
  usageDueAt: Date | null;
  terminationDueAt: Date | null;
  channelOrderNo: string;
  providerOrderNo: string;
  iccid: string;
  activatedAt: Date | null;
}

interface Usage {
  lineId: string;
  unitId: string;
  usage: UsageAtRequest;
  profileState: string | null;
  usedMb: string | null;
  totalMb: string | null;
  /** Why it is UNKNOWN. */
  error: ProviderError | null;
}

/** What a refund needs from the provider. */
export type Question = 'usage' | 'termination';

/** What the provider left open about one eSIM, and since when it is asked. */
export interface OpenLine {
  lineId: string;
  dueAt: Date;
  error: ProviderError;
}
export interface Unanswered {
  question: Question;
  lines: OpenLine[];
}

/** As in the column `terminationResult`, which also has FAILED. */
type TerminationResult = 'DONE' | 'NOT_SUPPORTED' | 'NOT_ALLOWED' | 'NOT_USED' | 'MISMATCH';

/**
 * Asks the provider about the eSIMs of refunds, and ends those that were refunded. Never while a
 * transaction is open.
 */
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
    const due = (await this.esimsOf(refundId)).filter((esim) => esim.usageDueAt !== null);
    const answers = await this.askAndSave(refundId, due, null);
    return unanswered('usage', answers, due.map(({ lineId, usageDueAt }) => ({ lineId, dueAt: usageDueAt! })));
  }

  /**
   * Ends the refunded eSIMs that are in use, as a buyer may have saved the QR code. The provider
   * can't end one that wasn't used yet: if it is later, its status event makes it due again.
   */
  async terminateDue(refundId: string): Promise<Unanswered | null> {
    const due = (await this.esimsOf(refundId)).filter((esim) => esim.terminationDueAt !== null);
    if (due.length === 0) return null;
    const answers = await inGroups(due, AT_ONCE, async (esim) => {
      const answer = await answerOf(this.terminate(esim));
      const error = answer instanceof ProviderError ? answer : null;
      return { esim, result: answer instanceof ProviderError ? null : answer, error };
    });
    await this.db.runInTransaction(async (tx) => {
      const orderId = await lockOrderOf(tx, refundId);
      const rows = answers.map(({ esim, result, error }) => ({
        lineId: esim.lineId,
        dueAt: esim.terminationDueAt,
        result,
        error: error?.message ?? null,
      }));
      // Another job may have done it meanwhile, and is then refused here. Or it became due again.
      const saved = await tx.$queryRaw<{ lineId: string; result: string | null }[]>`
        UPDATE "RefundLine" l SET "terminationResult" = new.result, "terminationError" = new.error,
          "terminationDueAt" = CASE WHEN new.result IS NULL THEN l."terminationDueAt" END,
          "updatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS new(
          "lineId" uuid, "dueAt" timestamptz, result text, error text)
        WHERE l.id = new."lineId"
          AND (l."terminationDueAt" = new."dueAt"
            OR (new.result = 'DONE' AND l."terminationResult" IS DISTINCT FROM 'DONE'))
        RETURNING l.id AS "lineId", l."terminationResult" AS result`;
      const lines = saved.filter(({ result }) => result !== null);
      if (lines.length > 0) await this.record(tx, orderId, 'terminate', { refundId, lines }, null);
    });
    return unanswered(
      'termination',
      answers,
      due.map(({ lineId, terminationDueAt }) => ({ lineId, dueAt: terminationDueAt! })),
    );
  }

  /**
   * Without an answer the usage stays UNKNOWN, until staff ask, and the termination has FAILED. A
   * line that was answered or became due again since is left alone.
   */
  async giveUp(refundId: string, question: Question, lines: OpenLine[]): Promise<void> {
    await this.db.runInTransaction(async (tx) => {
      const { orderId } = await tx.refund.findUniqueOrThrow({
        where: { id: refundId },
        select: { orderId: true },
      });
      await lockRefundOrder(tx, orderId);
      const rows = JSON.stringify(lines.map(({ lineId, dueAt }) => ({ lineId, dueAt })));
      const given = Prisma.sql`jsonb_to_recordset(${rows}::jsonb) AS given(
        "lineId" uuid, "dueAt" timestamptz)`;
      const saved = await (question === 'usage'
        ? tx.$queryRaw<{ id: string }[]>`
            UPDATE "RefundLine" l SET "usageDueAt" = NULL, "updatedAt" = now()
            FROM ${given} WHERE l.id = given."lineId" AND l."usageDueAt" = given."dueAt"
            RETURNING l.id`
        : tx.$queryRaw<{ id: string }[]>`
            UPDATE "RefundLine" l SET "terminationDueAt" = NULL, "terminationResult" = 'FAILED',
              "updatedAt" = now()
            FROM ${given} WHERE l.id = given."lineId" AND l."terminationDueAt" = given."dueAt"
            RETURNING l.id`);
      if (saved.length === 0) return;
      const lineIds = saved.map(({ id }) => id);
      await this.record(tx, orderId, 'give_up', { refundId, question, lineIds }, null);
    });
  }

  /** Throws ProviderError. */
  private async terminate(esim: Esim): Promise<TerminationResult> {
    const { channelOrderNo, providerOrderNo, iccid } = esim;
    const order = await this.provider.findOrder(channelOrderNo);
    if (!order) throw new ProviderError('order/orders', 'no such order');
    // By an earlier try whose answer was lost.
    if (order.orderStatus === 'TERMINATION') return 'DONE';
    if (order.orderStatus === 'ACTIVATED') return 'NOT_ALLOWED';
    if (!IN_USE.includes(order.orderStatus)) return 'NOT_USED';
    const { kind } = await this.provider.terminate(providerOrderNo, iccid);
    return kind === 'TERMINATED' ? 'DONE' : kind;
  }

  private record(
    tx: Tx,
    orderId: string,
    action: string,
    after: object,
    actorId: string | null,
  ): Promise<void> {
    return this.audit.record(tx, [
      { actorId, action: `refund.${action}`, entity: 'Order', entityId: orderId, before: null, after },
    ]);
  }

  private async esimsOf(refundId: string): Promise<Esim[]> {
    return this.db.$queryRaw<Esim[]>`
      SELECT l.id AS "lineId", l."unitId", l."usageDueAt", l."terminationDueAt", p."channelOrderNo",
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
      const orderId = await lockOrderOf(tx, refundId);
      const rows = answers.map(({ error, ...answer }) => ({ ...answer, isOpen: error !== null }));
      // Once the refund is decided, what it was decided on stays. So does what a later check has
      // found, and the line may be about another unit by now.
      const saved = await tx.$queryRaw<{ lineId: string; usage: UsageAtRequest }[]>`
        UPDATE "RefundLine" l SET "usageAtRequest" = new.usage,
          "usageCheckedAt" = ${checkedAt}::timestamptz, "profileState" = new."profileState",
          "usedMb" = new."usedMb", "totalMb" = new."totalMb",
          "usageDueAt" = CASE WHEN new."isOpen" THEN l."usageDueAt" END, "updatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS new(
          "lineId" uuid, "unitId" uuid, usage "UsageAtRequest", "profileState" text, "usedMb" text,
          "totalMb" text, "isOpen" boolean), "Refund" r
        WHERE l.id = new."lineId" AND l."unitId" = new."unitId" AND r.id = l."refundId" AND l.active
          AND (r.status = 'REQUESTED' OR l."usageDueAt" IS NOT NULL)
          AND (l."usageCheckedAt" IS NULL OR l."usageCheckedAt" <= ${checkedAt}::timestamptz)
        RETURNING l.id AS "lineId", l."usageAtRequest"::text AS usage`;
      if (saved.length === 0) return;
      const lines = saved.sort((a, b) => (a.lineId < b.lineId ? -1 : 1));
      await this.record(tx, orderId, 'check_usage', { refundId, lines }, actorId);
    });
    return answers;
  }

  private async usageOf(esim: Esim): Promise<Usage> {
    const { lineId, unitId, channelOrderNo, providerOrderNo, iccid, activatedAt } = esim;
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
      unitId,
      usage: isUsed ? 'USED' : error ? 'UNKNOWN' : 'NOT_ACTIVATED',
      profileState: profile instanceof ProviderError ? null : profile.state,
      usedMb: hasData ? data.usedMb : null,
      totalMb: hasData ? (data.totalMb ?? null) : null,
      error,
    };
  }
}

/** Null if every answer came. `due` is in the order of `answers`. */
function unanswered(
  question: Question,
  answers: { error: ProviderError | null }[],
  due: Omit<OpenLine, 'error'>[],
): Unanswered | null {
  const lines = due.flatMap((line, index) => {
    const { error } = answers[index]!;
    return error ? [{ ...line, error }] : [];
  });
  return lines.length > 0 ? { question, lines } : null;
}

async function lockOrderOf(tx: Tx, refundId: string): Promise<string> {
  const { orderId } = await tx.refund.findUniqueOrThrow({
    where: { id: refundId },
    select: { orderId: true },
  });
  await lockOrders(tx, [orderId]);
  return orderId;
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
/** Those in which the provider lets us end it. */
const IN_USE = ['INUSE', 'USED'];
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
