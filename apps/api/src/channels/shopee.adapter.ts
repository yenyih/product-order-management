import { type Decimal, allocate, money, toText } from '@esim/domain';
import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { marketplaceConfig, shopeeConfig } from '../config.js';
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
  hasAllSkus,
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
  WrongCurrencyError,
} from './channel-adapter.js';
import {
  type MarketplaceReply,
  plainCode,
  plainText,
  sendToMarketplace,
  UNREADABLE_CODE,
} from './marketplace-http.js';
import {
  MarketplaceTokens,
  type NewTokens,
  RefreshTokenRefusedError,
  type TokenSource,
} from './marketplace-tokens.js';
import { isShopeePush, signShopee } from './signing.js';
import {
  amount,
  chunksOf,
  idNumber,
  idText,
  inOrder,
  plainId,
  priceNumber,
  read,
  shownName,
  unixSeconds,
} from './wire.js';

// Facts below come from Shopee's own documentation, read in December 2026:
// - guides: https://open.shopee.com/developer-guide/<id>
// - calls: https://open.shopee.com/documents/v2/<name>, e.g. v2.order.get_order_detail
// - pushes: https://open.shopee.com/push-mechanism/<id>
// UNCONFIRMED marks what it leaves open.

/**
 * https://open.shopee.com/developer-guide/31 (OrderStatus). PENDING can't be fulfilled yet, and
 * IN_CANCEL may end either way: both count as unpaid, so that nothing is bought until they are
 * settled. An unpaid version never undoes a paid order.
 */
const PAYMENT_STATES: Record<string, PaymentState> = {
  UNPAID: 'UNPAID',
  PENDING: 'UNPAID',
  IN_CANCEL: 'UNPAID',
  CANCELLED: 'CANCELLED',
  READY_TO_SHIP: 'PAID',
  PROCESSED: 'PAID',
  RETRY_SHIP: 'PAID',
  SHIPPED: 'PAID',
  TO_CONFIRM_RECEIVE: 'PAID',
  TO_RETURN: 'PAID',
  INVOICE_PENDING: 'PAID',
  COMPLETED: 'PAID',
};

/**
 * Paid orders that are past the point where we would buy for them. By then someone may have served
 * the buyer another way, or the money is on its way back.
 */
const LATE = new Set(['SHIPPED', 'TO_CONFIRM_RECEIVE', 'TO_RETURN', 'COMPLETED']);

/**
 * https://open.shopee.com/developer-guide/227 (Return Status Flow): the refund is agreed in
 * ACCEPTED only. An agent who refuses it closes the request.
 */
const REFUND_STATES: Record<string, NormalisedRefund['status']> = {
  REQUESTED: 'REQUESTED',
  PROCESSING: 'REQUESTED',
  JUDGING: 'REQUESTED',
  SELLER_DISPUTE: 'REQUESTED',
  ACCEPTED: 'REFUNDED',
  CLOSED: 'REJECTED',
  CANCELLED: 'WITHDRAWN',
};

/** order_status_push and return_updates_push. */
const ORDER_PUSH = 3;
const RETURN_PUSH = 29;

/** The most of v2.order.get_order_list and v2.returns.get_return_list. */
const PAGE_SIZE = 100;
/** v2.product.update_price: "Length should be between 1 to 50". */
const PRICE_BATCH = 50;

/**
 * UNCONFIRMED: Shopee requires these of every item (v2.product.add_item), and the values depend on
 * the shop: its category for eSIMs, a shipping channel without a parcel, and a picture. Replace
 * them before the first real listing. Shopee refuses these.
 */
const ITEM_DETAILS = {
  category_id: 0,
  image: { image_id_list: [] as string[] },
  logistic_info: [{ logistic_id: 0, enabled: true }],
  brand: { brand_id: 0, original_brand_name: 'NoBrand' },
  weight: 0.01,
};
/** eSIMs don't run out. */
const STOCK = 9999;

/** An item in REVIEWING goes on sale by itself. */
const ITEM_STATES: Record<string, MarketplaceItem['state']> = {
  NORMAL: 'ON_SALE',
  REVIEWING: 'ON_SALE',
  UNLIST: 'OFF_SALE',
};

const pushSchema = z.object({
  code: z.int(),
  shop_id: idText.optional(),
  data: z.unknown(),
  timestamp: z.unknown().optional(),
});
/** Only what is used: a push must not be lost over another field. */
const orderPushSchema = z.object({ ordersn: plainId, update_time: z.unknown().optional() });
const returnPushSchema = z.object({ return_sn: plainId, updated_values: z.unknown().optional() });

