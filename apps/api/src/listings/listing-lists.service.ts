import { type Channel, dayText, money, toText } from '@esim/domain';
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
import { dataLabelOf, LISTED, priceOf, readLimits, readSetting } from '../pricing/price-book.js';
import { describeListing } from './listing-description.js';
import { listingNotFound } from './listing.service.js';
import { actionsOf, figuresOf, shownLimits } from './listing-rules.js';
import { readPrices, readPushes } from './listing-store.js';

export interface ListingFilters {
  channel?: Channel;
  destination?: string;
  productType?: ProductType;
  status?: ListingStatus;
  /** A part of the title. */
  search?: string;
  breach?: boolean;
  /** How it stands at its marketplace. */
  marketplace?: PushStatus;
  /** The last id of the page before. */
  cursor?: string;
  limit: number;
}

export interface ProductFilters {
  channel?: Channel;
  /** Whether the product is in no listing of the channel that is live or being published. */
  unlisted?: boolean;
  destination?: string;
  productType?: ProductType;
  /** A part of the product's code or name. */
  search?: string;
  onSale?: boolean;
  /** The last product code of the page before. */
  cursor?: string;
  limit: number;
}

interface ListingRow {
  id: string;
  channel: Channel;
  destinationId: string;
  destination: string;
  countryCodes: string[];
  productType: ProductType;
  title: string;
  tier1Name: string;
  tier2Name: string;
  status: ListingStatus;
  version: number;
  limitBreach: boolean;
  externalItemId: string | null;
  marketplaceStatus: PushStatus | null;
  marketplaceError: string | null;
  options1: number;
  options2: number;
  createdAt: Date;
  updatedAt: Date;
}

interface VariationRow {
  id: string;
  sku: string;
  productId: string;
  productCode: string;
  name: string;
  usageDays: number;
  validityDays: number;
  dataGb: number | null;
  activation: string | null;
  onSale: boolean;
  netPriceUsd: string;
  overrideMyr: string | null;
  option1: string;
  option2: string;
  pushStatus: PushStatus;
  lastPushedPriceMyr: string | null;
  pushError: string | null;
}

interface ProductRow {
  id: string;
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
  listingTitle: string;
  listingStatus: ListingStatus;
}

/** What staff see of listings, and of the products for them. */
@Injectable()
export class ListingLists {
  constructor(private readonly db: PrismaService) {}

  /** The newest first. `role` decides which actions are named. */
  async list(filters: ListingFilters, role: Role) {
    const { channel, destination, productType, status, search, breach, marketplace } = filters;
    const { cursor, limit } = filters;
    const rows = await this.rows(
      [
        ...(channel ? [Prisma.sql`l.channel = ${channel}::"Channel"`] : []),
        ...(destination ? [Prisma.sql`l."destinationId" = ${destination}::uuid`] : []),
        ...(productType ? [Prisma.sql`l."productType" = ${productType}::"ProductType"`] : []),
        ...(status ? [Prisma.sql`l.status = ${status}::"ListingStatus"`] : []),
        ...(search ? [Prisma.sql`l.title ILIKE ${containing(search)}`] : []),
        ...(breach === undefined ? [] : [Prisma.sql`l."limitBreach" = ${breach}::boolean`]),
        ...(marketplace
          ? [Prisma.sql`l."marketplaceStatus" = ${marketplace}::"PushStatus"`]
          : []),
        ...(cursor ? [Prisma.sql`l.id < ${cursor}::uuid`] : []),
      ],
      limit + 1,
    );
    const page = pageOf(rows, limit, (last) => last.id);
    return { ...page, items: await this.views(page.items, role) };
  }

  /** What a new listing can be made for, and what each channel allows. */
  async choices() {
    const destinations = await this.db.destination.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    const { WEBSITE, SHOPEE, LAZADA } = await readLimits(this.db);
    return {
      destinations,
      limits: {
        WEBSITE: shownLimits(WEBSITE),
        SHOPEE: shownLimits(SHOPEE),
        LAZADA: shownLimits(LAZADA),
      },
    };
  }

