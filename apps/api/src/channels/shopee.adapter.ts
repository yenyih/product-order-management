import { type Decimal, allocate, money, toText } from '@esim/domain';
import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { marketplaceConfig, shopeeConfig } from '../config.js';
import type { NormalisedOrder } from '../orders/order-intake.service.js';
import type { PaymentState } from '../orders/order-status.js';
import { digestOf } from '../webhooks/digest.js';
import {
  type ChannelAdapter,
  MalformedPushError,
  MarketplaceError,
  NotFoundError,
  type NormalisedRefund,
  type PublishInput,
  WrongCurrencyError,
} from './channel-adapter.js';
import { type MarketplaceReply, plainCode, sendToMarketplace } from './marketplace-http.js';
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

const pushSchema = z.object({ code: z.int(), shop_id: idText.optional(), data: z.unknown() });
const orderPushSchema = z.object({ ordersn: plainId, status: z.string(), update_time: z.int() });
const returnPushSchema = z.object({ return_sn: plainId, updated_values: z.array(z.unknown()) });

const itemSchema = z.object({
  item_id: idText,
  item_name: z.string(),
  item_sku: z.string().nullish(),
  model_id: idText,
  model_name: z.string().nullish(),
  model_sku: z.string().nullish(),
  model_quantity_purchased: z.int().positive(),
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
  buyer_username: z.string().nullish(),
  recipient_address: z.object({ name: z.string().nullish() }).nullish(),
  item_list: z.array(itemSchema).min(1),
});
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
    // Repeats differ in their timestamp, which is therefore left out.
    const dedupeKey = digestOf([push.code, push.shop_id, push.data]);
    const ignored = { dedupeKey, kind: 'IGNORED', externalId: '' } as const;
    // The app can be authorised by other shops too.
    if (push.shop_id !== undefined && push.shop_id !== this.config.shopId) return ignored;
    if (push.code === ORDER_PUSH) {
      const order = orderPushSchema.safeParse(push.data).data;
      if (!order) throw new MalformedPushError();
      return { dedupeKey, kind: 'ORDER', externalId: order.ordersn };
    }
    if (push.code === RETURN_PUSH) {
      const refund = returnPushSchema.safeParse(push.data).data;
      if (!refund) throw new MalformedPushError();
      return { dedupeKey, kind: 'REFUND', externalId: refund.return_sn };
    }
    return ignored;
  }

  async fetchOrder(externalOrderId: string): Promise<NormalisedOrder> {
    const order = await this.orderDetail(externalOrderId);
    const paymentState = this.paymentStateOf(order);
    return {
      channel: 'SHOPEE',
      externalOrderId,
      paymentState,
      buyerName: shownName(order.recipient_address?.name) ?? shownName(order.buyer_username),
      // Shopee gives sellers no address of the buyer's: v2.order.get_order_detail has none.
      buyerEmail: null,
      orderedAt: order.create_time,
      paidAt: paymentState === 'PAID' ? (order.pay_time ?? null) : null,
      items: order.item_list.map((item) => ({
        externalLineId: lineIdOf(item),
        // An item without variations carries the SKU itself.
        sku: item.model_sku || item.item_sku || '',
        title: [item.item_name, item.model_name].filter(Boolean).join(', '),
        unitPriceMyr: unitPriceOf(item),
        quantity: item.model_quantity_purchased,
      })),
    };
  }

  /**
   * UNCONFIRMED: whether an order that changes while the pages are read can make the cursor skip
   * another. It takes more than 100 changes in one window, and the next poll reads most of it again.
   */
  async listOrdersSince(from: Date, to: Date): Promise<string[]> {
    const range = {
      time_range_field: 'update_time',
      time_from: seconds(from),
      time_to: seconds(to, Math.ceil),
      page_size: String(PAGE_SIZE),
    };
    const ids = new Set<string>();
    const next = async (cursor: string): Promise<void> => {
      const name = 'order/get_order_list';
      const page = read(name, orderPageSchema, await this.get(name, { ...range, cursor }));
      page.order_list.forEach((order) => ids.add(order.order_sn));
      if (!page.more) return;
      // Asking for the same page again would never end.
      if (!page.next_cursor || page.next_cursor === cursor) {
        throw new MarketplaceError(name, 'more pages, but no way to the next');
      }
      await next(page.next_cursor);
    };
    await next('');
    return [...ids];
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

  async listRefundsSince(from: Date, to: Date): Promise<string[]> {
    const range = {
      update_time_from: seconds(from),
      update_time_to: seconds(to, Math.ceil),
      page_size: String(PAGE_SIZE),
    };
    const ids = new Set<string>();
    const next = async (page: number): Promise<void> => {
      const name = 'returns/get_return_list';
      const reply = await this.get(name, { ...range, page_no: String(page) });
      const { more, return: returns } = read(name, returnPageSchema, reply);
      returns.forEach((each) => ids.add(each.return_sn));
      if (more && returns.length === 0) throw new MarketplaceError(name, 'more pages, but this is empty');
      if (more) await next(page + 1);
    };
    // "Default is 0". UNCONFIRMED: if pages count from 1, this reads the first one twice.
    await next(0);
    return [...ids];
  }

  async publishListing(listing: PublishInput): ReturnType<ChannelAdapter['publishListing']> {
    const { title, description, tier1Name, tier2Name, variations } = listing;
    const options1 = [...new Set(variations.map(({ option1 }) => option1))];
    const options2 = [...new Set(variations.map(({ option2 }) => option2))];
    const seller_stock = [{ stock: STOCK }];
    const item = await this.post('product/add_item', {
      ...ITEM_DETAILS,
      item_name: title,
      description,
      original_price: priceNumber(variations[0]!.priceMyr),
      seller_stock,
    });
    const { item_id } = read('product/add_item', z.object({ item_id: idText }), item);
    // Takes 50 models, the most a listing may have.
    const name = 'product/init_tier_variation';
    const models = await this.post(name, {
      item_id: idNumber(item_id),
      tier_variation: [
        { name: tier1Name, option_list: options1.map((option) => ({ option })) },
        { name: tier2Name, option_list: options2.map((option) => ({ option })) },
      ],
      model: variations.map(({ sku, option1, option2, priceMyr }) => ({
        tier_index: [options1.indexOf(option1), options2.indexOf(option2)],
        model_sku: sku,
        original_price: priceNumber(priceMyr),
        seller_stock,
      })),
    });
    const { model } = read(name, modelsSchema, models);
    return {
      externalItemId: item_id,
      skus: Object.fromEntries(model.map(({ model_sku, model_id }) => [model_sku, model_id])),
    };
  }

  async updatePrices(
    externalItemId: string,
    prices: { externalSkuId: string; priceMyr: string }[],
  ): ReturnType<ChannelAdapter['updatePrices']> {
    const name = 'product/update_price';
    const results = await inOrder(chunksOf(prices, PRICE_BATCH), async (batch) => {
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
        return batch.map(({ externalSkuId }) => ({
          externalSkuId,
          error: taken.has(externalSkuId)
            ? null
            : (refused.get(externalSkuId) || 'Shopee did not say what happened').slice(0, 200),
        }));
      } catch (error) {
        if (!(error instanceof MarketplaceError)) throw error;
        return batch.map(({ externalSkuId }) => ({ externalSkuId, error: error.message }));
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

  private async orderDetail(orderSn: string): Promise<z.infer<typeof orderSchema>> {
    const name = 'order/get_order_detail';
    const reply = await this.get(name, {
      order_sn_list: orderSn,
      // Without it, a PENDING order looks as if it could be shipped.
      request_order_status_pending: 'true',
      response_optional_fields: 'buyer_username,recipient_address,item_list,pay_time',
    });
    const { order_list } = read(name, orderListSchema, reply);
    const index = order_list.findIndex((order) => order.order_sn === orderSn);
    if (index < 0) throw new NotFoundError(name, 'no such order');
    const raw = (reply.order_list as unknown[])[index];
    const order = read(name, orderSchema, raw);
    if (order.currency !== 'MYR') throw new WrongCurrencyError(name, 'the currency is not MYR');
    return order;
  }

  private paymentStateOf({ order_status, pay_time }: z.infer<typeof orderSchema>): PaymentState {
    const state = Object.hasOwn(PAYMENT_STATES, order_status) && PAYMENT_STATES[order_status];
    if (!state) {
      throw new MarketplaceError(
        'order/get_order_detail',
        `unknown order status ${plainCode(order_status)}`,
      );
    }
    // pay_time "is NULL when order is not paid yet": cash on delivery ships before it is paid.
    return state === 'PAID' && !pay_time ? 'UNPAID' : state;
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
    if (reply.code) throw new MarketplaceError(name, reply.code);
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

/** Codes are shared with other problems, so the message decides (from each call's error list). */
const isNotFound = (reply: MarketplaceReply) =>
  reply.code === 'error_not_found' ||
  (['error_param', 'error_data'].includes(reply.code) &&
    /not found|doesn't exist|not exist/i.test(messageOf(reply)));

const seconds = (date: Date, round = Math.floor) => String(round(date.getTime() / 1000));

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
const unitPriceOf = ({ promotion_type, ...item }: Item): Decimal =>
  promotion_type === 'bundle_deal' && item.model_discounted_price.isZero()
    ? item.model_original_price
    : item.model_discounted_price;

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
