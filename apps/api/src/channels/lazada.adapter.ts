import { type Decimal, money, toText } from '@esim/domain';
import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { isLikelyTime } from '../clock.js';
import { lazadaConfig, marketplaceConfig } from '../config.js';
import type { NormalisedOrder } from '../orders/order-intake.service.js';
import type { PaymentState } from '../orders/order-status.js';
import { digestOf } from '../webhooks/digest.js';
import {
  type BetweenPages,
  type BuyerMessage,
  byCompleteness,
  type ChannelAdapter,
  firstOf,
  ItemExistsError,
  ListingRefusedError,
  type ListingRef,
  MalformedPushError,
  MarketplaceError,
  type MarketplaceItem,
  MessageRefusedError,
  NotFoundError,
  type NormalisedRefund,
  type PriceResult,
  type PriceUpdate,
  type PublishedItem,
  type PublishInput,
  requireSkus,
  type SettlementInput,
  WrongCurrencyError,
} from './channel-adapter.js';
import { type MarketplaceReply, plainCode, plainText, sendToMarketplace } from './marketplace-http.js';
import {
  MarketplaceTokens,
  type NewTokens,
  RefreshTokenRefusedError,
  type TokenSource,
} from './marketplace-tokens.js';
import { isLazadaPush, signLazada } from './signing.js';
import {
  amount,
  chunksOf,
  idNumber,
  idText,
  inOrder,
  plainId,
  read,
  realEmail,
  shownName,
} from './wire.js';

// Facts below come from Lazada's own documentation, read in December 2026:
// - guides: https://open.lazada.com/apps/doc/doc?docId=<id>
// - calls: https://open.lazada.com/apps/doc/api?path=<path>
// UNCONFIRMED marks what it leaves open.

const CANCELLED = 'canceled';
const UNPAID = 'unpaid';
/**
 * The other statuses that the error list of /orders/get names, with `shipping` from its `status`
 * parameter. All come after the payment. These are still to be sent.
 */
const TO_SEND = new Set(['pending', 'topack', 'packed', 'repacked', 'ready_to_ship', 'toship']);
/**
 * These are past the point where we would buy for them. By then someone may have served the buyer
 * another way, or the money is on its way back.
 */
const LATE = new Set([
  'shipping',
  'shipped',
  'delivered',
  'failed',
  'failed_delivery',
  'lost',
  'lost_by_3pl',
  'damaged_by_3pl',
  'returned',
  'shipped_back',
  'shipped_back_success',
  'shipped_back_failed',
  'package_scrapped',
]);

/** The flow chart of docId=121371, and CANCEL_SUCCESS from /order/reverse/return/detail/list. */
const REFUND_STATES: Record<string, NormalisedRefund['status']> = {
  REQUEST_INITIATE: 'REQUESTED',
  SELLER_AGREE_RETURN: 'REQUESTED',
  SELLER_REJECT_RETURN: 'REQUESTED',
  BUYER_RETURN_ITEM: 'REQUESTED',
  SELLER_AGREE_REFUND: 'REQUESTED',
  SELLER_REJECT_REFUND: 'REQUESTED',
  REFUND_PENDING: 'REQUESTED',
  REFUND_SUCCESS: 'REFUNDED',
  CANCEL_SUCCESS: 'REFUNDED',
  REFUND_REJECT: 'REJECTED',
  RETURN_REJECT: 'REJECTED',
  REQUEST_REJECT: 'REJECTED',
  REQUEST_CANCEL: 'WITHDRAWN',
};
/** Lines can differ. The first of these that any line has counts for the whole. */
const REFUND_ORDER = ['REQUESTED', 'REFUNDED', 'REJECTED', 'WITHDRAWN'] as const;

/** docId=120196 and docId=120232. */
const ORDER_PUSH = 0;
const REVERSE_PUSH = 10;

/** The most of /orders/get. */
const ORDER_PAGE = 100;
/** The default of /reverse/getreverseordersforseller, which names no maximum. */
const REVERSE_PAGE = 10;
/** The most of /finance/transaction/details/get. */
const FINANCE_PAGE = 500;
/** It allows less than 180 days at once. */
const FINANCE_DAYS = 179;
/** /product/price_quantity/update: "maximum ... 50, but 20 is recommended". */
const PRICE_BATCH = 20;
/** /products/get: "A maximum of 100 SKUs can be returned". */
const MAX_LOOKUP = 100;
const DAY_MS = 24 * 60 * 60_000;
const MALAYSIA_MS = 8 * 60 * 60_000;

