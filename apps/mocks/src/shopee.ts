import { randomBytes, randomInt } from 'node:crypto';
import {
  type ApiReply,
  type ApiRequest,
  type Item,
  type MarketOrder,
  type MarketRefund,
  MarketplaceMock,
  type MarketplaceOptions,
  hmac,
  idNumber,
  isSame,
  parseObject,
} from './marketplace.js';
import type { MockSku } from './listings.js';
import type { Scenarios } from './scenarios.js';

export interface ShopeeOptions extends MarketplaceOptions {
  partnerId: string;
  partnerKey: string;
  shopId: string;
}

const ORDER_STATUS: Record<string, string> = {
  unpaid: 'UNPAID',
  paid: 'READY_TO_SHIP',
  cancelling: 'IN_CANCEL',
  cancelled: 'CANCELLED',
  completed: 'COMPLETED',
};
const RETURN_STATUS: Record<string, string> = {
  requested: 'REQUESTED',
  refunded: 'ACCEPTED',
  rejected: 'CLOSED',
  withdrawn: 'CANCELLED',
};
const MAX_WINDOW_S = 15 * 24 * 3600;
const SIGN_TTL_S = 5 * 60;

type Params = Record<string, unknown>;
const ok = (response: unknown): ApiReply => ({
  status: 200,
  body: { error: '', message: '', request_id: 'mock', response },
});
const failed = (error: string, message = 'mock error', status = 200): ApiReply => ({
  status,
  body: { error, message, request_id: 'mock' },
});

/** The Shopee Open Platform's API v2 (https://open.shopee.com/documents), kept in memory. */
export class ShopeeMock extends MarketplaceMock {
  constructor(
    products: unknown[],
    protected override readonly options: ShopeeOptions,
    scenarios: Scenarios,
  ) {
    super('SHOPEE', products, options, scenarios);
  }

  /** The target in `Scenarios` and what answers, by path. */
  private readonly endpoints: Record<string, [string, (params: Params) => ApiReply]> = {
    'GET /api/v2/order/get_order_list': ['orders', (params) => this.listOrders(params)],
    'GET /api/v2/order/get_order_detail': ['orders', (params) => this.orderDetail(params)],
    'GET /api/v2/returns/get_return_list': ['refunds', (params) => this.listReturns(params)],
    'GET /api/v2/returns/get_return_detail': ['refunds', (params) => this.returnDetail(params)],
    'POST /api/v2/product/add_item': ['products', (params) => this.addItem(params)],
    'POST /api/v2/product/init_tier_variation': ['products', (params) => this.addModels(params)],
    'GET /api/v2/product/search_item': ['products', (params) => this.searchItem(params)],
    'GET /api/v2/product/get_item_base_info': ['products', (params) => this.itemInfo(params)],
    'GET /api/v2/product/get_model_list': ['products', (params) => this.modelList(params)],
    'POST /api/v2/product/update_item': ['products', (params) => this.updateItem(params)],
    'POST /api/v2/product/unlist_item': ['products', (params) => this.unlistItem(params)],
    'POST /api/v2/product/update_price': ['products', (params) => this.updatePrice(params)],
    'POST /api/v2/sellerchat/send_message': ['chat', (params) => this.sendMessage(params)],
    'GET /api/v2/payment/get_escrow_detail': ['finance', (params) => this.escrow(params)],
  };

  protected respond({ method, path, query, text }: ApiRequest): ApiReply {
    const { partnerId, partnerKey, shopId } = this.options;
    const isRefresh = path === '/api/v2/auth/access_token/get';
    const endpoint = this.endpoints[`${method} ${path}`];
    if (!isRefresh && !endpoint) return undefined;

    const timestamp = query.get('timestamp') ?? '';
    const token = query.get('access_token');
    const base = isRefresh
      ? `${partnerId}${path}${timestamp}`
      : `${partnerId}${path}${timestamp}${token}${shopId}`;
    if (query.get('partner_id') !== partnerId) return failed('error_auth', 'partner_id is invalid');
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGN_TTL_S) {
      return failed('error_param', 'Timestamp is expired.');
    }
    if (!isSame(query.get('sign') ?? '', hmac(partnerKey, base))) {
      return failed('error_sign', 'Wrong sign.', 403);
    }

    const target = isRefresh ? 'token' : endpoint![0];
    const behaviour = this.scenarios.take(`shopee.${target}`);
    if (behaviour === 'fail') return { status: 500, body: { error: 'error_server' } };
    if (behaviour === 'rate_limited') return failed('error_rate_limit', 'Too many requests.', 429);
    if (behaviour === 'token_expired') this.expire(token);
    if (behaviour === 'refused' && target === 'products') {
      return failed('error_param', 'Invalid category.');
    }

