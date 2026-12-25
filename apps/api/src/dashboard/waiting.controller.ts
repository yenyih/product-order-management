import { Controller, Get, Module } from '@nestjs/common';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { PrismaService } from '../db/prisma.service.js';
import { PriceLists } from '../pricing/price-lists.service.js';
import { AdminPricesModule } from '../pricing/prices.controller.js';
import { refundsThatNeed } from '../refunds/refund-lists.service.js';

interface Counts {
  orders: number;
  /** Those that whoever asks can do something about. */
  refunds: number;
  listingsOverLimit: number;
  listingProblems: number;
  failedImports: number;
}

/** What waits for someone. Each number is that of a list with a filter, which has the things. */
@Controller('admin/waiting')
export class WaitingController {
  constructor(
    private readonly db: PrismaService,
    private readonly prices: PriceLists,
  ) {}

  @Get()
  @RequirePermission('orders.view')
  async counts(@CurrentUser() staff: CurrentStaff) {
    const [counts] = await this.db.$queryRaw<[Counts]>`
      SELECT
        (SELECT count(*)::int FROM "Order" WHERE status = 'NEEDS_ATTENTION') AS orders,
        (SELECT count(*)::int FROM "Refund" r WHERE ${refundsThatNeed(staff.role)}) AS refunds,
        (SELECT count(*)::int FROM "Listing" WHERE "limitBreach") AS "listingsOverLimit",
        (SELECT count(*)::int FROM "Listing" WHERE "marketplaceStatus" = 'FAILED')
          AS "listingProblems",
        (SELECT count(*)::int FROM "MarketplaceFetch" WHERE status = 'FAILED') AS "failedImports"`;
    return {
      ...counts,
      pricesNotTaken: await this.prices.countNotTaken(),
      pricesBelowCost: await this.prices.countBelowCost(),
    };
  }
}

/** For the API only. */
@Module({ imports: [AdminPricesModule], controllers: [WaitingController] })
export class WaitingModule {}