/**
 * UNCONFIRMED: Lazada requires these of every product (docId=120949), and the values depend on the
 * seller: the category for eSIMs, with its own attributes, and a brand. Replace them before the
 * first real listing.
 */
const PRODUCT_DETAILS = { category: '0', brandId: '0' };
const PARCEL = {
  package_height: '1',
  package_length: '1',
  package_width: '1',
  package_weight: '0.01',
};
/** eSIMs don't run out. */
const STOCK = '9999';

const toMalaysianTime = (date: Date) =>
  `${new Date(date.getTime() + MALAYSIA_MS).toISOString().slice(0, 19)}+08:00`;
const toMalaysianDay = (date: Date) => toMalaysianTime(date).slice(0, 10);

/** Both "2018-02-09T22:44:30+08:00" and "2014-10-15 18:36:05 +0800" occur. */
const lazadaTime = z
  .string()
  .regex(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d ?[+-]\d\d:?\d\d$/)
  .transform((text) => new Date(text.replace(/^(\S{10})[T ](\S{8}) ?(...):?(..)$/, '$1T$2$3:$4')))
  .refine(isLikelyTime);
/** "17 May 2016". The day is Malaysia's. */
const lazadaDay = z
  .string()
  .transform((text) => new Date(`${text} 00:00:00 GMT+0800`))
  .refine(isLikelyTime);
/** Milliseconds. UNCONFIRMED: "local time", which is taken to mean only how it is shown. */
const paymentTime = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((value) => {
    const time = new Date(Number(value || NaN));
    return isLikelyTime(time) ? time : null;
  });
/** Sent as 1, "1", true or "true". */
const flag = z
  .union([z.string(), z.number(), z.boolean()])
  .nullish()
  .transform((value) => ['1', 'true'].includes(String(value).toLowerCase()));

const pushSchema = z.object({
  message_type: z.int(),
  seller_id: idText.optional(),
  data: z.unknown(),
  timestamp: z.unknown().optional(),
});
const changeTime = { status_update_time: z.unknown().optional() };
const orderPushSchema = z.object({ trade_order_id: plainId, ...changeTime });
const reversePushSchema = z.object({ reverse_order_id: plainId, ...changeTime });

const orderSchema = z.object({
  data: z.object({
    created_at: lazadaTime,
    customer_first_name: z.string().nullish(),
    customer_last_name: z.string().nullish(),
    payment_method: z.string().nullish(),
  }),
});
const itemSchema = z.object({
  order_item_id: plainId,
  buyer_id: idText.nullish(),
  sku: z.string(),
  name: z.string(),
  variation: z.string().nullish(),
  status: z.string(),
  currency: z.string(),
  item_price: amount,
  voucher_seller: amount.nullish(),
  voucher_seller_lpi: amount.nullish(),
  stage_pay_status: z.string().nullish(),
  need_cancel_confirm: flag,
  is_cancel_pending: flag,
  is_digital: flag,
  digital_delivery_info: z.string().nullish(),
  payment_time: paymentTime,
});
type Item = z.infer<typeof itemSchema>;
const itemsSchema = z.object({ data: z.array(itemSchema).min(1) });
const orderPageSchema = z.object({
  data: z.object({ orders: z.array(z.object({ order_id: plainId, updated_at: lazadaTime })) }),
});
const reversePageSchema = z.object({
  result: z.object({
    total: z.coerce.number().int().nonnegative(),
    items: z.array(z.object({ reverse_order_id: plainId })).nullish(),
  }),
});
const reverseSchema = z.object({
  data: z.object({
    trade_order_id: plainId,
    reverseOrderLineDTOList: z
      .array(
        z.object({
          trade_order_line_id: plainId,
          reverse_status: z.string(),
          /** "currency in cent". */
          refund_amount: amount,
        }),
      )
      .min(1),
  }),
});
const tokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.coerce.number().int().positive(),
});
const productSchema = z.object({
  data: z.object({
    item_id: idText,
    sku_list: z.array(z.object({ seller_sku: z.string(), sku_id: idText })),
  }),
});
const listedSchema = z.object({
  item_id: idText,
  status: z.string().nullish(),
  skus: z.array(z.object({ SellerSku: z.string(), SkuId: idText })),
});
type Product = z.infer<typeof listedSchema>;
const productsSchema = z.object({
  data: z.object({ products: z.array(listedSchema).nullish() }).nullish(),
});
const deliveredSchema = z.object({
  result: z.object({
    success: flag,
    errorCode: z.string().nullish(),
    data: z
      .object({
        orders: z.array(
          z.object({
            order_item_list: z.array(z.object({ order_item_id: plainId, item_err_code: idText })),
          }),
        ),
      })
      .nullish(),
  }),
});
const transactionsSchema = z.object({
  data: z.array(
    z.object({
      transaction_number: idText,
      orderItem_no: z.union([z.literal(''), plainId]).nullish(),
      fee_name: z.string(),
      amount,
      transaction_date: lazadaDay,
      paid_status: z.string().nullish(),
    }),
  ),
});
type Transaction = z.infer<typeof transactionsSchema>['data'][number];