  async detail(id: string, role: Role) {
    const [row] = await this.rows([Prisma.sql`l.id = ${id}::uuid`], 1);
    if (!row) throw listingNotFound();
    const [view] = await this.views([row], role);
    const setting = await readSetting(this.db);
    const options = await this.db.listingOption.findMany({
      where: { listingId: id, removedAt: null },
      orderBy: [{ tier: 'asc' }, { position: 'asc' }],
      select: { tier: true, label: true },
    });
    const variations = await this.db.$queryRaw<VariationRow[]>`
      SELECT v.id, v.sku, v."productId", p."productCode",
        COALESCE(p.raw->>'productName', p."productCode") AS name, p."usageDays", p."validityDays",
        p."dataGb", p.raw->>'activeType' AS activation, p."onSale", p."netPriceUsd"::text,
        cp."overrideMyr"::text, o1.label AS option1, o2.label AS option2,
        v."pushStatus"::text AS "pushStatus", v."lastPushedPriceMyr"::text, v."pushError"
      FROM "ListingVariation" v
      JOIN "ListingOption" o1 ON o1.id = v."option1Id"
      JOIN "ListingOption" o2 ON o2.id = v."option2Id"
      JOIN "ProviderProduct" p ON p.id = v."productId"
      LEFT JOIN "ChannelPrice" cp ON cp.channel = v.channel AND cp."productId" = v."productId"
      WHERE v."listingId" = ${id}::uuid AND v."removedAt" IS NULL
      ORDER BY o1.position, o2.position`;
    const isPushed =
      row.channel !== 'WEBSITE' && (LISTED as ListingStatus[]).includes(row.status);
    const labels = (tier: number) =>
      options.filter((option) => option.tier === tier).map(({ label }) => label);
    return {
      ...view!,
      description: describeListing(row, variations),
      tier1Name: row.tier1Name,
      tier2Name: row.tier2Name,
      options1: labels(1),
      options2: labels(2),
      variations: variations.map((each) => ({
        id: each.id,
        sku: each.sku,
        option1: each.option1,
        option2: each.option2,
        product: {
          id: each.productId,
          productCode: each.productCode,
          name: each.name,
          usageDays: each.usageDays,
          dataGb: each.dataGb,
          onSale: each.onSale,
        },
        overrideMyr: each.overrideMyr,
        priceMyr: toText(priceOf(setting, pricedOf(each))),
        /** Null if there is no marketplace to send the price to. */
        push: isPushed
          ? {
              status: each.pushStatus,
              lastAcceptedMyr: each.lastPushedPriceMyr,
              error: each.pushError,
            }
          : null,
      })),
    };
  }

  /** By product code. With a channel, also what each sells at there and in which listing. */
  async products(filters: ProductFilters, role: Role) {
    const { channel, unlisted, destination, productType, search, onSale, cursor, limit } = filters;
    const setting = await readSetting(this.db);
    const conditions = [
      Prisma.sql`true`,
      ...(unlisted === undefined ? [] : [Prisma.sql`(l.id IS NULL) = ${unlisted}::boolean`]),
      ...(destination ? [Prisma.sql`p."destinationId" = ${destination}::uuid`] : []),
      ...(productType ? [Prisma.sql`p.type = ${productType}::"ProductType"`] : []),
      ...(search
        ? [
            Prisma.sql`(p."productCode" ILIKE ${containing(search)}
              OR p.raw->>'productName' ILIKE ${containing(search)})`,
          ]
        : []),
      ...(onSale === undefined ? [] : [Prisma.sql`p."onSale" = ${onSale}::boolean`]),
      ...(cursor ? [Prisma.sql`p."productCode" > ${cursor}`] : []),
    ];
    const rows = await this.db.$queryRaw<ProductRow[]>`
      SELECT p.id, p."productCode", COALESCE(p.raw->>'productName', p."productCode") AS name,
        d.id AS "destinationId", d.name AS destination, p.type::text AS type, p."usageDays",
        p."dataGb", p."onSale", p."netPriceUsd"::text, cp."overrideMyr"::text,
        l.id AS "listingId", l.title AS "listingTitle", l.status::text AS "listingStatus"
      FROM "ProviderProduct" p
      JOIN "Destination" d ON d.id = p."destinationId"
      LEFT JOIN "ChannelPrice" cp
        ON cp."productId" = p.id AND cp.channel = ${channel ?? null}::"Channel"
      LEFT JOIN "ListingVariation" v
        ON v."productId" = p.id AND v.channel = ${channel ?? null}::"Channel" AND v.active
      LEFT JOIN "Listing" l
        ON l.id = v."listingId" AND l.status = ANY(${LISTED}::"ListingStatus"[])
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY p."productCode" LIMIT ${limit + 1}`;
    const page = pageOf(rows, limit, (last) => last.productCode);
    return {
      ...page,
      items: page.items.map((row) => ({
        id: row.id,
        productCode: row.productCode,
        name: row.name,
        destination: { id: row.destinationId, name: row.destination },
        type: row.type,
        usageDays: row.usageDays,
        dataGb: row.dataGb,
        /** The options it has to have in a listing. */
        option1: dataLabelOf(row.dataGb),
        option2: dayText(row.usageDays),
        onSale: row.onSale,
        ...(channel && {
          priceMyr: toText(priceOf(setting, pricedOf(row))),
          listing: row.listingId && {
            id: row.listingId,
            title: row.listingTitle,
            status: row.listingStatus,
          },
        }),
        ...(can(role, 'profit.view') && { costUsd: row.netPriceUsd }),
      })),
    };
  }