    let reply: ApiReply;
    if (isRefresh) {
      reply = this.refreshToken(parseObject(text));
    } else {
      if (!this.isAccessToken(token)) {
        return failed('invalid_acceess_token', 'Invalid access_token, please have a check.', 403);
      }
      if (query.get('shop_id') !== shopId) return failed('error_shop', 'shopid is invalid');
      reply = endpoint![1]({ ...Object.fromEntries(query), ...parseObject(text), behaviour });
    }
    return behaviour === 'timeout_after_accept' ? 'hang' : reply;
  }

  protected newOrderId(): string {
    const day = new Date().toISOString().slice(2, 10).replaceAll('-', '');
    return day + randomBytes(4).toString('hex').toUpperCase();
  }

  /** Its order ids are text anyway. */
  protected largeOrderId(): string {
    return this.newOrderId();
  }

  protected newRefundId(): string {
    return `R${this.newOrderId()}`;
  }

  protected orderPush(order: MarketOrder): object {
    return this.push(3, {
      items: [],
      ordersn: order.id,
      status: ORDER_STATUS[order.state] ?? order.state,
      completed_scenario: '',
      update_time: order.updatedAt,
    });
  }

  protected minimalPush(order: MarketOrder): object {
    return { code: 3, data: { ordersn: order.id }, timestamp: Math.floor(Date.now() / 1000) };
  }

  protected refundPush(refund: MarketRefund): object {
    const update = {
      update_field: 'return_status',
      old_value: '',
      new_value: RETURN_STATUS[refund.state] ?? refund.state,
      update_time: refund.updatedAt,
    };
    return this.push(29, {
      order_sn: refund.orderId,
      return_sn: refund.id,
      updated_values: [update],
    });
  }

  private push(code: number, data: object): object {
    const timestamp = Math.floor(Date.now() / 1000);
    return { data, shop_id: Number(this.options.shopId), code, timestamp };
  }

  protected signPush(body: string): string {
    return hmac(this.options.partnerKey, `${this.options.pushUrl}|${body}`);
  }

  protected isTaken(status: number, body: string): boolean {
    return status >= 200 && status < 300 && body === '';
  }

  private refreshToken({ refresh_token, partner_id, shop_id }: Params): ApiReply {
    const { partnerId, shopId } = this.options;
    if (String(partner_id) !== partnerId || String(shop_id) !== shopId) {
      return failed('error_auth', 'Invalid partner_id or shopid.');
    }
    const tokens = this.refresh(refresh_token);
    if (!tokens) return failed('error_auth', 'Invalid refresh_token.');
    return {
      status: 200,
      body: {
        error: '',
        message: '',
        partner_id: Number(partnerId),
        shop_id: Number(shopId),
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        expire_in: tokens.seconds,
      },
    };
  }

  private listOrders(params: Params): ApiReply {
    const [from, to] = [Number(params.time_from), Number(params.time_to)];
    const size = Number(params.page_size);
    const start = Number(params.cursor || 0);
    if (!(from < to) || to - from > MAX_WINDOW_S) {
      return failed(
        'order.order_list_invalid_time',
        'Start time must be earlier than end time and diff in 15days.',
      );
    }
    if (params.time_range_field !== 'update_time' || !(size >= 1 && size <= 100)) {
      return failed('error_param', 'Wrong parameters');
    }
    const found = [...this.orders.values()].filter(
      ({ updatedAt }) => updatedAt >= from && updatedAt <= to,
    );
    const more = found.length > start + size;
    return ok({
      more,
      next_cursor: more ? String(start + size) : '',
      order_list: found.slice(start, start + size).map(({ id }) => ({ order_sn: id })),
    });
  }

  private orderDetail({ order_sn_list, response_optional_fields = '' }: Params): ApiReply {
    const ids = String(order_sn_list).split(',');
    const wanted = String(response_optional_fields).split(',');
    const found = ids.flatMap((id) => this.orders.get(id) ?? []);
    return ok({
      order_list: found.map((order) => {
        const optional: Record<string, unknown> = {
          buyer_username: order.buyerName,
          buyer_user_id: order.buyerId ? idNumber(order.buyerId) : null,
          pay_time: order.paidAt ?? null,
          total_amount: order.paidAt ? Number(grossOf(order).toFixed(2)) : null,
          item_list: order.items.map(shopeeItem),
          ...order.extra,
        };
        return {
          order_sn: order.id,
          region: 'MY',
          currency: order.currency,
          order_status: ORDER_STATUS[order.state] ?? order.state,
          create_time: order.createdAt,
          update_time: order.updatedAt,
          ...Object.fromEntries(Object.entries(optional).filter(([name]) => wanted.includes(name))),
        };
      }),
    });
  }

  private listReturns(params: Params): ApiReply {
    const [from, to] = [Number(params.update_time_from), Number(params.update_time_to)];
    const size = Number(params.page_size);
    const start = Number(params.page_no) * size;
    if (!(from < to) || to - from > MAX_WINDOW_S || !(size >= 1 && size <= 100) || !(start >= 0)) {
      return failed('error_param', 'Wrong parameters');
    }
    const found = [...this.refunds.values()].filter(
      ({ updatedAt }) => updatedAt >= from && updatedAt <= to,
    );
    return ok({
      more: found.length > start + size,
      return: found.slice(start, start + size).map((refund) => this.shopeeReturn(refund)),
    });
  }

  private returnDetail({ return_sn }: Params): ApiReply {
    const refund = this.refunds.get(String(return_sn));
    return refund
      ? ok(this.shopeeReturn(refund))
      : failed('error_data', "The return you queried doesn't exist.");
  }

  private shopeeReturn(refund: MarketRefund) {
    const order = this.orders.get(refund.orderId)!;
    const item = order.items.find(({ sku }) => sku === refund.sku)!;
    return {
      return_sn: refund.id,
      order_sn: refund.orderId,
      status: RETURN_STATUS[refund.state] ?? refund.state,
      refund_amount: Number(refund.amount),
      currency: order.currency,
      create_time: refund.updatedAt,
      update_time: refund.updatedAt,
      user: { username: order.buyerName, email: '***********r1@shopee.com' },
      item: [
        {
          item_id: idNumber(item.itemId),
          model_id: idNumber(item.skuId),
          name: item.title,
          item_sku: '',
          variation_sku: item.sku,
          amount: refund.quantity,
          item_price: Number(item.price),
          add_on_deal_id: 0,
        },
      ],
    };
  }

  private addItem(params: Params): ApiReply {
    const { item_name, item_sku = '', description, item_status = 'NORMAL', original_price } = params;
    if (!item_name || typeof original_price !== 'number') {
      return failed('error_param', 'Wrong parameters');
    }
    const itemId = randomInt(1e9, 1e10);
    this.listedItems().set(String(itemId), {
      id: String(itemId),
      title: String(item_name),
      description: String(description),
      itemSku: String(item_sku),
      onSale: item_status === 'NORMAL',
      isHidden: this.isLookupLate,
      isPublished: true,
      skus: [],
    });
    return ok({ item_id: itemId });
  }

  private addModels({ item_id, tier_variation, model, behaviour }: Params): ApiReply {
    const item = this.listedItems().get(String(item_id));
    if (!item) return failed('error_item_not_found', 'Item_id is not found.');
    if (!Array.isArray(model) || model.length < 1 || model.length > 50 || item.skus.length > 0) {
      return failed('error_param', 'Wrong parameters');
    }
    const tiers = tier_variation as { option_list: { option: string }[] }[];
    item.skus = (model as Params[]).map((each) => ({
      itemId: item.id,
      skuId: String(randomInt(1e9, 1e10)),
      sku: String(each.model_sku),
      title: item.title,
      variation: (each.tier_index as number[])
        .map((index, tier) => tiers[tier]!.option_list[index]!.option)
        .join(', '),
      price: Number(each.original_price).toFixed(2),
    }));
    const models = item.skus.map(modelOf);
    return ok({
      item_id,
      tier_variation,
      model: behaviour === 'missing_sku' ? models.slice(1) : models,
    });
  }

  private searchItem({ page_size, item_sku }: Params): ApiReply {
    if (!(Number(page_size) >= 1) || !item_sku) return failed('error_param', 'parameter invalid');
    const found = this.shownItems().filter(({ itemSku }) => itemSku === item_sku);
    return ok({
      item_id_list: found.map(({ id }) => idNumber(id)),
      total_count: found.length,
      next_offset: '',
    });
  }

  private itemInfo({ item_id_list }: Params): ApiReply {
    const items = String(item_id_list)
      .split(',')
      .flatMap((id) => this.listedItems().get(id) ?? []);
    return ok({
      item_list: items.map(({ id, title, itemSku, onSale, status, skus }) => ({
        item_id: idNumber(id),
        item_name: title,
        item_sku: itemSku,
        item_status: status ?? (onSale ? 'NORMAL' : 'UNLIST'),
        has_model: skus.length > 0,
      })),
    });
  }

  private modelList({ item_id }: Params): ApiReply {
    const item = this.listedItems().get(String(item_id));
    if (!item) return failed('error_item_not_found', 'Item_id is not found.');
    return ok({ model: item.skus.map(modelOf) });
  }

  private updateItem({ item_id, item_name, description, item_status }: Params): ApiReply {
    const item = this.listedItems().get(String(item_id));
    if (!item) return failed('error_item_not_found', 'Item_id is not found.');
    if (item_name) item.title = String(item_name);
    if (description) item.description = String(description);
    if (item_status) item.onSale = item_status === 'NORMAL';
    return ok({ item_id });
  }

  private unlistItem({ item_list }: Params): ApiReply {
    const list = item_list as { item_id: unknown; unlist: boolean }[];
    const isKnown = ({ item_id }: { item_id: unknown }) => this.listedItems().has(String(item_id));
    const good = list.filter(isKnown);
    for (const { item_id, unlist } of good) {
      const item = this.listedItems().get(String(item_id))!;
      item.onSale = !unlist;
      delete item.status;
    }
    return ok({
      success_list: good,
      failure_list: list
        .filter((each) => !isKnown(each))
        .map(({ item_id }) => ({ item_id, failed_reason: 'Product not found' })),
    });
  }

  private updatePrice({ item_id, price_list }: Params): ApiReply {
    const list = Array.isArray(price_list) ? (price_list as Params[]) : [];
    if (list.length < 1 || list.length > 50) return failed('error_param', 'Wrong parameters');
    const known = new Set(
      this.listedItems()
        .get(String(item_id))
        ?.skus.map(({ skuId }) => skuId),
    );
    if (known.size === 0) return failed('error_item_not_found', 'Item_id is not found.');
    const isGood = ({ model_id, original_price }: Params) =>
      known.has(String(model_id)) && typeof original_price === 'number' && original_price > 0;
    const good = list.filter(isGood);
    good.forEach((each) => this.prices.set(String(each.model_id), String(each.original_price)));
    return ok({
      success_list: good.map(({ model_id, original_price }) => ({ model_id, original_price })),
      failure_list: list
        .filter((each) => !isGood(each))
        .map(({ model_id }) => ({ model_id, failed_reason: 'Wrong model_id.' })),
    });
  }

  /** Not in Shopee's public documentation: see ShopeeAdapter.messageBuyer. */
  private sendMessage({ to_id, message_type, content, behaviour }: Params): ApiReply {
    const { text } = (content ?? {}) as { text?: unknown };
    const isKnown = [...this.orders.values()].some(({ buyerId }) => buyerId === String(to_id));
    if (typeof to_id !== 'number' || message_type !== 'text' || !text || !isKnown) {
      return failed('error_param', 'Wrong parameters');
    }
    if (behaviour === 'refused') return failed('error_permission', "You don't have the permission.");
    this.messages.push({ buyerId: String(to_id), text: String(text) });
    return ok({ message_id: String(this.messages.length), to_id, message_type, content });
  }

  private escrow({ order_sn }: Params): ApiReply {
    const order = this.orders.get(String(order_sn));
    if (!order) return failed('error_not_found', 'Wrong parameters');
    const refunded = this.postedRefunds(order).reduce((sum, { amount }) => sum + Number(amount), 0);
    const amount = order.settledAmount ?? (grossOf(order) * 0.9 - refunded).toFixed(2);
    return ok({ order_sn: order.id, order_income: { escrow_amount: Number(amount) } });
  }
}

const modelOf = ({ skuId, sku, price }: MockSku) => ({
  model_id: idNumber(skuId),
  model_sku: sku,
  price_info: [{ original_price: Number(price) }],
});

const grossOf = ({ items }: MarketOrder) =>
  items.reduce((sum, { price, quantity }) => sum + Number(price) * quantity, 0);

/** An item outside a promotion: its `order_item_id` is the item's id, so two variations share it. */
const shopeeItem = (item: Item) => ({
  item_id: idNumber(item.itemId),
  item_name: item.title,
  item_sku: '',
  model_id: idNumber(item.skuId),
  model_name: item.variation,
  model_sku: item.sku,
  model_quantity_purchased: item.quantity,
  model_original_price: Number(item.price),
  model_discounted_price: Number(item.price),
  promotion_type: '',
  add_on_deal_id: 0,
  order_item_id: idNumber(item.itemId),
  line_item_id: idNumber(item.itemId),
  ...item.extra,
});