type Params = Record<string, string>;

@Injectable()
export class LazadaAdapter implements ChannelAdapter {
  private readonly logger = new Logger(LazadaAdapter.name);
  private readonly config = lazadaConfig();
  private readonly timeoutMs = marketplaceConfig().timeoutMs;
  private readonly tokenSource: TokenSource = {
    marketplace: 'LAZADA',
    firstRefreshToken: this.config.refreshToken,
    renew: (refreshToken) => this.renewTokens(refreshToken),
  };

  constructor(private readonly tokens: MarketplaceTokens) {}

  verifyPush(rawBody: Buffer, headers: Record<string, string>): boolean {
    const { appKey, appSecret } = this.config;
    return isLazadaPush(appKey, appSecret, rawBody, headers.authorization);
  }

  parsePush(body: unknown): ReturnType<ChannelAdapter['parsePush']> {
    const push = pushSchema.safeParse(body).data;
    if (!push) throw new MalformedPushError();
    // Repeats differ in their timestamp, which is therefore left out. But a push that doesn't say
    // when the status changed could be a new one: taken for a repeat, it would be lost.
    const keyOf = (change?: unknown) =>
      digestOf([
        push.message_type,
        push.seller_id,
        push.data,
        ...(change === undefined ? [push.timestamp] : []),
      ]);
    if (push.message_type === ORDER_PUSH) {
      const order = orderPushSchema.safeParse(push.data).data;
      if (!order) throw new MalformedPushError();
      const dedupeKey = keyOf(order.status_update_time);
      return { dedupeKey, kind: 'ORDER', externalId: order.trade_order_id };
    }
    if (push.message_type === REVERSE_PUSH) {
      const reverse = reversePushSchema.safeParse(push.data).data;
      if (!reverse) throw new MalformedPushError();
      const dedupeKey = keyOf(reverse.status_update_time);
      return { dedupeKey, kind: 'REFUND', externalId: reverse.reverse_order_id };
    }
    return { dedupeKey: keyOf(true), kind: 'IGNORED', externalId: '' };
  }

  async fetchOrder(externalOrderId: string): Promise<NormalisedOrder> {
    const [{ data: order }, items] = await Promise.all([
      this.order(externalOrderId),
      this.items(externalOrderId),
    ]);
    const open = items.filter(({ status }) => status !== CANCELLED);
    const paymentState = paymentStateOf(open, order.payment_method === 'COD');
    const paidTimes = open.flatMap(({ payment_time }) => payment_time?.getTime() ?? []);
    const name = [order.customer_first_name, order.customer_last_name].filter(Boolean).join(' ');
    return {
      channel: 'LAZADA',
      externalOrderId,
      paymentState,
      buyerName: shownName(name),
      // UNCONFIRMED: described only as "Digital delivery information". No other field has an address.
      buyerEmail: items.map((item) => realEmail(item.digital_delivery_info)).find(Boolean) ?? null,
      buyerExternalId: items.map((item) => item.buyer_id).find(Boolean) ?? null,
      orderedAt: order.created_at,
      paidAt:
        paymentState === 'PAID' && paidTimes.length > 0 ? new Date(Math.max(...paidTimes)) : null,
      isLate: paymentState === 'PAID' && open.some(({ status }) => LATE.has(status)),
      // A cancelled order keeps its items, so that staff see what it was.
      items: (open.length > 0 ? open : items).map((item) => ({
        externalLineId: item.order_item_id,
        sku: item.sku,
        title: [item.name, item.variation].filter(Boolean).join(', '),
        unitPriceMyr: unitPriceOf(item),
        // Every unit is an item of its own (docId=121327).
        quantity: 1,
      })),
      cancelledLineIds:
        open.length > 0
          ? items.filter((item) => !open.includes(item)).map((item) => item.order_item_id)
          : [],
    };
  }