const itemSchema = z.object({
  item_id: idText,
  item_name: z.string(),
  item_sku: z.string().nullish(),
  model_id: idText,
  model_name: z.string().nullish(),
  model_sku: z.string().nullish(),
  model_quantity_purchased: z.int().positive(),
  // A seller can cancel a part of an order (`can_partial_cancel_order`), down to single units.
  cancelled_qty: z.int().nonnegative().nullish(),
  model_original_price: amount,
  model_discounted_price: amount,
  promotion_type: z.string().nullish(),
  add_on_deal_id: idText.nullish(),
  line_item_id: idText.nullish(),
});
type Item = z.infer<typeof itemSchema>;
const orderSchema = z.object({
  order_sn: plainId,
  order_status: z.string(),
  currency: z.string(),
  create_time: unixSeconds,
  update_time: unixSeconds,
  // Null, and by its own type perhaps 0, until the order is paid.
  pay_time: z.union([z.literal(0).transform(() => null), unixSeconds]).nullish(),
  /** Null until the order is paid. */
  total_amount: amount.nullish(),
  buyer_username: z.string().nullish(),
  buyer_user_id: idText.nullish(),
  recipient_address: z.object({ name: z.string().nullish() }).nullish(),
  item_list: z.array(itemSchema).min(1),
});
type Order = z.infer<typeof orderSchema>;
const orderListSchema = z.object({ order_list: z.array(z.object({ order_sn: plainId })) });
const orderPageSchema = orderListSchema.extend({
  more: z.boolean(),
  next_cursor: z.string().nullish(),
});
const returnPageSchema = z.object({
  more: z.boolean(),
  return: z.array(z.object({ return_sn: plainId })),
});
const returnSchema = z.object({
  return_sn: plainId,
  order_sn: plainId,
  status: z.string(),
  refund_amount: amount,
  currency: z.string(),
  item: z
    .array(
      z.object({
        item_id: idText,
        model_id: idText,
        add_on_deal_id: idText.nullish(),
        amount: z.int().positive(),
        item_price: amount,
      }),
    )
    .min(1),
});
const tokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expire_in: z.int().positive(),
});
const modelsSchema = z.object({
  model: z.array(z.object({ model_id: idText, model_sku: z.string() })),
});
const itemIdsSchema = z.object({ item_id_list: z.array(idText).nullish() });
const itemInfoSchema = z.object({
  item_list: z
    .array(
      z.object({
        item_id: idText,
        item_sku: z.string().nullish(),
        item_status: z.string(),
        has_model: z.boolean().nullish(),
      }),
    )
    .nullish(),
});
type ItemInfo = NonNullable<z.infer<typeof itemInfoSchema>['item_list']>[number];
const unlistSchema = z.object({
  success_list: z.array(z.object({ item_id: idText })).nullish(),
  failure_list: z.array(z.object({ failed_reason: z.string().nullish() })).nullish(),
});
const pricesSchema = z.object({
  success_list: z.array(z.object({ model_id: idText })).nullish(),
  failure_list: z.array(z.object({ model_id: idText, failed_reason: z.string() })).nullish(),
});
const escrowSchema = z.object({ order_income: z.object({ escrow_amount: amount }) });

type Params = Record<string, string>;

@Injectable()
export class ShopeeAdapter implements ChannelAdapter {
  private readonly logger = new Logger(ShopeeAdapter.name);
  private readonly config = shopeeConfig();
  private readonly timeoutMs = marketplaceConfig().timeoutMs;
  private readonly tokenSource: TokenSource = {
    marketplace: 'SHOPEE',
    firstRefreshToken: this.config.refreshToken,
    renew: (refreshToken) => this.renewTokens(refreshToken),
  };

  constructor(private readonly tokens: MarketplaceTokens) {}

  verifyPush(rawBody: Buffer, headers: Record<string, string>): boolean {
    const { partnerKey, pushUrl } = this.config;
    return isShopeePush(partnerKey, pushUrl, rawBody, headers.authorization);
  }

