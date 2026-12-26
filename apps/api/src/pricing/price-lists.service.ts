import { type Channel, money, roundMyr, toText } from '@esim/domain';
import { Injectable } from '@nestjs/common';
import { can } from '../auth/permissions.js';
import { PrismaService } from '../db/prisma.service.js';
import {
  type ListingStatus,
  type ProductType,
  Prisma,
  type PushStatus,
  type Role,
} from '../generated/prisma/client.js';
import { containing, pageOf } from '../http/paging.js';
import { readPrices } from './pricing.service.js';
import { costMyr, LISTED, lossOf, priceOf, readSetting, type Setting } from './price-book.js';

export interface PriceFilters {
  channel: Channel;
  destination?: string;
  /** A part of the product's code or name. */
  search?: string;
  pushStatus?: PushStatus;
  overridden?: boolean;
  /** Whether the price is under the cost. */
  belowCost?: boolean;
  /** Whether the product's listing breaks a limit. */
  breach?: boolean;
  /** The last product code of the page before. */
  cursor?: string;
  limit: number;
}

interface PriceRow {
  productId: string;
  productCode: string;
  name: string;
  destinationId: string;
  destination: string;
  type: ProductType;
  usageDays: number;
  dataGb: number | null;
  onSale: boolean;
  netPriceUsd: string;
  overrideMyr: string | null;
  listingId: string | null;
  title: string;
  status: ListingStatus;
  limitBreach: boolean;
  /** Null if there is no marketplace to send the price to. */
  pushStatus: PushStatus | null;
  lastPushedPriceMyr: string | null;
  pushError: string | null;
}

/** Only these are sent to a marketplace. */
const IS_PUSHED = Prisma.sql`v.channel <> 'WEBSITE'
  AND l.status = ANY(${LISTED}::"ListingStatus"[])`;

/** What staff see of prices. */
@Injectable()
export class PriceLists {
  constructor(private readonly db: PrismaService) {}