  /**
   * Goes on from the last order's time instead of by offset: an order that changes meanwhile leaves
   * its place, and the ones behind it would move up and be missed. Only within one second does it
   * count on.
   */
  async listOrdersSince(
    from: Date,
    to: Date,
    betweenPages: BetweenPages = async () => {},
  ): Promise<string[]> {
    const name = '/orders/get';
    const ids = new Set<string>();
    const next = async (after: Date, offset: number): Promise<void> => {
      const reply = await this.get(name, {
        update_after: toMalaysianTime(after),
        update_before: toMalaysianTime(new Date(Math.ceil(to.getTime() / 1000) * 1000)),
        sort_by: 'updated_at',
        sort_direction: 'ASC',
        limit: String(ORDER_PAGE),
        offset: String(offset),
      });
      const { orders } = read(name, orderPageSchema, reply).data;
      orders.forEach((order) => ids.add(order.order_id));
      if (orders.length < ORDER_PAGE) return;
      const last = orders.at(-1)!.updated_at;
      if (last < after) throw new MarketplaceError(name, 'the orders are not sorted');
      await betweenPages();
      await next(last, last.getTime() === after.getTime() ? offset + ORDER_PAGE : 0);
    };
    await next(new Date(Math.floor(from.getTime() / 1000) * 1000), 0);
    return [...ids];
  }

  async fetchRefund(externalRefundId: string): Promise<NormalisedRefund> {
    const name = '/order/reverse/return/detail/list';
    const reply = await this.get(name, { reverse_order_id: externalRefundId });
    const { trade_order_id, reverseOrderLineDTOList } = read(name, reverseSchema, reply).data;
    const lines = reverseOrderLineDTOList.map((line) => {
      const status = REFUND_STATES[line.reverse_status];
      if (!status) {
        throw new MarketplaceError(name, `unknown status ${plainCode(line.reverse_status)}`);
      }
      return { ...line, status };
    });
    const status = REFUND_ORDER.find((each) => lines.some((line) => line.status === each))!;
    return {
      externalRefundId,
      externalOrderId: trade_order_id,
      status,
      lines: lines
        .filter((line) => line.status === status)
        .map((line) => ({
          externalLineId: line.trade_order_line_id,
          quantity: 1,
          amountMyr: money(toText(line.refund_amount.dividedBy(100))),
        })),
    };
  }

  async listRefundsSince(
    from: Date,
    to: Date,
    betweenPages: BetweenPages = async () => {},
  ): Promise<string[]> {
    const name = '/reverse/getreverseordersforseller';
    const ids = new Set<string>();
    const next = async (page: number, seen: number, expected?: number): Promise<void> => {
      const reply = await this.get(name, {
        ReverseOrderLineModifiedTimeRangeStart: String(from.getTime()),
        ReverseOrderLineModifiedTimeRangeEnd: String(to.getTime()),
        page_no: String(page),
        page_size: String(REVERSE_PAGE),
      });
      const { total, items } = read(name, reversePageSchema, reply).result;
      // Something may have moved to a page that was read already. The next poll starts again.
      if (expected !== undefined && total !== expected) {
        throw new MarketplaceError(name, 'the list changed between pages');
      }
      items?.forEach((item) => ids.add(item.reverse_order_id));
      const count = seen + (items?.length ?? 0);
      if (count >= total) return;
      if (!items?.length) throw new MarketplaceError(name, `got ${count} of ${total} refunds`);
      await betweenPages();
      await next(page + 1, count, total);
    };
    await next(1, 0);
    return [...ids];
  }

  /** One call makes the whole product, so one that is there is complete. */
  async publishListing(
    listing: PublishInput,
    found: MarketplaceItem | null = null,
  ): Promise<PublishedItem> {
    if (found) {
      const { externalItemId, skus, state } = found;
      requireSkus('/products/get', listing, skus);
      if (state !== 'ON_SALE') throw new MarketplaceError('/products/get', 'the product is not on sale');
      return { externalItemId, skus, hasSentPrices: false };
    }
    const { title, description, tier1Name, tier2Name, variations } = listing;
    const name = '/product/create';
    const payload = {
      Request: {
        Product: {
          PrimaryCategory: PRODUCT_DETAILS.category,
          Attributes: { name: title, description, brand_id: PRODUCT_DETAILS.brandId },
          Skus: {
            Sku: variations.map(({ sku, option1, option2, priceMyr }) => ({
              SellerSku: sku,
              saleProp: { [tier1Name]: option1, [tier2Name]: option2 },
              quantity: STOCK,
              price: toText(money(priceMyr)),
              ...PARCEL,
            })),
          },
        },
      },
    };
    const reply = await this.post(name, { payload: JSON.stringify(payload) }).catch(
      (error: unknown) => {
        if (error instanceof MarketplaceError && error.code === SKU_EXISTS) {
          throw new ItemExistsError(error.call, error.reason, error.code, error.detail);
        }
        return refuseListing(error);
      },
    );
    const { item_id, sku_list } = read(name, productSchema, reply).data;
    const skus = Object.fromEntries(sku_list.map(({ seller_sku, sku_id }) => [seller_sku, sku_id]));
    requireSkus(name, listing, skus);
    return { externalItemId: item_id, skus, hasSentPrices: true };
  }

