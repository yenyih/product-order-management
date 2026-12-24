import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { EsimPurchase } from '../generated/prisma/client.js';
import { SUCCESS } from '../provider/provider.types.js';
import { isSentAndLive, LatePurchaseService, type LockedUnit } from './late-purchase.service.js';
import { refreshOrder } from './purchase-attention.js';

/** An eSIM as the provider issued it. */
export interface IssuedEsim {
  orderNo: string;
  iccid: string;
  /** Secret: whoever has it can install the eSIM. Never log it. */
  qrCode: string;
  imsi?: string;
  /** The provider's text, which is left out if it isn't a time. */
  latestActivationTime?: string;
}

/** What the provider says became of an order that it had accepted. */
export interface PurchaseResult {
  idempotencyKey: string;
  /** "0000" is a success, and comes with the eSIM. */
  code: string;
  esim?: IssuedEsim;
  /** Of a failure. A success has it in `esim`. */
  orderNo?: string;
}

export type ResultOutcome = 'ISSUED' | 'FAILED' | 'SURPLUS' | 'IGNORED';

/** Applies the provider's results, from webhooks and lookups alike, each at most once. */
@Injectable()
export class IssueService {
  private readonly logger = new Logger(IssueService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly late: LatePurchaseService,
  ) {}

  /**
   * Safe to call any number of times, also at once and with results that contradict each other: a
   * success wins, whichever comes first. For a result that was looked up, `unchangedSince` is the
   * purchase's `updatedAt` from before the lookup. The result is ignored if it has changed since,
   * as a webhook may have brought newer news.
   */
  async applyResult(
    result: PurchaseResult,
    { unchangedSince }: { unchangedSince?: Date } = {},
  ): Promise<ResultOutcome> {
    const found = await this.db.esimPurchase.findUnique({
      where: { idempotencyKey: result.idempotencyKey },
      select: { id: true, unitId: true },
    });
    if (!found) return 'IGNORED';

    const { id, unitId } = found;
    const { outcome, problem } = await this.late.inLockedUnit(unitId, async (locked) => {
      const purchase = locked.attempts.find((attempt) => attempt.id === id)!;
      if (unchangedSince && purchase.updatedAt.getTime() !== unchangedSince.getTime()) return IGNORED;
      if (result.code !== SUCCESS) return this.applyFailure(locked, purchase, result);
      return result.esim ? this.applySuccess(locked, purchase, result.esim) : IGNORED;
    });
    if (problem) this.logger.error(`Purchase ${id}: ${problem}`);
    if (outcome === 'ISSUED') this.logger.log(`Purchase ${id} has its eSIM`);
    if (outcome === 'SURPLUS') this.logger.warn(`Purchase ${id} got an eSIM beside another attempt`);
    if (outcome === 'FAILED') this.logger.warn(`Purchase ${id} failed: ${result.code}`);
    return outcome;
  }

  private async applySuccess(
    locked: LockedUnit,
    purchase: EsimPurchase,
    esim: IssuedEsim,
  ): Promise<Applied> {
    const { tx, orderId, attempts, now } = locked;
    const { id, status } = purchase;
    if (purchase.iccid !== null) {
      if (purchase.iccid === esim.iccid) return IGNORED;
      return { ...IGNORED, problem: 'the provider reports another eSIM than the one it issued' };
    }
    const isTaken = await tx.esimPurchase.count({
      where: { id: { not: id }, OR: [{ iccid: esim.iccid }, { providerOrderNo: esim.orderNo }] },
    });
    if (isTaken) return { ...IGNORED, problem: "the provider reports another purchase's eSIM" };

    const saveEsim = (state: Partial<EsimPurchase>) =>
      tx.esimPurchase.update({
        where: { id },
        data: {
          providerOrderNo: esim.orderNo,
          iccid: esim.iccid,
          qrCode: esim.qrCode,
          imsi: esim.imsi,
          latestActivationTime: parseTime(esim.latestActivationTime),
          failureCode: null,
          resolvedAt: now,
          ...state,
        },
      });

    if (status === 'CREATED' || isSentAndLive(purchase)) {
      await saveEsim({});
      await this.late.issue(locked, id);
      return { outcome: 'ISSUED' };
    }
    // We took it for failed, or never sent, or have used another one meanwhile.
    const live = attempts.find((attempt) => attempt.id !== id && isSentAndLive(attempt));
    if (!live) {
      await saveEsim({ boughtLateAt: now });
      await this.late.reopenLatePurchase(locked);
      return { outcome: 'ISSUED' };
    }
    const isOpen = live.status === 'SUBMITTED';
    await saveEsim({
      status: 'SURPLUS',
      boughtLateAt: isOpen ? (purchase.boughtLateAt ?? now) : null,
    });
    await refreshOrder(tx, orderId, now, [isOpen ? 'LATE_PURCHASE' : 'SURPLUS_ESIM']);
    await this.late.markFinanceStale(locked);
    return { outcome: 'SURPLUS' };
  }

  private async applyFailure(
    locked: LockedUnit,
    purchase: EsimPurchase,
    { code, orderNo }: PurchaseResult,
  ): Promise<Applied> {
    const { tx, now } = locked;
    const { id, status, iccid } = purchase;
    // It has its eSIM, or was never sent.
    if (iccid !== null || status === 'SUCCEEDED' || status === 'CANCELLED') return IGNORED;
    const providerOrderNo = orderNo ?? purchase.providerOrderNo;
    const isRepeat =
      status === 'FAILED' &&
      purchase.failureCode === code &&
      purchase.providerOrderNo === providerOrderNo &&
      purchase.boughtLateAt === null;
    if (isRepeat) return IGNORED;
    const isTaken =
      providerOrderNo !== null &&
      (await tx.esimPurchase.count({ where: { id: { not: id }, providerOrderNo } })) > 0;
    if (isTaken) return { ...IGNORED, problem: "the provider reports another purchase's order" };

    await tx.esimPurchase.update({
      where: { id },
      data: {
        status: 'FAILED',
        failureCode: code,
        providerOrderNo,
        boughtLateAt: null,
        resolvedAt: now,
      },
    });
    await this.late.followFailure(locked);
    return { outcome: 'FAILED' };
  }
}

/** `problem` is for the log, so it names no order number, ICCID or QR code. */
interface Applied {
  outcome: ResultOutcome;
  problem?: string;
}

const IGNORED: Applied = { outcome: 'IGNORED' };

function parseTime(text: string | undefined): Date | null {
  const time = new Date(text ?? '');
  return Number.isNaN(time.getTime()) ? null : time;
}
