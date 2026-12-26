import { Injectable, Logger } from '@nestjs/common';
import { isLikelyTime } from '../clock.js';
import { PrismaService } from '../db/prisma.service.js';
import type { EsimPurchase } from '../generated/prisma/client.js';
import { raise } from '../orders/order-status.js';
import { SUCCESS } from '../provider/provider.types.js';
import { isSentAndLive, LatePurchaseService, type LockedUnit } from './late-purchase.service.js';
import { refreshOrder, soldForEndedUnits } from './purchase-attention.js';

/** An eSIM as the provider issued it. */
export interface IssuedEsim {
  orderNo: string;
  iccid: string;
  /** Secret: whoever has it can install the eSIM. Never log it. */
  qrCode: string;
  imsi?: string;
  /** The provider's text, which is left out if it isn't a likely time. */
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

/** Why a result could not be used. */
export type ResultError = 'UNKNOWN_PURCHASE' | 'ESIM_CONFLICT';

interface Applied {
  outcome: ResultOutcome;
  error?: ResultError;
}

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
    options: { unchangedSince?: Date } = {},
  ): Promise<ResultOutcome> {
    return (await this.apply(result, options)).outcome;
  }

  /** As `applyResult`, and says why if the result could not be used. */
  async apply(
    result: PurchaseResult,
    { unchangedSince }: { unchangedSince?: Date } = {},
  ): Promise<Applied> {
    const found = await this.db.esimPurchase.findUnique({
      where: { idempotencyKey: result.idempotencyKey },
      select: { id: true, unitId: true },
    });
    if (!found) return { outcome: 'IGNORED', error: 'UNKNOWN_PURCHASE' };

    const { id, unitId } = found;
    const applied = await this.late.inLockedUnit(unitId, async (locked) => {
      const purchase = locked.attempts.find((attempt) => attempt.id === id)!;
      if (unchangedSince && purchase.updatedAt.getTime() !== unchangedSince.getTime()) return IGNORED;
      if (result.code !== SUCCESS) return this.applyFailure(locked, purchase, result);
      return result.esim ? this.applySuccess(locked, purchase, result.esim) : IGNORED;
    });
    const { outcome, error } = applied;
    // Names no order number or ICCID.
    if (error) this.logger.error(`Purchase ${id} was reported with another eSIM or order: ${error}`);
    if (outcome === 'ISSUED') this.logger.log(`Purchase ${id} has its eSIM`);
    if (outcome === 'SURPLUS') this.logger.warn(`Purchase ${id} got an eSIM beside another attempt`);
    if (outcome === 'FAILED') this.logger.warn(`Purchase ${id} failed: ${result.code}`);
    return applied;
  }

  private async applySuccess(
    locked: LockedUnit,
    purchase: EsimPurchase,
    esim: IssuedEsim,
  ): Promise<Applied> {
    const { tx, orderId, attempts, now } = locked;
    const { id, status } = purchase;
    const reported = [id, esim.orderNo, esim.iccid];
    if (purchase.iccid !== null) {
      return purchase.iccid === esim.iccid ? IGNORED : this.refuseConflict(locked, reported);
    }
    const isTaken = await tx.esimPurchase.count({
      where: { id: { not: id }, OR: [{ iccid: esim.iccid }, { providerOrderNo: esim.orderNo }] },
    });
    if (isTaken) return this.refuseConflict(locked, reported);
    const latestActivationTime = parseTime(esim.latestActivationTime);
    if (esim.latestActivationTime !== undefined && !latestActivationTime) {
      this.logger.warn(`Purchase ${id} has an unlikely latest activation time, which is left out`);
    }

    const saveEsim = (state: Partial<EsimPurchase>) =>
      tx.esimPurchase.update({
        where: { id },
        data: {
          providerOrderNo: esim.orderNo,
          iccid: esim.iccid,
          qrCode: esim.qrCode,
          imsi: esim.imsi,
          latestActivationTime,
          failureCode: null,
          failureReportedAt: null,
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
    const failureDisprovedAt = purchase.failureDisprovedAt ?? now;
    const live = attempts.find((attempt) => attempt.id !== id && isSentAndLive(attempt));
    if (!live) {
      await saveEsim({ boughtLateAt: now, failureDisprovedAt });
      await this.late.reopenLatePurchase(locked);
      return { outcome: 'ISSUED' };
    }
    const isOpen = live.status === 'SUBMITTED';
    await saveEsim({
      status: 'SURPLUS',
      boughtLateAt: isOpen ? (purchase.boughtLateAt ?? now) : null,
      failureDisprovedAt,
    });
    await refreshOrder(tx, orderId, now, [
      isOpen ? 'LATE_PURCHASE' : 'SURPLUS_ESIM',
      ...(await soldForEndedUnits(tx, [id])),
    ]);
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
      purchase.failureReportedAt !== null;
    if (isRepeat) return IGNORED;
    const isTaken =
      providerOrderNo !== null &&
      (await tx.esimPurchase.count({ where: { id: { not: id }, providerOrderNo } })) > 0;
    if (isTaken) return this.refuseConflict(locked, [id, providerOrderNo, code]);

    await tx.esimPurchase.update({
      where: { id },
      data: {
        status: 'FAILED',
        failureCode: code,
        providerOrderNo,
        failureReportedAt: now,
        boughtLateAt: null,
        failureDisprovedAt: null,
        resolvedAt: now,
      },
    });
    await this.late.followFailure(locked);
    return { outcome: 'FAILED' };
  }

  /** The provider contradicts itself. The purchase stays as it is, and staff have to ask. */
  private async refuseConflict(
    { tx, orderId, now }: LockedUnit,
    reported: (string | null)[],
  ): Promise<Applied> {
    await refreshOrder(tx, orderId, now, [raise('ESIM_CONFLICT', reported)]);
    return { outcome: 'IGNORED', error: 'ESIM_CONFLICT' };
  }
}

const IGNORED: Applied = { outcome: 'IGNORED' };

function parseTime(text: string | undefined): Date | null {
  const time = new Date(text ?? '');
  return isLikelyTime(time) ? time : null;
}