  /**
   * /products/get with `sku_seller_list`, and /product/item/get for a known id that this doesn't
   * show; by its description, the latter no longer takes a seller SKU. UNCONFIRMED: how soon a new
   * product is found, and whether the latter gives a SkuId for each SKU. The description of the
   * calls for products was read in a public SDK (github.com/xKeNcHii/lazada-sdk,
   * docs/api/product-api.md), as Lazada's own pages need a browser.
   */
  async findListing({ skus, externalItemId }: ListingRef): Promise<MarketplaceItem | null> {
    const products = await this.productsWith(skus);
    const isMissing = !products.some(({ item_id }) => item_id === externalItemId);
    const known = externalItemId && isMissing ? await this.productById(externalItemId) : null;
    const items = [...products, ...(known ? [known] : [])]
      .filter(({ status }) => !isDeleted(status))
      .map(({ item_id, status, skus: all }) => ({
        externalItemId: item_id,
        skus: Object.fromEntries(all.map(({ SellerSku, SkuId }) => [SellerSku, SkuId])),
        state: ITEM_STATES[status?.toLowerCase() ?? ''] ?? ('BLOCKED' as const),
      }));
    return firstOf(items.sort(byCompleteness(skus, externalItemId)));
  }

  private async productsWith(skus: string[]): Promise<Product[]> {
    // Without any, Lazada would answer with everything it has.
    if (skus.length === 0) return [];
    const name = '/products/get';
    const reply = await this.get(name, {
      filter: 'all',
      sku_seller_list: JSON.stringify(skus.slice(0, MAX_LOOKUP)),
      limit: '50',
    });
    const products = read(name, productsSchema, reply).data?.products ?? [];
    return products.filter((product) =>
      product.skus.some(({ SellerSku }) => skus.includes(SellerSku)),
    );
  }

  /** Null if Lazada doesn't know it. */
  private async productById(itemId: string): Promise<Product | null> {
    const name = '/product/item/get';
    try {
      const reply = await this.get(name, { item_id: itemId });
      return read(name, z.object({ data: listedSchema }), reply).data;
    } catch (error) {
      if (error instanceof MarketplaceError && ITEM_UNKNOWN.has(error.code ?? '')) return null;
      throw error;
    }
  }

  /**
   * /product/update. UNCONFIRMED: whether a product may be sent with nothing but its id and the new
   * name, or whether Lazada also wants its category and SKUs.
   */
  async changeTitle(externalItemId: string, title: string): Promise<void> {
    const Product = { ItemId: externalItemId, Attributes: { name: title } };
    const payload = JSON.stringify({ Request: { Product } });
    await this.post('/product/update', { payload }).catch(refuseListing);
  }

  /** /product/deactivate, which takes the whole product if no SKUs are named. */
  async takeOffSale(externalItemId: string): Promise<void> {
    const item = `<ItemId>${xmlText(externalItemId)}</ItemId>`;
    const apiRequestBody = `<Request><Product>${item}</Product></Request>`;
    await this.post('/product/deactivate', { apiRequestBody }).catch(async (error: unknown) => {
      if (!(error instanceof MarketplaceError)) throw error;
      if (error.code === ALREADY_INACTIVE) return;
      if (error.code !== DEACTIVATE_UNKNOWN) throw error;
      const product = await this.productById(externalItemId);
      if (product && !isDeleted(product.status)) throw error;
    });
  }

  /**
   * UNCONFIRMED: the documented reply names no SKUs. So a batch is taken or refused as a whole, and
   * the SKUs of a refused one are sent one by one to find the bad ones.
   */
  async updatePrices(
    externalItemId: string,
    prices: PriceUpdate[],
    betweenCalls: BetweenPages = async () => {},
  ): Promise<PriceResult[]> {
    let isFirst = true;
    const send = async (batch: PriceUpdate[]): Promise<PriceResult[]> => {
      if (!isFirst) await betweenCalls();
      isFirst = false;
      return this.sendPrices(externalItemId, batch);
    };
    const results = await inOrder(chunksOf(prices, PRICE_BATCH), async (batch) => {
      const together = await send(batch);
      if (batch.length === 1 || together[0]!.outcome !== 'REFUSED') return together;
      let unanswered: PriceResult | undefined;
      const alone = await inOrder(batch, async (price): Promise<PriceResult> => {
        // The others would hardly get an answer either.
        if (unanswered) return { ...unanswered, externalSkuId: price.externalSkuId };
        const [result] = await send([price]);
        if (result!.outcome === 'NO_ANSWER') unanswered = result;
        return result!;
      });
      return alone;
    });
    return results.flat();
  }