  /** One row per product, by code. `role` decides about costs. */
  async list(filters: PriceFilters, role: Role) {
    const { channel, destination, search, pushStatus, overridden, cursor, limit } = filters;
    const { belowCost, breach } = filters;
    const setting = await readSetting(this.db);
    const conditions = [
      Prisma.sql`true`,
      ...(destination ? [Prisma.sql`p."destinationId" = ${destination}::uuid`] : []),
      ...(search
        ? [
            Prisma.sql`(p."productCode" ILIKE ${containing(search)}
              OR p.raw->>'productName' ILIKE ${containing(search)})`,
          ]
        : []),
      ...(pushStatus
        ? [Prisma.sql`v."pushStatus" = ${pushStatus}::"PushStatus" AND ${IS_PUSHED}`]
        : []),
      ...(overridden === undefined
        ? []
        : [Prisma.sql`(cp.id IS NOT NULL) = ${overridden}::boolean`]),
      ...(belowCost === undefined
        ? []
        : [
            Prisma.sql`(p.id = ANY(${await this.idsBelowCost(channel, setting)}::uuid[]))
              = ${belowCost}::boolean`,
          ]),
      ...(breach === undefined
        ? []
        : [Prisma.sql`COALESCE(l."limitBreach", false) = ${breach}::boolean`]),
      ...(cursor ? [Prisma.sql`p."productCode" > ${cursor}`] : []),
    ];
    const rows = await this.db.$queryRaw<PriceRow[]>`
      SELECT p.id AS "productId", p."productCode",
        COALESCE(p.raw->>'productName', p."productCode") AS name, d.id AS "destinationId",
        d.name AS destination, p.type::text AS type, p."usageDays", p."dataGb", p."onSale",
        p."netPriceUsd"::text, cp."overrideMyr"::text, l.id AS "listingId", l.title,
        l.status::text AS status, l."limitBreach",
        CASE WHEN ${IS_PUSHED} THEN v."pushStatus"::text END AS "pushStatus",
        v."lastPushedPriceMyr"::text, v."pushError"
      FROM "ProviderProduct" p
      JOIN "Destination" d ON d.id = p."destinationId"
      LEFT JOIN "ChannelPrice" cp ON cp."productId" = p.id AND cp.channel = ${channel}::"Channel"
      LEFT JOIN "ListingVariation" v
        ON v."productId" = p.id AND v.channel = ${channel}::"Channel" AND v.active
      LEFT JOIN "Listing" l ON l.id = v."listingId"
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY p."productCode" LIMIT ${limit + 1}`;
    const seesCosts = can(role, 'profit.view');
    const page = pageOf(rows, limit, (last) => last.productCode);
    return {
      items: page.items.map((row) => {
        const product = { netPriceUsd: money(row.netPriceUsd) };
        const priced = {
          product,
          overrideMyr: row.overrideMyr === null ? null : money(row.overrideMyr),
        };
        const price = priceOf(setting, priced);
        const margin = price.minus(costMyr(product.netPriceUsd, setting.usdMyrRate));
        return {
          productId: row.productId,
          productCode: row.productCode,
          name: row.name,
          destination: { id: row.destinationId, name: row.destination },
          type: row.type,
          usageDays: row.usageDays,
          dataGb: row.dataGb,
          onSale: row.onSale,
          defaultMyr: toText(priceOf(setting, { product, overrideMyr: null })),
          overrideMyr: row.overrideMyr,
          priceMyr: toText(price),
          /** Everyone may know that, but not the cost itself. */
          isBelowCost: !lossOf(setting, priced).isZero(),
          listing: row.listingId && {
            id: row.listingId,
            title: row.title,
            status: row.status,
            limitBreach: row.limitBreach,
          },
          push: row.pushStatus && {
            status: row.pushStatus,
            lastAcceptedMyr: row.lastPushedPriceMyr,
            error: row.pushError,
          },
          ...(seesCosts && {
            costUsd: row.netPriceUsd,
            /** Before the channel's fee. */
            marginMyr: toText(margin),
            marginPct: price.isZero() ? null : toText(roundMyr(margin.times(100).dividedBy(price))),
          }),
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  /** How many prices `belowCost` finds, on each channel. */
  async countBelowCost(): Promise<Record<Channel, number>> {
    const setting = await readSetting(this.db);
    const losses = (await readPrices(this.db)).filter((each) => !lossOf(setting, each).isZero());
    const count = (channel: Channel) => losses.filter((each) => each.channel === channel).length;
    return { WEBSITE: count('WEBSITE'), SHOPEE: count('SHOPEE'), LAZADA: count('LAZADA') };
  }

  /** How many prices the marketplaces did not take, as `pushStatus` finds them. */
  async countNotTaken(): Promise<{ SHOPEE: number; LAZADA: number }> {
    const rows = await this.db.$queryRaw<{ channel: Channel; count: number }[]>`
      SELECT v.channel::text AS channel, count(*)::int AS count
      FROM "ListingVariation" v JOIN "Listing" l ON l.id = v."listingId"
      WHERE v.active AND v."pushStatus" = 'FAILED' AND ${IS_PUSHED}
      GROUP BY v.channel`;
    const count = (channel: Channel) => rows.find((row) => row.channel === channel)?.count ?? 0;
    return { SHOPEE: count('SHOPEE'), LAZADA: count('LAZADA') };
  }

  /** Compared here and not in SQL, so that prices are worked out in one place only. */
  private async idsBelowCost(channel: Channel, setting: Setting): Promise<string[]> {
    const rows = await this.db.$queryRaw<
      { id: string; netPriceUsd: string; overrideMyr: string | null }[]
    >`
      SELECT p.id, p."netPriceUsd"::text, cp."overrideMyr"::text FROM "ProviderProduct" p
      LEFT JOIN "ChannelPrice" cp ON cp."productId" = p.id AND cp.channel = ${channel}::"Channel"`;
    return rows
      .filter(({ netPriceUsd, overrideMyr }) => {
        const product = { netPriceUsd: money(netPriceUsd) };
        const override = overrideMyr === null ? null : money(overrideMyr);
        return !lossOf(setting, { product, overrideMyr: override }).isZero();
      })
      .map(({ id }) => id);
  }
}