  parsePush(body: unknown): ReturnType<ChannelAdapter['parsePush']> {
    const push = pushSchema.safeParse(body).data;
    if (!push) throw new MalformedPushError();
    // Repeats differ in their timestamp, which is therefore left out. But a push that doesn't say
    // when or what changed could be a new one: taken for a repeat, it would be lost.
    const keyOf = (change?: unknown) =>
      digestOf([push.code, push.shop_id, push.data, ...(change === undefined ? [push.timestamp] : [])]);
    const ignored = { dedupeKey: keyOf(true), kind: 'IGNORED', externalId: '' } as const;
    // The app can be authorised by other shops too.
    if (push.shop_id !== undefined && push.shop_id !== this.config.shopId) return ignored;
    if (push.code === ORDER_PUSH) {
      const order = orderPushSchema.safeParse(push.data).data;
      if (!order) throw new MalformedPushError();
      return { dedupeKey: keyOf(order.update_time), kind: 'ORDER', externalId: order.ordersn };
    }
    if (push.code === RETURN_PUSH) {
      const refund = returnPushSchema.safeParse(push.data).data;
      if (!refund) throw new MalformedPushError();
      return { dedupeKey: keyOf(refund.updated_values), kind: 'REFUND', externalId: refund.return_sn };
    }
    return ignored;
  }

  async fetchOrder(externalOrderId: string): Promise<NormalisedOrder> {
    const order = await this.orderDetail(externalOrderId);
    const paymentState = this.paymentStateOf(order);
    const open = order.item_list.filter((item) => openQuantityOf(item) > 0);
    const mayDiffer = mayHaveVoucher(order);
    return {
      channel: 'SHOPEE',
      externalOrderId,
      paymentState,
      buyerName: shownName(order.recipient_address?.name) ?? shownName(order.buyer_username),
      // Shopee gives sellers no address of the buyer's: v2.order.get_order_detail has none.
      buyerEmail: null,
      buyerExternalId: order.buyer_user_id ?? null,
      orderedAt: order.create_time,
      paidAt: paymentState === 'PAID' ? (order.pay_time ?? null) : null,
      isLate: paymentState === 'PAID' && LATE.has(order.order_status),
      // A cancelled order keeps its items, so that staff see what it was.
      items: (open.length > 0 ? open : order.item_list).map((item) => ({
        externalLineId: lineIdOf(item),
        // An item without variations carries the SKU itself.
        sku: item.model_sku || item.item_sku || '',
        title: [item.item_name, item.model_name].filter(Boolean).join(', '),
        unitPriceMyr: unitPriceOf(item),
        priceIsEstimate: mayDiffer || isInBundle(item),
        quantity: openQuantityOf(item) || item.model_quantity_purchased,
        cancelledQuantity: open.length > 0 ? (item.cancelled_qty ?? 0) : 0,
      })),
      cancelledLineIds:
        open.length > 0
          ? order.item_list.filter((item) => !open.includes(item)).map(lineIdOf)
          : [],
    };
  }

  listOrdersSince(from: Date, to: Date, betweenPages?: BetweenPages): Promise<string[]> {
    const name = 'order/get_order_list';
    const readPage: ReadPage = async (time_from, time_to, cursor) => {
      const reply = await this.get(name, {
        time_range_field: 'update_time',
        time_from: String(time_from),
        time_to: String(time_to),
        page_size: String(PAGE_SIZE),
        cursor,
      });
      const { order_list, more, next_cursor } = read(name, orderPageSchema, reply);
      // Asking for the same page again would never end.
      if (more && (!next_cursor || next_cursor === cursor)) {
        throw new MarketplaceError(name, 'more pages, but no way to the next');
      }
      return { ids: order_list.map((order) => order.order_sn), next: more ? next_cursor! : null };
    };
    return readWindow(from, to, readPage, betweenPages);
  }

  async fetchRefund(externalRefundId: string): Promise<NormalisedRefund> {
    const name = 'returns/get_return_detail';
    const refund = read(name, returnSchema, await this.get(name, { return_sn: externalRefundId }));
    const status = REFUND_STATES[refund.status];
    if (!status) throw new MarketplaceError(name, `unknown status ${plainCode(refund.status)}`);
    if (refund.currency !== 'MYR') throw new WrongCurrencyError(name, 'the currency is not MYR');
    // A return names items, not order lines.
    const order = await this.orderDetail(refund.order_sn);
    const lines = refund.item.flatMap((returned) => {
      const parts = linesOf(returned, order.item_list);
      if (!parts) throw new MarketplaceError(name, 'an item is not in the order');
      return parts.map((part) => ({ ...part, price: returned.item_price }));
    });
    // Only the total is what the buyer gets. An item's own amount is there for some shops only.
    const amounts = allocate(
      money(toText(refund.refund_amount)),
      lines.map(({ price, quantity }) => price.times(quantity)),
    );
    return {
      externalRefundId,
      externalOrderId: refund.order_sn,
      status,
      lines: lines.map(({ externalLineId, quantity }, index) => ({
        externalLineId,
        quantity,
        amountMyr: amounts[index]!,
      })),
    };
  }