  /** One call, which has the same result for all. */
  private async sendPrices(externalItemId: string, batch: PriceUpdate[]): Promise<PriceResult[]> {
    const skus = batch.map(
      ({ externalSkuId, priceMyr }) =>
        `<Sku><ItemId>${xmlText(externalItemId)}</ItemId><SkuId>${xmlText(externalSkuId)}</SkuId>` +
        `<Price>${toText(money(priceMyr))}</Price></Sku>`,
    );
    const payload = `<Request><Product><Skus>${skus.join('')}</Skus></Product></Request>`;
    const result = await this.post('/product/price_quantity/update', { payload }).then(
      () => ({ outcome: 'TAKEN', error: null }) as const,
      (failure: unknown) => {
        if (!(failure instanceof MarketplaceError)) throw failure;
        const outcome = isRefusal(failure.code) ? 'REFUSED' : 'NO_ANSWER';
        return { outcome, error: failure.message } as const;
      },
    );
    return batch.map(({ externalSkuId }) => ({ externalSkuId, ...result }));
  }

  /**
   * /order/digital/delivered, "to mark a digital order item as being delivered". UNCONFIRMED: from
   * which statuses it works, and what it answers for an item that is delivered already. Those are
   * left out here.
   */
  async confirmFulfilment(externalOrderId: string): Promise<void> {
    const items = await this.items(externalOrderId);
    const digital = items.filter(({ status, is_digital }) => is_digital && status !== CANCELLED);
    if (digital.length === 0) {
      this.logger.warn(
        `Lazada order ${externalOrderId} has no digital item, so it can't be confirmed: staff do it`,
      );
      return;
    }
    const open = digital.filter(({ status }) => status !== 'delivered');
    if (open.length === 0) return;
    const name = '/order/digital/delivered';
    const request = {
      orders: [
        {
          order_id: idNumber(externalOrderId),
          order_item_list: open.map((item) => idNumber(item.order_item_id)),
        },
      ],
    };
    const reply = await this.post(name, { digitalDeliveryReq: JSON.stringify(request) });
    const { success, errorCode, data } = read(name, deliveredSchema, reply).result;
    // Success means only that the request was read. Each item has a code of its own.
    if (!success || !data) throw new MarketplaceError(name, plainCode(errorCode));
    const results = data.orders.flatMap(({ order_item_list }) => order_item_list);
    const refused = results.find(({ item_err_code }) => item_err_code !== '0');
    if (refused) throw new MarketplaceError(name, `item error ${plainCode(refused.item_err_code)}`);
    const answered = new Set(results.map(({ order_item_id }) => order_item_id));
    if (!open.every((item) => answered.has(item.order_item_id))) {
      throw new MarketplaceError(name, 'no result for an item');
    }
  }

  /**
   * /im/session/open and /im/message/send, a text message being template 1. A conversation belongs to
   * an order, so the buyer's id isn't needed. UNCONFIRMED: whether links to other sites are let
   * through, and which values of `err_code` there are besides 0 for success.
   */
  async messageBuyer({ externalOrderId, text }: BuyerMessage): Promise<void> {
    const open = '/im/session/open';
    const session = await this.get(open, { order_id: externalOrderId }).catch((error: unknown) => {
      if (error instanceof MarketplaceError && error.code === ORDER_TOO_OLD_TO_CHAT) {
        throw new MessageRefusedError(error.call, error.reason, error.code);
      }
      throw error;
    });
    const { session_id } = read(open, z.object({ session_id: idText }), session);
    const send = '/im/message/send';
    const reply = await this.post(send, { session_id, template_id: '1', txt: text });
    const { err_code } = read(send, z.object({ err_code: idText }), reply);
    if (err_code !== '0') throw new MessageRefusedError(send, plainCode(err_code));
  }

