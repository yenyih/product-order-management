import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../src/db/prisma.service.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { createListing, createOrder, createProduct, createPurchase } from './helpers/factories.js';

let testApp: TestApp;
let db: PrismaService;

beforeAll(async () => {
  testApp = await startTestApp();
  db = testApp.db;
});

afterAll(async () => {
  await testApp?.close();
});

describe('unique rules', () => {
  it('stores an external order once per channel', async () => {
    const insert = (channel: string) => db.$executeRaw`
      INSERT INTO "Order" (channel, "externalOrderId", "grossMyr", "usdMyrRate", "orderedAt")
      VALUES (${channel}::"Channel", 'SAME', 17.28, 4, now())`;

    await insert('SHOPEE');
    await insert('LAZADA');
    await expect(insert('SHOPEE')).rejects.toThrow('"Order_channel_externalOrderId_key"');
  });

  it('creates each unit of an item once', async () => {
    const { item } = await createOrder(db, { quantity: 2 });

    await expect(
      db.$executeRaw`INSERT INTO "EsimUnit" ("orderItemId", "unitIndex") VALUES (${item.id}::uuid, 2)`,
    ).rejects.toThrow('"EsimUnit_orderItemId_unitIndex_key"');
  });

  describe('one live purchase per unit', () => {
    const insert = (unitId: string, attemptNo: number, status: string) => db.$executeRaw`
      INSERT INTO "EsimPurchase"
        ("unitId", "attemptNo", "idempotencyKey", "channelOrderNo", status, "costUsd")
      VALUES (${unitId}::uuid, ${attemptNo}, gen_random_uuid(), gen_random_uuid(),
        ${status}::"PurchaseStatus", 2.88)`;
    const newUnit = async () => (await createOrder(db)).units[0]!.id;

    it.each(['CREATED', 'SUBMITTED', 'SUCCEEDED'])('blocks another after %s', async (status) => {
      const unitId = await newUnit();
      await insert(unitId, 1, status);
      await expect(insert(unitId, 2, 'CREATED')).rejects.toThrow('"EsimPurchase_unitId_live_key"');
    });

    it.each(['FAILED', 'SURPLUS', 'CANCELLED'])('allows another after %s', async (status) => {
      const unitId = await newUnit();
      await insert(unitId, 1, status);
      await expect(insert(unitId, 2, 'CREATED')).resolves.toBe(1);
    });
  });

  it('allows a product in one active variation per channel', async () => {
    const { id: productId } = await createProduct(db);
    const { variations } = await createListing(db, { productIds: [productId] });
    const again = () => createListing(db, { productIds: [productId] });

    await createListing(db, { channel: 'LAZADA', productIds: [productId] });
    await expect(again()).rejects.toThrow();
    await expect(
      db.$executeRaw`
        INSERT INTO "ListingVariation"
          ("listingId", channel, "productId", "option1Id", "option2Id", sku)
        SELECT "listingId", channel, "productId", "option2Id", "option1Id", 'raw-insert'
        FROM "ListingVariation" WHERE id = ${variations[0]!.id}::uuid`,
    ).rejects.toThrow('"ListingVariation_channel_productId_active_key"');

    await db.listingVariation.update({ where: { id: variations[0]!.id }, data: { active: false } });
    await expect(again()).resolves.toBeDefined();
  });

  it('allows one active refund line per unit', async () => {
    const { id: orderId, channel, item, units } = await createOrder(db);
    const refund = await db.refund.create({ data: { orderId, channel, reason: 'test' } });
    const insert = (active: boolean) => db.$executeRaw`
      INSERT INTO "RefundLine" ("refundId", "orderItemId", "unitId", active, "creditStatus")
      VALUES (${refund.id}::uuid, ${item.id}::uuid, ${units[0]!.id}::uuid, ${active}, 'PENDING')`;

    await insert(false);
    await insert(true);
    await expect(insert(true)).rejects.toThrow('"RefundLine_unitId_active_key"');
  });
});

