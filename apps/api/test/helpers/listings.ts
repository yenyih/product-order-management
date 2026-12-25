import type { PrismaService } from '../../src/db/prisma.service.js';
import type { Channel, ProductType } from '../../src/generated/prisma/client.js';
import { seedDatabase } from './seed.js';
import { catalogueJson } from './prices.js';
import type { Staff } from './staff.js';

export interface DraftBody {
  channel: Channel;
  destination: string;
  productType: ProductType;
  title: string;
  tier1Name: string;
  tier2Name: string;
  options1: string[];
  options2: string[];
  variations: { productId: string; option1: string; option2: string }[];
}

/** The seeded catalogue and settings, without any listings. */
export async function seedCatalogue(db: PrismaService) {
  await seedDatabase(catalogueJson);
  const products = await db.providerProduct.findMany({ include: { destination: true } });
  const setting = await db.pricingSetting.findFirstOrThrow();
  const labelOf = (dataGb: number | null) => (dataGb === null ? 'Unlimited' : `${dataGb}GB`);
  const dayOf = (days: number) => (days === 1 ? '1 Day' : `${days} Days`);
  /** By data and days, such as "1GB/4d". Day passes for China unless told otherwise. */
  const product = (name: string, destination = 'CN', type: ProductType = 'DAILY_PACK') => {
    const found = products.find(
      (each) =>
        each.destination.code === destination &&
        each.type === type &&
        `${labelOf(each.dataGb)}/${each.usageDays}d` === name,
    );
    if (!found) throw new Error(`No ${type} ${name} for ${destination}`);
    return found;
  };
  const destinationId = (code: string) =>
    products.find(({ destination }) => destination.code === code)!.destinationId;

  const reset = async () => {
    await db.$executeRaw`
      TRUNCATE "Listing", "ListingOption", "ListingVariation", "ChannelPrice", "OutboxEvent",
        "AuditLog", "Order" CASCADE`;
    await db.pricingSetting.deleteMany({ where: { id: { not: setting.id } } });
    await db.channelConfig.updateMany({ data: { maxVariations: null, maxPriceRatio: null } });
    await db.channelConfig.update({
      where: { channel: 'SHOPEE' },
      data: { maxVariations: 50, maxPriceRatio: '7' },
    });
    await db.channelConfig.update({ where: { channel: 'LAZADA' }, data: { maxVariations: 60 } });
    await db.$executeRaw`UPDATE "ProviderProduct" SET "onSale" = true,
      "netPriceUsd" = (raw->>'netPrice')::numeric`;
  };
  await reset();

  /** A draft with a full grid of these data sizes and days. */
  const body = (
    data: string[],
    days: number[],
    { destination = 'CN', ...rest }: Partial<DraftBody> = {},
  ): DraftBody => {
    const productType = rest.productType ?? 'DAILY_PACK';
    return {
      channel: 'SHOPEE',
      destination: destinationId(destination),
      productType,
      title: 'A listing',
      tier1Name: 'Data',
      tier2Name: 'Days',
      options1: data,
      options2: days.map(dayOf),
      variations: data.flatMap((option1) =>
        days.map((day) => ({
          productId: product(`${option1}/${day}d`, destination, productType).id,
          option1,
          option2: dayOf(day),
        })),
      ),
      ...rest,
    };
  };
  return { products, settingId: setting.id, product, destinationId, body, reset };
}

export type Catalogue = Awaited<ReturnType<typeof seedCatalogue>>;

/** Requests about listings by one member of staff. Those named after what they do expect success. */
export function lister(staff: Staff) {
  const create = async (draft: DraftBody): Promise<{ id: string; version: number }> => {
    const { status, body } = await staff.post('/admin/listings', draft);
    if (status !== 201) throw new Error(`${status} ${JSON.stringify(body)}`);
    return body;
  };
  const detail = async (id: string) => {
    const { status, body } = await staff.get(`/admin/listings/${id}`);
    if (status !== 200) throw new Error(`${status} ${JSON.stringify(body)}`);
    return body;
  };
  const put = (id: string, version: number, draft: DraftBody) =>
    staff.put(`/admin/listings/${id}`, { ...draft, channel: undefined, version });
  return { create, detail, put };
}
