import { money, toText } from '@esim/domain';
import type { PrismaService } from '../../src/db/prisma.service.js';
import type { Channel, Prisma } from '../../src/generated/prisma/client.js';

const UNIT_PRICE_MYR = '17.28';

let sequence = 0;
const next = () => ++sequence;

export async function createProduct(
  db: PrismaService,
  data: Partial<Prisma.ProviderProductUncheckedCreateInput> = {},
) {
  const { id: destinationId } = await db.destination.upsert({
    where: { code: 'CN' },
    create: { code: 'CN', name: 'China', countryCodes: ['CN'] },
    update: {},
  });
  return db.providerProduct.create({
    data: {
      productCode: `TEST-${next()}`,
      destinationId,
      type: 'DAILY_PACK',
      netPriceUsd: '2.88',
      usageDays: 4,
      validityDays: 60,
      dataGb: 1,
      isUnlimited: false,
      raw: {},
      ...data,
    },
  });
}

/** A listing with one active variation per product, or for one new product. */
export async function createListing(
  db: PrismaService,
  options: { channel?: Channel; productIds?: string[] } = {},
) {
  const { channel = 'SHOPEE', productIds = [(await createProduct(db)).id] } = options;
  const { destinationId } = await db.providerProduct.findFirstOrThrow({
    where: { id: { in: productIds } },
  });
  const listing = await db.listing.create({
    data: {
      channel,
      destinationId,
      productType: 'DAILY_PACK',
      title: `Listing ${next()}`,
      tier1Name: 'Data',
      tier2Name: 'Days',
    },
  });
  const created = await db.listingOption.createManyAndReturn({
    data: [
      { listingId: listing.id, tier: 1, label: '1GB', position: 0 },
      ...productIds.map((_, position) => ({
        listingId: listing.id,
        tier: 2,
        label: `${position + 1} Days`,
        position,
      })),
    ],
  });
  const optionId = (tier: number, position: number) =>
    created.find((option) => option.tier === tier && option.position === position)!.id;
  const variations = await db.listingVariation.createManyAndReturn({
    data: productIds.map((productId, position) => ({
      listingId: listing.id,
      channel,
      productId,
      option1Id: optionId(1, 0),
      option2Id: optionId(2, position),
      sku: `SKU-${next()}`,
    })),
  });
  return { ...listing, variations };
}

/** An order with one line of `quantity` units at MYR 17.28 each. */
export async function createOrder(
  db: PrismaService,
  options: { quantity?: number; productId?: string } & Partial<Prisma.OrderUncheckedCreateInput> = {},
) {
  const { quantity = 1, productId = (await createProduct(db)).id, ...data } = options;
  const order = await db.order.create({
    data: {
      channel: 'SHOPEE',
      externalOrderId: `ORDER-${next()}`,
      status: 'PROCESSING',
      grossMyr: toText(money(UNIT_PRICE_MYR).times(quantity)),
      usdMyrRate: '4',
      orderedAt: new Date(),
      ...data,
    },
  });
  const item = await db.orderItem.create({
    data: {
      orderId: order.id,
      externalLineId: '1',
      sku: 'TEST-SKU',
      productId,
      titleSnapshot: 'China 1GB/day, 4 days',
      unitPriceMyr: UNIT_PRICE_MYR,
      quantity,
    },
  });
  const units = await db.esimUnit.createManyAndReturn({
    data: Array.from({ length: quantity }, (_, index) => ({
      orderItemId: item.id,
      unitIndex: index + 1,
    })),
  });
  return { ...order, item, units };
}

export function createPurchase(
  db: PrismaService,
  unitId: string,
  data: Partial<Prisma.EsimPurchaseUncheckedCreateInput> = {},
) {
  const number = next();
  return db.esimPurchase.create({
    data: {
      unitId,
      attemptNo: 1,
      idempotencyKey: `KEY-${number}`,
      channelOrderNo: `SHP-${number}`,
      costUsd: '2.88',
      ...data,
    },
  });
}