describe('a variation and its listing', () => {
  it('must be on the same channel', async () => {
    const { id, variations } = await createListing(db, { channel: 'SHOPEE' });
    const { id: otherProductId } = await createProduct(db);
    const { option1Id, option2Id } = variations[0]!;
    const constraint = '"ListingVariation_listingId_channel_fkey"';

    await expect(
      db.$executeRaw`UPDATE "ListingVariation" SET channel = 'LAZADA' WHERE "listingId" = ${id}::uuid`,
    ).rejects.toThrow(constraint);
    await expect(
      db.$executeRaw`
        INSERT INTO "ListingVariation"
          ("listingId", channel, "productId", "option1Id", "option2Id", sku)
        VALUES (${id}::uuid, 'LAZADA', ${otherProductId}::uuid, ${option2Id}::uuid,
          ${option1Id}::uuid, 'wrong-channel')`,
    ).rejects.toThrow(constraint);
  });
});

describe('checks', () => {
  it.each([
    ['Order', '"grossMyr" = -0.01', 'Order_grossMyr_check'],
    ['Order', '"usdMyrRate" = 0', 'Order_usdMyrRate_check'],
    ['OrderItem', '"unitPriceMyr" = -0.01', 'OrderItem_unitPriceMyr_check'],
    ['OrderItem', 'quantity = 0', 'OrderItem_quantity_check'],
    ['EsimUnit', '"unitIndex" = 0', 'EsimUnit_unitIndex_check'],
    ['EsimPurchase', '"costUsd" = -0.01', 'EsimPurchase_costUsd_check'],
    ['ListingOption', 'tier = 3', 'ListingOption_tier_check'],
    ['ProviderProduct', '"netPriceUsd" = -0.01', 'ProviderProduct_netPriceUsd_check'],
  ])('refuses %s with %s', async (table, change, constraint) => {
    await createListing(db);
    await createPurchase(db, (await createOrder(db)).units[0]!.id);

    await expect(db.$executeRawUnsafe(`UPDATE "${table}" SET ${change}`)).rejects.toThrow(
      `"${constraint}"`,
    );
  });

  it('keeps a recorded credit of 0 distinct from one not recorded', async () => {
    const { id: orderId, channel, item, units } = await createOrder(db, { quantity: 3 });
    const refund = await db.refund.create({ data: { orderId, channel, reason: 'test' } });
    const insert = (unit: number, status: string, credit: string | null) => db.$executeRaw`
      INSERT INTO "RefundLine"
        ("refundId", "orderItemId", "unitId", "creditStatus", "providerCreditUsd")
      VALUES (${refund.id}::uuid, ${item.id}::uuid, ${units[unit]!.id}::uuid,
        ${status}::"CreditStatus", ${credit}::numeric)`;

    await expect(insert(0, 'RECORDED', '0')).resolves.toBe(1);
    await expect(insert(1, 'PENDING', null)).resolves.toBe(1);
    await expect(insert(2, 'RECORDED', null)).rejects.toThrow('"RefundLine_creditStatus_check"');
    await expect(insert(2, 'PENDING', '0')).rejects.toThrow('"RefundLine_creditStatus_check"');
  });

  it('lets no money or rate column go below zero, except the ones that can be negative', async () => {
    const unchecked = await db.$queryRaw<{ name: string }[]>`
      SELECT c.table_name || '.' || c.column_name AS name
      FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.data_type = 'numeric' AND NOT EXISTS (
        SELECT 1 FROM pg_constraint k
        WHERE k.contype = 'c' AND k.conrelid = format('%I', c.table_name)::regclass
          AND pg_get_constraintdef(k.oid) ~ format('%I >=? ', c.column_name))
      ORDER BY 1`;
    expect(unchecked.map((row) => row.name)).toEqual([
      'OrderItemFinance.earnedMyr',
      'OrderItemFinance.profitMyr',
      'SettlementEntry.amountMyr',
    ]);
  });
});

