import { money, type ProductType, toText } from '@esim/domain';
import { Controller, Get, Module, UseGuards } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import { WebsiteKeyGuard } from '../orders/website-orders.controller.js';
import { priceOf, readSetting } from '../pricing/price-book.js';
import { type DescribedProduct, describeListing } from './listing-description.js';

interface ShopRow extends DescribedProduct {
  id: string;
  title: string;
  destinationCode: string;
  destination: string;
  countryCodes: string[];
  productType: ProductType;
  tier1Name: string;
  tier2Name: string;
  sku: string;
  option1: string;
  option2: string;
  position2: number;
  netPriceUsd: string;
  overrideMyr: string | null;
}

/** What our own website sells. */
@Controller('v1/listings')
@UseGuards(WebsiteKeyGuard)
export class ShopListingsController {
  constructor(private readonly db: PrismaService) {}

  /** Without products that the provider has taken off sale, and listings with nothing else. */
  @Get()
  async list() {
    const setting = await readSetting(this.db);
    const rows = await this.db.$queryRaw<ShopRow[]>`
      SELECT l.id, l.title, d.code AS "destinationCode", d.name AS destination, d."countryCodes",
        l."productType"::text AS "productType", l."tier1Name", l."tier2Name", v.sku,
        o1.label AS option1, o2.label AS option2, o2.position AS position2,
        p."netPriceUsd"::text, cp."overrideMyr"::text, p."usageDays", p."validityDays",
        p."dataGb", p.raw->>'activeType' AS activation
      FROM "Listing" l
      JOIN "Destination" d ON d.id = l."destinationId"
      JOIN "ListingVariation" v ON v."listingId" = l.id AND v.active
      JOIN "ListingOption" o1 ON o1.id = v."option1Id"
      JOIN "ListingOption" o2 ON o2.id = v."option2Id"
      JOIN "ProviderProduct" p ON p.id = v."productId" AND p."onSale"
      LEFT JOIN "ChannelPrice" cp ON cp.channel = v.channel AND cp."productId" = v."productId"
      WHERE l.channel = 'WEBSITE' AND l.status = 'LIVE'
      ORDER BY d.name, l."productType", l.id, o1.position, o2.position`;
    const listings = new Map<string, ShopRow[]>();
    for (const row of rows) {
      const variations = listings.get(row.id);
      if (variations) variations.push(row);
      else listings.set(row.id, [row]);
    }
    return {
      items: [...listings.values()].map((variations) => {
        const [first] = variations as [ShopRow];
        return {
          id: first.id,
          title: first.title,
          description: describeListing(first, variations),
          destination: {
            code: first.destinationCode,
            name: first.destination,
            countryCodes: first.countryCodes,
          },
          productType: first.productType,
          tier1Name: first.tier1Name,
          tier2Name: first.tier2Name,
          options1: [...new Set(variations.map(({ option1 }) => option1))],
          options2: [
            ...new Set(
              [...variations]
                .sort((a, b) => a.position2 - b.position2)
                .map(({ option2 }) => option2),
            ),
          ],
          variations: variations.map(({ sku, option1, option2, netPriceUsd, overrideMyr }) => ({
            sku,
            option1,
            option2,
            priceMyr: toText(
              priceOf(setting, {
                product: { netPriceUsd: money(netPriceUsd) },
                overrideMyr: overrideMyr === null ? null : money(overrideMyr),
              }),
            ),
          })),
        };
      }),
    };
  }
}

/** For the API only: it needs the website's API key. */
@Module({ controllers: [ShopListingsController] })
export class ShopListingsModule {}
