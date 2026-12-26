import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Clock } from '../clock.js';
import { runExclusively } from '../db/advisory-lock.js';
import { lockOrders } from '../db/bulk.js';
import { PrismaService } from '../db/prisma.service.js';
import { flagOrders } from '../orders/order-status.js';
import { OutboxHandlers } from '../outbox/handlers.js';
import { ProviderClient } from '../provider/provider.client.js';
import { isUsable, SUCCESS } from '../provider/provider.types.js';
import { IssueService } from './issue.service.js';
import { findUnflaggedDelays } from './purchase-attention.js';

/** After the first send, and between two checks. */
const CHECK_EVERY_MS = 10 * 60_000;
const MAX_ROWS = 1000;
/** The failure code when a lookup shows that an order failed. Only its webhook says why. */
const ISSUE_FAILED = 'ISSUE_FAILED';

/** Finds out what became of accepted purchases whose webhook doesn't come, and alerts staff. */
@Injectable()
export class ReconcileService implements OnModuleInit {
  private readonly logger = new Logger(ReconcileService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly provider: ProviderClient,
    private readonly issues: IssueService,
    private readonly clock: Clock,
    private readonly handlers: OutboxHandlers,
  ) {}

  onModuleInit(): void {
    this.handlers.registerHandler('purchase.check', (id) => this.check(id));
  }

  /**
   * Returns how many checks it queued. Any number of workers can run it at once. If one part fails,
   * the other still runs, and then it throws.
   */
  async runOnce(): Promise<number> {
    const [flagging, checks] = await Promise.allSettled([this.flagDelays(), this.queueChecks()]);
    if (flagging.status === 'fulfilled' && checks.status === 'fulfilled') return checks.value;
    const failures = [flagging, checks].flatMap((result) =>
      result.status === 'rejected' ? [String(result.reason?.message)] : [],
    );
    throw new Error(`Reconciliation failed: ${failures.join('; ')}`);
  }

  /** Shows staff the orders that have waited too long, each once. */
  private async flagDelays(): Promise<void> {
    const flagged = await this.db.runInTransaction(async (tx) => {
      const now = await this.clock.now(tx);
      const found = await findUnflaggedDelays(tx, now, { limit: MAX_ROWS });
      if (found.length === 0) return [];
      await lockOrders(tx, found);
      // Some may have got their outcome, or the flag, before they were locked.
      const delayed = await findUnflaggedDelays(tx, now, { limit: MAX_ROWS, among: found });
      await flagOrders(tx, delayed, 'PURCHASE_DELAYED');
      return delayed;
    });
    if (flagged.length === 0) return;
    this.logger.error(`Orders that wait too long for an eSIM: ${flagged.join(', ')}`);
  }

  private async queueChecks(): Promise<number> {
    const queued = await runExclusively(this.db, 'reconcile', async (tx) => {
      const before = new Date((await this.clock.now(tx)).getTime() - CHECK_EVERY_MS);
      return tx.$executeRaw`
        INSERT INTO "OutboxEvent" (type, "entityId")
        SELECT 'purchase.check', p.id FROM "EsimPurchase" p
        WHERE p.status = 'SUBMITTED' AND p."providerOrderNo" IS NOT NULL
          AND p."submittedAt" <= ${before}::timestamptz
          -- The newest event of each: one NOT EXISTS for both would read the whole table.
          AND COALESCE((
            SELECT max(event."createdAt") FROM "OutboxEvent" event
            WHERE event."entityId" = p.id::text AND event.type = 'purchase.check'
          ), '-infinity') <= ${before}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM "OutboxEvent" queued
            WHERE queued."entityId" = p.id::text AND queued.type = 'purchase.check'
              AND queued."publishedAt" IS NULL)
        ORDER BY p."submittedAt" LIMIT ${MAX_ROWS}`;
    });
    return queued ?? 0;
  }

  /** Throws when the lookup fails, so that the job is tried again. */
  private async check(purchaseId: string): Promise<void> {
    const purchase = await this.db.esimPurchase.findUnique({
      where: { id: purchaseId },
      select: {
        status: true,
        idempotencyKey: true,
        channelOrderNo: true,
        providerOrderNo: true,
        updatedAt: true,
      },
    });
    if (purchase?.status !== 'SUBMITTED' || purchase.providerOrderNo === null) return;
    const { idempotencyKey, channelOrderNo, updatedAt: unchangedSince } = purchase;

    const order = await this.provider.findOrder(channelOrderNo);
    if (!order) {
      this.logger.warn(`The provider accepted purchase ${purchaseId}, but shows no order for it`);
      return;
    }
    const { orderNo, iccid, qrCode, imsi, latestActivationTime } = order;
    if (!isUsable(order)) {
      await this.issues.applyResult(
        { idempotencyKey, code: ISSUE_FAILED, orderNo },
        { unchangedSince },
      );
    } else if (iccid && qrCode) {
      const esim = { orderNo, iccid, qrCode, imsi, latestActivationTime };
      await this.issues.applyResult({ idempotencyKey, code: SUCCESS, esim }, { unchangedSince });
    }
    // Otherwise the provider is still at it.
  }
}