describe('ids and defaults', () => {
  it('generates version 7 ids that sort by creation time', async () => {
    const before = Date.now();
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT uuid_v7() AS id, pg_sleep(0.002)::text FROM generate_series(1, 50)`;
    const after = Date.now();
    const ids = rows.map((row) => row.id);

    const variant1Version7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const id of ids) expect(id).toMatch(variant1Version7);
    expect(new Set(ids).size).toBe(50);
    expect([...ids].sort()).toEqual(ids);

    const createdAt = ids.map((id) => parseInt(id.replace('-', '').slice(0, 12), 16));
    // The container's clock can differ slightly from the test's.
    expect(createdAt[0]).toBeGreaterThan(before - 1000);
    expect(createdAt.at(-1)).toBeLessThan(after + 1000);
  });

  it('has database defaults for every id, createdAt and updatedAt', async () => {
    const columns = await db.$queryRaw<{ name: string; type: string; value: string | null }[]>`
      SELECT table_name || '.' || column_name AS name, column_name AS type, column_default AS value
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
        AND column_name IN ('id', 'createdAt', 'updatedAt')`;

    expect(columns.length).toBeGreaterThan(60);
    expect(
      columns.filter(({ type, value }) => value !== (type === 'id' ? 'uuid_v7()' : 'CURRENT_TIMESTAMP')),
    ).toEqual([]);
  });

  it('creates units in bulk without ids from the app', async () => {
    const { item } = await createOrder(db, { quantity: 1 });
    await db.orderItem.update({ where: { id: item.id }, data: { quantity: 50 } });

    const inserted = await db.$executeRaw`
      INSERT INTO "EsimUnit" ("orderItemId", "unitIndex")
      SELECT i.id, n FROM "OrderItem" i CROSS JOIN generate_series(1, i.quantity) n
      WHERE i.id = ${item.id}::uuid ON CONFLICT DO NOTHING`;
    expect(inserted).toBe(49);
  });
});

describe('optional and named values', () => {
  it('stores the seeded pricing default without a user', async () => {
    await expect(
      db.$executeRaw`INSERT INTO "PricingSetting" (markup, "usdMyrRate") VALUES (1.5, 4)`,
    ).resolves.toBe(1);
  });

  it('records how a unit was delivered, not where it was sold', async () => {
    const { units } = await createOrder(db);
    const insert = (medium: string) => db.$executeRaw`
      INSERT INTO "DeliveryAttempt" ("unitId", medium)
      VALUES (${units[0]!.id}::uuid, ${medium}::"DeliveryMedium")`;

    await expect(insert('EMAIL')).resolves.toBe(1);
    await expect(insert('STAFF_LINK')).resolves.toBe(1);
    await expect(insert('SHOPEE')).rejects.toThrow('invalid input value for enum');
  });

  it('applies a provider status only if it is newer', async () => {
    const { id } = await createPurchase(db, (await createOrder(db)).units[0]!.id);
    const apply = (status: string, at: string) => db.$executeRaw`
      UPDATE "EsimPurchase" SET "orderStatus" = ${status}, "orderStatusAt" = ${at}::timestamptz
      WHERE id = ${id}::uuid
        AND ("orderStatusAt" IS NULL OR "orderStatusAt" < ${at}::timestamptz)`;

    expect(await apply('INUSE', '2026-01-02T00:00:00Z')).toBe(1);
    expect(await apply('NOTACTIVE', '2026-01-01T00:00:00Z')).toBe(0);
    expect(await db.esimPurchase.findUniqueOrThrow({ where: { id } })).toMatchObject({
      orderStatus: 'INUSE',
      orderStatusAt: new Date('2026-01-02T00:00:00Z'),
      profileStateAt: null,
    });
  });
});

describe('deletes', () => {
  it('removes the options and variations of a listing that never sold', async () => {
    const { id } = await createListing(db);
    await db.listing.delete({ where: { id } });
    expect(await db.listingOption.count({ where: { listingId: id } })).toBe(0);
    expect(await db.listingVariation.count({ where: { listingId: id } })).toBe(0);
  });

  it('refuses to delete a listing that sold, an option in use, or an order', async () => {
    const { id, variations } = await createListing(db);
    const order = await createOrder(db);
    await db.orderItem.update({
      where: { id: order.item.id },
      data: { variationId: variations[0]!.id },
    });

    await expect(db.listing.delete({ where: { id } })).rejects.toThrow('OrderItem_variationId_fkey');
    await expect(
      db.listingOption.delete({ where: { id: variations[0]!.option1Id } }),
    ).rejects.toThrow('ListingVariation_option1Id_fkey');
    await expect(db.order.delete({ where: { id: order.id } })).rejects.toThrow(
      'OrderItem_orderId_fkey',
    );
  });
});

describe('indexes', () => {
  it('has every partial index', async () => {
    const rows = await db.$queryRaw<{ name: string; columns: string; condition: string }[]>`
      SELECT c.relname AS name, pg_get_expr(i.indpred, i.indrelid) AS condition,
        substring(pg_get_indexdef(i.indexrelid) FROM 'btree (\\(.*?\\)) WHERE') AS columns
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indpred IS NOT NULL AND c.relnamespace = 'public'::regnamespace
      ORDER BY 1`;
    expect(rows.map((row) => `${row.name} ${row.columns} ${row.condition}`)).toMatchInlineSnapshot(`
      [
        "EsimPurchase_status_submittedAt_open_idx (status, "submittedAt") (status = ANY (ARRAY['CREATED'::"PurchaseStatus", 'SUBMITTED'::"PurchaseStatus"]))",
        "EsimPurchase_unitId_live_key ("unitId") (status <> ALL (ARRAY['FAILED'::"PurchaseStatus", 'SURPLUS'::"PurchaseStatus", 'CANCELLED'::"PurchaseStatus"]))",
        "EsimUnit_status_updatedAt_open_idx (status, "updatedAt") (status = ANY (ARRAY['PENDING'::"UnitStatus", 'PURCHASING'::"UnitStatus", 'ISSUED'::"UnitStatus"]))",
        "InboundEvent_createdAt_unprocessed_idx ("createdAt") ("processedAt" IS NULL)",
        "ListingVariation_channel_productId_active_key (channel, "productId") active",
        "ListingVariation_listingId_unsynced_idx ("listingId") ("pushStatus" <> 'SYNCED'::"PushStatus")",
        "Order_id_needs_attention_idx (id) (status = 'NEEDS_ATTENTION'::"OrderStatus")",
        "OutboxEvent_createdAt_unpublished_idx ("createdAt") ("publishedAt" IS NULL)",
        "RefundLine_id_credit_pending_idx (id) ("creditStatus" = 'PENDING'::"CreditStatus")",
        "RefundLine_unitId_active_key ("unitId") active",
      ]
    `);
  });

  it('leads with every foreign key, except those never searched by', async () => {
    const rows = await db.$queryRaw<{ name: string }[]>`
      SELECT c.relname || '.' || a.attname AS name
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND NOT EXISTS (
        SELECT 1 FROM pg_index i WHERE i.indrelid = k.conrelid AND i.indkey[0] = k.conkey[1])
      ORDER BY 1`;
    // Reached from the child row only, so the parent's primary key serves the join.
    expect(rows.map((row) => row.name)).toEqual([
      'AuditLog.actorId',
      'ChannelPrice.productId',
      'ChannelPrice.setById',
      'Listing.destinationId',
      'OrderItemFinance.destinationId',
      'PricingSetting.createdById',
      'Refund.decidedById',
      'RefundLine.creditRecordedById',
      'SettlementEntry.orderItemId',
    ]);
  });

  it('has no index that another one already covers', async () => {
    const rows = await db.$queryRaw<{ name: string; covered_by: string }[]>`
      SELECT a.indexrelid::regclass::text AS name, b.indexrelid::regclass::text AS covered_by
      FROM pg_index a JOIN pg_index b ON a.indrelid = b.indrelid AND a.indexrelid <> b.indexrelid
      JOIN pg_class t ON t.oid = a.indrelid AND t.relnamespace = 'public'::regnamespace
      WHERE NOT a.indisunique AND a.indpred IS NULL AND b.indpred IS NULL
        AND (b.indkey::text || ' ') LIKE (a.indkey::text || ' %')`;
    expect(rows).toEqual([]);
  });
});

it('has migrations that match schema.prisma', async () => {
  // --exit-code makes any difference an error. Prisma ignores partial indexes and checks.
  const diff = promisify(execFile)(
    'node_modules/.bin/prisma',
    ['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'],
    { env: process.env },
  );
  await expect(diff).resolves.toMatchObject({
    stdout: expect.stringContaining('No difference detected'),
  });
});