  listRefundsSince(from: Date, to: Date, betweenPages?: BetweenPages): Promise<string[]> {
    const name = 'returns/get_return_list';
    const readPage: ReadPage = async (time_from, time_to, position) => {
      // "Default is 0". UNCONFIRMED: if pages count from 1, this reads the first one twice.
      const page = Number(position);
      const reply = await this.get(name, {
        update_time_from: String(time_from),
        update_time_to: String(time_to),
        page_size: String(PAGE_SIZE),
        page_no: String(page),
      });
      const { more, return: returns } = read(name, returnPageSchema, reply);
      if (more && returns.length === 0) {
        throw new MarketplaceError(name, 'more pages, but this is empty');
      }
      return { ids: returns.map((each) => each.return_sn), next: more ? String(page + 1) : null };
    };
    return readWindow(from, to, readPage, betweenPages);
  }

  async publishListing(
    listing: PublishInput,
    found: MarketplaceItem | null = null,
    betweenCalls: (externalItemId: string) => Promise<void> = async () => {},
  ): Promise<PublishedItem> {
    const { variations } = listing;
    const externalItemId = found?.externalItemId ?? (await this.addItem(listing));
    let skus = found?.skus ?? {};
    const hasSentPrices = !hasAllSkus(variations, skus);
    if (hasSentPrices) {
      // Made by someone else, or by a listing that has changed since.
      if (Object.keys(skus).length > 0) requireSkus('product/get_model_list', listing, skus);
      await betweenCalls(externalItemId);
      skus = await this.addModels(externalItemId, listing);
    }
    if (found?.state !== 'ON_SALE') {
      await betweenCalls(externalItemId);
      // Also the title: the item may be from an earlier try. Refusing this doesn't undo what is
      // there, so it isn't a ListingRefusedError.
      await this.post('product/update_item', {
        item_id: idNumber(externalItemId),
        item_name: listing.title,
        description: listing.description,
        item_status: 'NORMAL',
      });
    }
    return { externalItemId, skus, hasSentPrices };
  }

  /** Not on sale yet: until it has its variations, buyers could order it without choosing one. */
  private async addItem(listing: PublishInput): Promise<string> {
    const name = 'product/add_item';
    const { listingId, title, description, variations } = listing;
    const item = await this.post(name, {
      ...ITEM_DETAILS,
      item_name: title,
      item_sku: listingId,
      item_status: 'UNLIST',
      description,
      original_price: priceNumber(variations[0]!.priceMyr),
      seller_stock: [{ stock: STOCK }],
    }).catch((error: unknown) => {
      if (error instanceof MarketplaceError && saysSkuExists(error)) {
        throw new ItemExistsError(error.call, error.reason, error.code, error.detail);
      }
      return refuseListing(error);
    });
    return read(name, z.object({ item_id: idText }), item).item_id;
  }

  /** Takes 50 models, the most a listing may have. */
  private async addModels(itemId: string, listing: PublishInput): Promise<Record<string, string>> {
    const name = 'product/init_tier_variation';
    const { tier1Name, tier2Name, options1, options2, variations } = listing;
    const models = await this.post(name, {
      item_id: idNumber(itemId),
      tier_variation: [
        { name: tier1Name, option_list: options1.map((option) => ({ option })) },
        { name: tier2Name, option_list: options2.map((option) => ({ option })) },
      ],
      model: variations.map(({ sku, option1, option2, priceMyr }) => ({
        tier_index: [options1.indexOf(option1), options2.indexOf(option2)],
        model_sku: sku,
        original_price: priceNumber(priceMyr),
        seller_stock: [{ stock: STOCK }],
      })),
    }).catch(refuseListing);
    const skus = skusOf(read(name, modelsSchema, models));
    requireSkus(name, listing, skus);
    return skus;
  }

  /**
   * v2.product.search_item takes an `item_sku`. UNCONFIRMED: how soon it finds a new item, whether it
   * finds an unlisted one without `item_status`, and whether it answers with an error if it finds
   * none. A known id is therefore looked up as well.
   */
  async findListing({ listingId, externalItemId, skus }: ListingRef): Promise<MarketplaceItem | null> {
    const ids = await this.itemsWithSku(listingId);
    const found = await this.itemInfo(ids);
    // On its own, as Shopee may refuse the whole call for an item that is gone.
    const isMissing = externalItemId !== null && !ids.includes(externalItemId);
    const known = isMissing ? await this.itemInfo([externalItemId]) : [];
    const own = [
      ...known,
      ...found.filter(
        ({ item_id, item_sku }) => item_id === externalItemId || item_sku === listingId,
      ),
    ];
    const name = 'product/get_model_list';
    const items = await inOrder(own, async ({ item_id, item_status, has_model }) => {
      const models = has_model ? await this.get(name, { item_id }) : { model: [] };
      return {
        externalItemId: item_id,
        skus: skusOf(read(name, modelsSchema, models)),
        state: ITEM_STATES[item_status] ?? ('BLOCKED' as const),
      };
    });
    return firstOf(items.sort(byCompleteness(skus, externalItemId)));
  }