  async fetchSettlement(externalOrderId: string): ReturnType<ChannelAdapter['fetchSettlement']> {
    const { created_at } = (await this.order(externalOrderId)).data;
    const transactions = await this.transactions(externalOrderId, created_at, new Date());
    return {
      // UNCONFIRMED: described as "Yes / No", and "Not paid" in the example.
      final:
        transactions.length > 0 &&
        transactions.every(({ paid_status }) => /^(yes|paid)$/i.test(paid_status ?? '')),
      entries: transactions.map(
        (transaction): SettlementInput => ({
          externalId: transaction.transaction_number,
          externalLineId: transaction.orderItem_no || null,
          type: transaction.fee_name,
          amountMyr: money(toText(transaction.amount)),
          occurredAt: transaction.transaction_date,
        }),
      ),
    };
  }

  /** All of them, or an error. A refund may be posted long after the order. */
  private async transactions(orderId: string, since: Date, until: Date): Promise<Transaction[]> {
    const end = new Date(Math.min(since.getTime() + FINANCE_DAYS * DAY_MS, until.getTime()));
    const found = await this.transactionPages(orderId, since, end, 0);
    if (end >= until) return found;
    // UNCONFIRMED: whether the last day is included. So the next range starts with it, and may bring
    // some a second time.
    return [...found, ...(await this.transactions(orderId, end, until))];
  }

  private async transactionPages(
    orderId: string,
    since: Date,
    until: Date,
    offset: number,
  ): Promise<Transaction[]> {
    const name = '/finance/transaction/details/get';
    const reply = await this.get(name, {
      trade_order_id: orderId,
      start_time: toMalaysianDay(since),
      end_time: toMalaysianDay(until),
      limit: String(FINANCE_PAGE),
      offset: String(offset),
    });
    const { data } = read(name, transactionsSchema, reply);
    if (data.length < FINANCE_PAGE) return data;
    const rest = await this.transactionPages(orderId, since, until, offset + FINANCE_PAGE);
    return [...data, ...rest];
  }

  private async order(orderId: string): Promise<z.infer<typeof orderSchema>> {
    return read('/order/get', orderSchema, await this.get('/order/get', { order_id: orderId }));
  }

  private async items(orderId: string): Promise<Item[]> {
    const name = '/order/items/get';
    const { data } = read(name, itemsSchema, await this.get(name, { order_id: orderId }));
    if (data.some(({ currency }) => currency !== 'MYR')) {
      throw new WrongCurrencyError(name, 'the currency is not MYR');
    }
    return data;
  }

  private get(name: string, params: Params): Promise<Record<string, unknown>> {
    return this.call(name, params, 'GET');
  }

  private post(name: string, params: Params): Promise<Record<string, unknown>> {
    return this.call(name, params, 'POST');
  }

  /** Sends with a token, and once more with a new one if Lazada refuses it. */
  private async call(
    name: string,
    params: Params,
    method: 'GET' | 'POST',
  ): Promise<Record<string, unknown>> {
    const { baseUrl } = this.config;
    const token = await this.tokens.accessToken(this.tokenSource);
    let reply = await this.send(baseUrl, name, params, method, token);
    if (reply.code === ACCESS_TOKEN_REFUSED) {
      const newToken = await this.tokens.accessToken(this.tokenSource, token);
      reply = await this.send(baseUrl, name, params, method, newToken);
    }
    if (reply.code === ORDER_UNKNOWN) throw new NotFoundError(name, reply.code);
    if (reply.code) {
      const detail = plainText(reply.body.message);
      throw new MarketplaceError(name, reply.code, reply.code, detail);
    }
    return reply.body;
  }

  /**
   * A call's own parameters go into the body of a POST. The signature covers them either way.
   * UNCONFIRMED: the documented request samples show a GET only.
   */
  private send(
    baseUrl: string,
    name: string,
    params: Params,
    method: 'GET' | 'POST',
    accessToken?: string,
  ): Promise<MarketplaceReply> {
    const { appKey, appSecret } = this.config;
    const common: Params = {
      app_key: appKey,
      timestamp: String(Date.now()),
      sign_method: 'sha256',
      ...(accessToken && { access_token: accessToken }),
    };
    const sign = signLazada(appSecret, name, { ...common, ...params });
    const isPost = method === 'POST';
    const query = new URLSearchParams({ ...common, ...(!isPost && params), sign });
    const init = isPost ? { method, body: new URLSearchParams(params) } : { method };
    // "0" is success, and errors come with HTTP 200 too.
    const codeOf = ({ code }: Record<string, unknown>) =>
      code === '0' || code === 0 ? '' : code && String(code);
    const url = `${baseUrl}${name}?${query}`;
    return sendToMarketplace(this.logger, name, url, init, this.timeoutMs, codeOf);
  }

