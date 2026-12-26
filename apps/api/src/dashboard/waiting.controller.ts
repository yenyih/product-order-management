import { Controller, Get, Module } from '@nestjs/common';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import type { Marketplace } from '../channels/channel-adapter.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { LISTED } from '../pricing/price-book.js';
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
  offSaleShopee: number;
  offSaleLazada: number;
}

/**
 * What the provider no longer sells and a marketplace still does, or will once the listing is
 * published. Our website doesn't show such products. Each is in one listing of a channel at most.
 */
const offSaleOn = (channel: Marketplace) => Prisma.sql`(
  SELECT count(*)::int FROM "ProviderProduct" p
  JOIN "ListingVariation" v
    ON v."productId" = p.id AND v.channel = ${channel}::"Channel" AND v.active
  JOIN "Listing" l ON l.id = v."listingId" AND l.status = ANY(${LISTED}::"ListingStatus"[])
  WHERE NOT p."onSale")`;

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
    const [{ offSaleShopee, offSaleLazada, ...counts }] = await this.db.$queryRaw<[Counts]>`
      SELECT
        (SELECT count(*)::int FROM "Order" WHERE status = 'NEEDS_ATTENTION') AS orders,
        (SELECT count(*)::int FROM "Refund" r WHERE ${refundsThatNeed(staff.role)}) AS refunds,
        (SELECT count(*)::int FROM "Listing" WHERE "limitBreach") AS "listingsOverLimit",
        (SELECT count(*)::int FROM "Listing" WHERE "marketplaceStatus" = 'FAILED')
          AS "listingProblems",
        (SELECT count(*)::int FROM "MarketplaceFetch" WHERE status = 'FAILED') AS "failedImports",
        ${offSaleOn('SHOPEE')} AS "offSaleShopee", ${offSaleOn('LAZADA')} AS "offSaleLazada"`;
    return {
      ...counts,
      productsOffSale: { SHOPEE: offSaleShopee, LAZADA: offSaleLazada },
      pricesNotTaken: await this.prices.countNotTaken(),
      pricesBelowCost: await this.prices.countBelowCost(),
    };
  }
}

/** For the API only. */
@Module({ imports: [AdminPricesModule], controllers: [WaitingController] })
export class WaitingModule {}