  async changeTitle(externalItemId: string, title: string): Promise<void> {
    await this.post('product/update_item', {
      item_id: idNumber(externalItemId),
      item_name: title,
    }).catch(refuseListing);
  }

  /** v2.product.unlist_item. Shopee refuses it during a promotion or a review, which both pass. */
  async takeOffSale(externalItemId: string): Promise<void> {
    const name = 'product/unlist_item';
    const reply = await this.post(name, {
      item_list: [{ item_id: idNumber(externalItemId), unlist: true }],
    }).catch(async (error: unknown) => {
      const isUnknown = error instanceof MarketplaceError && error.code === ITEM_UNKNOWN;
      if (isUnknown && (await this.itemInfo([externalItemId])).length === 0) return null;
      throw error;
    });
    if (!reply) return;
    const { success_list, failure_list } = read(name, unlistSchema, reply);
    if (success_list?.some(({ item_id }) => item_id === externalItemId)) return;
    const reason = plainText(failure_list?.[0]?.failed_reason);
    // UNCONFIRMED: how Shopee words it.
    const isUnknown = /not (be )?(found|exist)/i.test(reason ?? '');
    if (isUnknown && (await this.itemInfo([externalItemId])).length === 0) return;
    throw new MarketplaceError(name, 'the item is still on sale', undefined, reason);
  }

  private async itemsWithSku(itemSku: string): Promise<string[]> {
    const name = 'product/search_item';
    const reply = await this.get(name, { item_sku: itemSku, page_size: '50' }).catch(noneIfUnknown);
    return read(name, itemIdsSchema, reply).item_id_list ?? [];
  }

  /** Without deleted ones, and those that Shopee doesn't know. */
  private async itemInfo(ids: string[]): Promise<ItemInfo[]> {
    if (ids.length === 0) return [];
    const name = 'product/get_item_base_info';
    const reply = await this.get(name, { item_id_list: ids.join() }).catch(noneIfUnknown);
    const { item_list } = read(name, itemInfoSchema, reply);
    return (item_list ?? []).filter(
      ({ item_id, item_status }) => ids.includes(item_id) && !item_status.endsWith('_DELETE'),
    );
  }

  async updatePrices(
    externalItemId: string,
    prices: PriceUpdate[],
    betweenCalls: BetweenPages = async () => {},
  ): Promise<PriceResult[]> {
    const name = 'product/update_price';
    const batches = chunksOf(prices, PRICE_BATCH);
    const results = await inOrder(batches, async (batch): Promise<PriceResult[]> => {
      if (batch !== batches[0]) await betweenCalls();
      try {
        const reply = await this.post(name, {
          item_id: idNumber(externalItemId),
          price_list: batch.map(({ externalSkuId, priceMyr }) => ({
            model_id: idNumber(externalSkuId),
            original_price: priceNumber(priceMyr),
          })),
        });
        const { success_list, failure_list } = read(name, pricesSchema, reply);
        const taken = new Set(success_list?.map(({ model_id }) => model_id));
        const refused = new Map(failure_list?.map((each) => [each.model_id, each.failed_reason]));
        return batch.map(({ externalSkuId }) => {
          if (taken.has(externalSkuId)) return { externalSkuId, outcome: 'TAKEN', error: null };
          const reason = refused.get(externalSkuId);
          return reason === undefined
            ? { externalSkuId, outcome: 'NO_ANSWER', error: 'Shopee did not say what happened' }
            : { externalSkuId, outcome: 'REFUSED', error: (reason || 'no reason').slice(0, 200) };
        });
      } catch (error) {
        if (!(error instanceof MarketplaceError)) throw error;
        const isRefused = error.code !== undefined && !NOT_ABOUT_PRICES.has(error.code);
        const outcome = isRefused ? 'REFUSED' : 'NO_ANSWER';
        return batch.map(({ externalSkuId }) => ({ externalSkuId, outcome, error: error.message }));
      }
    });
    return results.flat();
  }