  /** UNCONFIRMED: whether the refresh token works only once. It is treated as if it did. */
  private async renewTokens(refreshToken: string): Promise<NewTokens> {
    const name = '/auth/token/refresh';
    const reply = await this.send(
      this.config.authUrl,
      name,
      { refresh_token: refreshToken },
      'POST',
    );
    if (reply.code === REFRESH_TOKEN_REFUSED) throw new RefreshTokenRefusedError(name, reply.code);
    if (reply.code) throw new MarketplaceError(name, reply.code);
    const tokens = read(name, tokensSchema, reply.body);
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresInSeconds: tokens.expires_in,
    };
  }
}

/** From the error list of /auth/token/refresh. */
const REFRESH_TOKEN_REFUSED = 'IllegalRefreshToken';
/** UNCONFIRMED: named after the one above, as no list of common errors is published. */
const ACCESS_TOKEN_REFUSED = 'IllegalAccessToken';
/**
 * UNCONFIRMED: the calls for products number their errors, such as 501 "Update product failed", while
 * those about access, limits and outages have names, such as ApiCallLimit. The numbers here are the
 * exceptions: internal errors, and too many requests.
 */
const PASSING_NUMBERS = new Set(['6', '901', '1000']);
const isRefusal = (code: string | undefined) =>
  code !== undefined && /^\d+$/.test(code) && !PASSING_NUMBERS.has(code);

function refuseListing(error: unknown): never {
  if (error instanceof MarketplaceError && isRefusal(error.code)) {
    throw new ListingRefusedError(error.call, error.reason, error.code, error.detail);
  }
  throw error;
}
/** /product/create: "BIZ_CHECK_SELLER_SKU_DUPLICATE". */
const SKU_EXISTS = '4105';
/** /product/deactivate: "Product not exists". */
const DEACTIVATE_UNKNOWN = 'E0002';
/** /product/item/get: "Item not exist", and "SKU not exist", which is explained the same way. */
const ITEM_UNKNOWN = new Set(['207', '208']);
/**
 * By `status` in lower case. UNCONFIRMED: Lazada publishes no full list. Its examples have "Active",
 * "InActive" and "Pending QC", and its filters are named live, inactive, deleted, pending, rejected
 * and sold-out. Any that isn't here counts as blocked.
 */
const ITEM_STATES: Record<string, MarketplaceItem['state']> = {
  active: 'ON_SALE',
  live: 'ON_SALE',
  inactive: 'OFF_SALE',
};
const isDeleted = (status: string | null | undefined) => /^deleted$/i.test(status ?? '');
/** /product/deactivate: "The current item is already in the Inactive state". */
const ALREADY_INACTIVE = 'E0004';
/** /im/session/open: "only order IDs created within 30 days can be used". */
const ORDER_TOO_OLD_TO_CHAT = '-22';
/** From the error lists of /order/get and /order/items/get. */
const ORDER_UNKNOWN = '16';

/**
 * Lazada's status is one of each item, not of the order. An item also waits while its presale
 * balance is open, while a cancellation is being decided, or until cash on delivery is paid: all
 * count as unpaid, so that nothing is bought yet. That never undoes a paid order.
 */
function paymentStateOf(open: Item[], isCashOnDelivery: boolean): PaymentState {
  const unknown = open.find(
    ({ status }) => status !== UNPAID && !TO_SEND.has(status) && !LATE.has(status),
  );
  if (unknown) {
    throw new MarketplaceError('/order/items/get', `unknown status ${plainCode(unknown.status)}`);
  }
  if (open.length === 0) return 'CANCELLED';
  const isWaiting = (item: Item) =>
    item.status === UNPAID ||
    /^unpaid/i.test(item.stage_pay_status ?? '') ||
    item.need_cancel_confirm ||
    item.is_cancel_pending ||
    (isCashOnDelivery && !item.payment_time);
  return open.some(isWaiting) ? 'UNPAID' : 'PAID';
}

/**
 * `item_price` less what the seller gives: `voucher_seller` and `voucher_seller_lpi`. Lazada's own
 * vouchers don't lower what we earn. `paid_price` leaves those out as well, so it isn't used.
 * UNCONFIRMED: `item_price` is only called "Product price". It is taken to be the special price
 * where there is one.
 */
function unitPriceOf({ item_price, voucher_seller, voucher_seller_lpi }: Item): Decimal {
  const price = item_price.minus(voucher_seller ?? 0).minus(voucher_seller_lpi ?? 0);
  return price.isNegative() ? money('0') : price;
}

const xmlText = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