  private rows(conditions: Prisma.Sql[], limit: number): Promise<ListingRow[]> {
    return this.db.$queryRaw`
      SELECT l.id, l.channel::text AS channel, d.id AS "destinationId", d.name AS destination,
        d."countryCodes", l."productType"::text AS "productType", l.title, l."tier1Name",
        l."tier2Name", l.status::text AS status, l.version, l."limitBreach", l."createdAt",
        l."updatedAt", l."externalItemId", l."marketplaceStatus"::text AS "marketplaceStatus",
        l."marketplaceError",
        (SELECT count(*)::int FROM "ListingOption" o
          WHERE o."listingId" = l.id AND o.tier = 1 AND o."removedAt" IS NULL) AS options1,
        (SELECT count(*)::int FROM "ListingOption" o
          WHERE o."listingId" = l.id AND o.tier = 2 AND o."removedAt" IS NULL) AS options2
      FROM "Listing" l JOIN "Destination" d ON d.id = l."destinationId"
      WHERE ${Prisma.join([Prisma.sql`true`, ...conditions], ' AND ')}
      ORDER BY l.id DESC LIMIT ${limit}`;
  }

  private async views(rows: ListingRow[], role: Role) {
    const setting = await readSetting(this.db);
    const limits = await readLimits(this.db);
    const prices = await readPrices(
      this.db,
      rows.map(({ id }) => id),
      setting,
    );
    const isOnMarketplace = ({ channel, status }: ListingRow) =>
      channel !== 'WEBSITE' && status === 'LIVE';
    const pushes = await readPushes(this.db, rows.filter(isOnMarketplace).map(({ id }) => id));
    return rows.map((row) => ({
      id: row.id,
      channel: row.channel,
      destination: { id: row.destinationId, name: row.destination },
      productType: row.productType,
      title: row.title,
      status: row.status,
      version: row.version,
      /** A new cost took it over a limit of its channel, and its prices are held back. */
      limitBreach: row.limitBreach,
      optionCounts: [row.options1, row.options2],
      ...figuresOf(prices.get(row.id)!, limits[row.channel]),
      /** Null for the website, and before it is published for the first time. */
      marketplace: row.marketplaceStatus && {
        status: row.marketplaceStatus,
        error: row.marketplaceError,
        itemId: row.externalItemId,
      },
      /** The prices that its marketplace doesn't have. Null unless it is live on one. */
      pushes: isOnMarketplace(row) ? (pushes.get(row.id) ?? { refused: 0, pending: 0 }) : null,
      actions: can(role, 'listings.edit') ? actionsOf(row) : [],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }
}

const pricedOf = (row: { netPriceUsd: string; overrideMyr: string | null }) => ({
  product: { netPriceUsd: money(row.netPriceUsd) },
  overrideMyr: row.overrideMyr === null ? null : money(row.overrideMyr),
});