  /**
   * UNCONFIRMED: Shopee documents no call for goods without a parcel. v2.logistics.ship_order needs
   * a pickup or a drop-off. Until Shopee names one, staff mark these orders in the Seller Centre.
   */
  async confirmFulfilment(externalOrderId: string): Promise<void> {
    this.logger.log(`Shopee has no call to confirm digital order ${externalOrderId}: staff do it`);
  }

  /**
   * UNCONFIRMED: Shopee shows v2.sellerchat.send_message only to apps that may use its chat
   * (https://open.shopee.com/documents/v2/v2.sellerchat.send_message asks for a login). The path and
   * body are from a public SDK, npm shopee-openapi-v2 1.0.39, dist/chat.d.ts. Its errors are not
   * documented either. Shopee may also block links to other sites in the chat, or drop such a
   * message without an error: try it with a real order before relying on it.
   */
  async messageBuyer({ buyerId, text }: BuyerMessage): Promise<void> {
    try {
      await this.post('sellerchat/send_message', {
        to_id: idNumber(buyerId),
        message_type: 'text',
        content: { text },
      });
    } catch (error) {
      if (!(error instanceof MarketplaceError) || !error.code) throw error;
      if (PASSING_ERRORS.has(error.code)) throw error;
      throw new MessageRefusedError(error.call, error.reason, error.code);
    }
  }

  async fetchSettlement(externalOrderId: string): ReturnType<ChannelAdapter['fetchSettlement']> {
    const order = await this.orderDetail(externalOrderId);
    const name = 'payment/get_escrow_detail';
    const reply = await this.get(name, { order_sn: externalOrderId });
    const { order_income } = read(name, escrowSchema, reply);
    return {
      // The amount "will change before order is completed".
      final: order.order_status === 'COMPLETED',
      entries: [
        {
          externalId: externalOrderId,
          externalLineId: null,
          type: 'ESCROW',
          amountMyr: money(toText(order_income.escrow_amount)),
          occurredAt: order.update_time,
        },
      ],
    };
  }

  private async orderDetail(orderSn: string): Promise<Order> {
    const name = 'order/get_order_detail';
    const reply = await this.get(name, {
      order_sn_list: orderSn,
      // Without it, a PENDING order looks as if it could be shipped.
      request_order_status_pending: 'true',
      response_optional_fields:
        'buyer_user_id,buyer_username,recipient_address,item_list,pay_time,total_amount',
    });
    const { order_list } = read(name, orderListSchema, reply);
    const index = order_list.findIndex((order) => order.order_sn === orderSn);
    if (index < 0) throw new NotFoundError(name, 'no such order');
    const raw = (reply.order_list as unknown[])[index];
    const order = read(name, orderSchema, raw);
    if (order.currency !== 'MYR') throw new WrongCurrencyError(name, 'the currency is not MYR');
    return order;
  }

  private paymentStateOf(order: Order): PaymentState {
    const { order_status, pay_time, item_list } = order;
    const state = Object.hasOwn(PAYMENT_STATES, order_status) && PAYMENT_STATES[order_status];
    if (!state) {
      throw new MarketplaceError(
        'order/get_order_detail',
        `unknown order status ${plainCode(order_status)}`,
      );
    }
    if (state !== 'PAID') return state;
    if (item_list.every((item) => openQuantityOf(item) === 0)) return 'CANCELLED';
    // UNCONFIRMED: whether an item's cancel_requested_qty goes back to 0 once the request is
    // refused. So it doesn't count here, or a paid order might never be bought. While a request is
    // open, the status is IN_CANCEL, which was handled above.
    // pay_time "is NULL when order is not paid yet": cash on delivery ships before it is paid.
    return pay_time ? 'PAID' : 'UNPAID';
  }

  private get(name: string, params: Params): Promise<Record<string, unknown>> {
    return this.call(name, params);
  }

  private post(name: string, body: object): Promise<Record<string, unknown>> {
    return this.call(name, {}, body);
  }

  /** Sends with a token, and once more with a new one if Shopee refuses it. */
  private async call(name: string, params: Params, body?: object): Promise<Record<string, unknown>> {
    const token = await this.tokens.accessToken(this.tokenSource);
    let reply = await this.send(name, params, body, token);
    if (isTokenRefused(reply)) {
      const newToken = await this.tokens.accessToken(this.tokenSource, token);
      reply = await this.send(name, params, body, newToken);
    }
    if (isNotFound(reply)) throw new NotFoundError(name, reply.code);
    if (reply.code) {
      const detail = plainText(messageOf(reply));
      throw new MarketplaceError(name, reply.code, reply.code, detail);
    }
    return read(name, z.record(z.string(), z.unknown()), reply.body.response);
  }

  /** Without an access token it is a public call. */
  private send(
    name: string,
    params: Params,
    body: object | undefined,
    accessToken?: string,
  ): Promise<MarketplaceReply> {
    const { baseUrl, partnerId, partnerKey, shopId } = this.config;
    const path = `/api/v2/${name}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const signed = { partnerId, path, timestamp, ...(accessToken && { accessToken, shopId }) };
    const query = new URLSearchParams({
      ...params,
      partner_id: partnerId,
      timestamp: String(timestamp),
      ...(accessToken && { access_token: accessToken, shop_id: shopId }),
      sign: signShopee(partnerKey, signed),
    });
    const init = body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
    // On success `error` is empty.
    const codeOf = ({ error }: Record<string, unknown>) => error ?? '';
    const url = `${baseUrl}${path}?${query}`;
    return sendToMarketplace(this.logger, name, url, init ?? {}, this.timeoutMs, codeOf);
  }

  /** v2.public.refresh_access_token: "can only be used once". */
  private async renewTokens(refreshToken: string): Promise<NewTokens> {
    const name = 'auth/access_token/get';
    const { partnerId, shopId } = this.config;
    const reply = await this.send(name, {}, {
      refresh_token: refreshToken,
      partner_id: idNumber(partnerId),
      shop_id: idNumber(shopId),
    });
    if (isRefreshTokenRefused(reply)) throw new RefreshTokenRefusedError(name, reply.code);
    if (reply.code) throw new MarketplaceError(name, reply.code);
    const tokens = read(name, tokensSchema, reply.body);
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresInSeconds: tokens.expire_in,
    };
  }
}

const messageOf = ({ body }: MarketplaceReply) =>
  typeof body.message === 'string' ? body.message : '';

/** `invalid_acceess_token` is how the common error list spells it. */
const isTokenRefused = (reply: MarketplaceReply) =>
  ['invalid_acceess_token', 'invalid_access_token'].includes(reply.code) ||
  (reply.code === 'error_auth' && /access_token/i.test(messageOf(reply)));

/**
 * UNCONFIRMED: Shopee lists no code for a refresh token that is used up or expired. The codes it
 * may use also stand for passing problems, so the message has to say it. Any other error is tried
 * again, and logged each time.
 */
const isRefreshTokenRefused = (reply: MarketplaceReply) =>
  reply.code !== '' && /refresh.?token/i.test(`${reply.code} ${messageOf(reply)}`);

/**
 * From the common error list: outages, limits, and problems of ours that pass. Any other answer to a
 * message is a refusal. `error_auth` is one too: it also says that the app may not use the chat, and
 * no buyer should wait 24 hours for that.
 */
const PASSING_ERRORS = new Set([
  'error_server',
  'error_network',
  'error_limit',
  'error_rate_limit',
  'error_sign',
  'error_partner_key_expired',
  'invalid_acceess_token',
  'invalid_access_token',
]);

/**
 * UNCONFIRMED: which errors of v2.product.update_price are not about the prices. Besides those that
 * pass, internal errors among them, that is our access to the shop, until someone restores it, and a
 * code that we can't read. Any other counts as a refusal.
 */
const NOT_ABOUT_PRICES = new Set([
  ...PASSING_ERRORS,
  'error_inner',
  'error_system_busy',
  'error_auth',
  'error_permission',
  'error_shop',
  UNREADABLE_CODE,
]);

/**
 * UNCONFIRMED: which errors of the calls for items are not about the item itself. These are passing
 * ones from their error lists, on top of the above. A wrong guess here only means more tries.
 */
const NOT_ABOUT_LISTINGS = new Set([
  ...NOT_ABOUT_PRICES,
  'error_unknown',
  'error_data',
  'error_get_shop_fail',
]);

function refuseListing(error: unknown): never {
  if (error instanceof MarketplaceError && error.code && !NOT_ABOUT_LISTINGS.has(error.code)) {
    throw new ListingRefusedError(error.call, error.reason, error.code, error.detail);
  }
  throw error;
}

/** UNCONFIRMED: whether Shopee ever refuses an `item_sku` that is in use, and in which words. */
const saysSkuExists = ({ code, detail }: MarketplaceError) =>
  [code, detail].some((text) => /sku.*(duplicat|exist)|duplicat.*sku/i.test(text ?? ''));

const ITEM_UNKNOWN = 'error_item_not_found';

/** For lookups: an item that Shopee doesn't know is no item. */
function noneIfUnknown(error: unknown): Record<string, unknown> {
  if (error instanceof MarketplaceError && error.code === ITEM_UNKNOWN) return {};
  throw error;
}

const skusOf = ({ model }: z.infer<typeof modelsSchema>): Record<string, string> =>
  Object.fromEntries(model.map(({ model_sku, model_id }) => [model_sku, model_id]));

/**
 * v2.order.get_order_detail documents "Wrong parameters, detail: the order is not found.". The code
 * alone stands for any wrong parameter.
 */
const isNotFound = (reply: MarketplaceReply) =>
  reply.code === 'error_not_found' && /the order is not found/i.test(messageOf(reply));

/** Times are in seconds, both included. `position` is '' for the first page. */
type ReadPage = (
  from: number,
  to: number,
  position: string,
) => Promise<{ ids: string[]; next: string | null }>;

/**
 * Everything in a time window. An entry that changes while pages are read leaves its place in the
 * list, and the one behind the page moves up and is missed. So a window that doesn't fit on one page
 * is halved until each part does. Entries that leave are listed under their new time later on. Only
 * within one second, which can't be halved, are pages read on: there, more than 100 entries and a
 * change in between can still hide one.
 */
async function readWindow(
  from: Date,
  to: Date,
  readPage: ReadPage,
  betweenPages: BetweenPages = async () => {},
): Promise<string[]> {
  const ids = new Set<string>();
  let isFirst = true;
  const take = async (start: number, end: number, position = ''): Promise<void> => {
    if (!isFirst) await betweenPages();
    isFirst = false;
    const page = await readPage(start, end, position);
    page.ids.forEach((id) => ids.add(id));
    if (page.next === null) return;
    const middle = Math.floor((start + end) / 2);
    if (middle === start) return take(start, end, page.next);
    await take(start, middle);
    await take(middle, end);
  };
  const start = Math.floor(from.getTime() / 1000);
  // Shopee wants the start to be earlier than the end.
  await take(start, Math.max(Math.ceil(to.getTime() / 1000), start + 1));
  return [...ids];
}

/**
 * No single field is unique: outside bundle deals, two variations of one item share their
 * `line_item_id`, and one variation can be bought both alone and in a deal. All four are fixed when
 * the order is placed. If they ever repeat, storing the order fails instead of losing a unit.
 */
const lineIdOf = ({ item_id, model_id, add_on_deal_id, line_item_id }: Item) =>
  [item_id, model_id, add_on_deal_id || '0', line_item_id || '0'].join('-');

/**
 * `model_discounted_price`: what one unit costs after the seller's discount, and before vouchers.
 * It is 0 for a bundle deal, whose discount belongs to no single item. The price before that deal
 * then stands in, until the settlement brings the real figure.
 */
const unitPriceOf = (item: Item): Decimal =>
  isInBundle(item) && item.model_discounted_price.isZero()
    ? item.model_original_price
    : item.model_discounted_price;

const isInBundle = ({ promotion_type }: Item) => promotion_type === 'bundle_deal';

const openQuantityOf = (item: Item) =>
  Math.max(0, item.model_quantity_purchased - (item.cancelled_qty ?? 0));

/**
 * Whether the seller may have paid for a voucher, which the prices don't show. Only the escrow names
 * vouchers, and it still changes while an order is open. Without one the buyer pays the sum of the
 * prices (`total_amount`), so any other total counts, also if Shopee gave the voucher or shipping is
 * in it. The settlement gives the final figure.
 */
const mayHaveVoucher = ({ total_amount, item_list }: Order): boolean => {
  const sum = item_list.reduce(
    (total, item) => total.plus(item.model_discounted_price.times(item.model_quantity_purchased)),
    money('0'),
  );
  return !total_amount?.equals(sum);
};

/** The order lines that a returned item stands for, or null if there aren't as many units. */
function linesOf(
  returned: { item_id: string; model_id: string; add_on_deal_id?: string | null; amount: number },
  items: Item[],
): { externalLineId: string; quantity: number }[] | null {
  const deal = (id?: string | null) => id || '0';
  const fitting = items.filter(
    (item) =>
      item.item_id === returned.item_id &&
      item.model_id === returned.model_id &&
      deal(item.add_on_deal_id) === deal(returned.add_on_deal_id),
  );
  let left = returned.amount;
  const lines = fitting.flatMap((item) => {
    const quantity = Math.min(left, item.model_quantity_purchased);
    left -= quantity;
    return quantity > 0 ? [{ externalLineId: lineIdOf(item), quantity }] : [];
  });
  return left === 0 ? lines : null;
}
