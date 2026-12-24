import { randomInt } from 'node:crypto';
import {
  type ApiReply,
  type ApiRequest,
  type Item,
  type Line,
  type MarketOrder,
  type MarketRefund,
  MarketplaceMock,
  type MarketplaceOptions,
  hmac,
  idNumber,
  isSame,
  largeId,
  parseObject,
} from './marketplace.js';
import type { MockItem } from './listings.js';
import type { Scenarios } from './scenarios.js';

export interface LazadaOptions extends MarketplaceOptions {
  appKey: string;
  appSecret: string;
}

const ITEM_STATUS: Record<string, string> = {
  unpaid: 'unpaid',
  paid: 'pending',
  // Still pending, with a flag that the buyer wants to cancel.
  cancelling: 'pending',
  cancelled: 'canceled',
  completed: 'delivered',
};
const REVERSE_STATUS: Record<string, string> = {
  requested: 'REQUEST_INITIATE',
  refunded: 'REFUND_SUCCESS',
  rejected: 'REFUND_REJECT',
  withdrawn: 'REQUEST_CANCEL',
};
const SIGN_TTL_MS = 7200 * 1000;
const MALAYSIA_MS = 8 * 3600 * 1000;

type Params = Record<string, unknown>;
const ok = (fields: object): ApiReply => ({
  status: 200,
  body: { code: '0', request_id: 'mock', ...fields },
});
const failed = (code: string, message = 'mock error'): ApiReply => ({
  status: 200,
  body: { type: 'ISV', code, message, request_id: 'mock' },
});

/** "2018-02-09T22:44:30+08:00", as in the order list. */
const isoTime = (seconds: number) =>
  `${new Date(seconds * 1000 + MALAYSIA_MS).toISOString().slice(0, 19)}+08:00`;
/** "2014-10-15 18:36:05 +0800", as in a single order. */
const plainTime = (seconds: number) =>
  isoTime(seconds).replace('T', ' ').replace('+08:00', ' +0800');
/** "17 May 2016", as in the finance API. */
const dayText = (seconds: number) =>
  new Date(seconds * 1000 + MALAYSIA_MS).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
const isTime = (value: unknown) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(String(value));

/** The Lazada Open Platform's API (https://open.lazada.com/apps/doc/api), kept in memory. */
export class LazadaMock extends MarketplaceMock {
  constructor(
    products: unknown[],
    protected override readonly options: LazadaOptions,
    scenarios: Scenarios,
  ) {
    super('LAZADA', products, options, scenarios);
  }

  /** The target in `Scenarios` and what answers, by path. */
  private readonly endpoints: Record<string, [string, (params: Params) => ApiReply]> = {
    'GET /orders/get': ['orders', (params) => this.listOrders(params)],
    'GET /order/get': ['orders', (params) => this.orderDetail(params)],
    'GET /order/items/get': ['orders', (params) => this.orderItems(params)],
    'POST /order/digital/delivered': ['fulfil', (params) => this.deliverDigital(params)],
    'GET /im/session/open': ['chat', (params) => this.openSession(params)],
    'POST /im/message/send': ['chat', (params) => this.sendMessage(params)],
    'GET /reverse/getreverseordersforseller': ['refunds', (params) => this.listReverse(params)],
    'GET /order/reverse/return/detail/list': ['refunds', (params) => this.reverseDetail(params)],
    'POST /product/create': ['products', (params) => this.createProduct(params)],
    'GET /product/item/get': ['products', (params) => this.getProduct(params)],
    'GET /products/get': ['products', (params) => this.getProducts(params)],
    'POST /product/update': ['products', (params) => this.updateProduct(params)],
    'POST /product/deactivate': ['products', (params) => this.deactivate(params)],
    'POST /product/price_quantity/update': ['products', (params) => this.updatePrice(params)],
    'GET /finance/transaction/details/get': ['finance', (params) => this.transactions(params)],
  };

  protected respond({ method, path, query, text }: ApiRequest): ApiReply {
    const { appKey, appSecret } = this.options;
    // The API and the token service have one address here.
    const name = path.replace(/^\/rest/, '');
    const isRefresh = name === '/auth/token/refresh';
    const endpoint = this.endpoints[`${method} ${name}`];
    if (!isRefresh && !endpoint) return undefined;

    const params = Object.fromEntries([...query, ...new URLSearchParams(text)]);
    const { sign = '', ...signed } = params;
    const base = Object.keys(signed).sort().map((key) => key + signed[key]);
    if (params.app_key !== appKey) return failed('InvalidAppKey');
    if (params.sign_method !== 'sha256') return failed('InvalidSignMethod');
    if (!(Math.abs(Date.now() - Number(params.timestamp)) <= SIGN_TTL_MS)) {
      return failed('IllegalTimestamp');
    }
    if (!isSame(sign, hmac(appSecret, name + base.join('')).toUpperCase())) {
      return failed('IncompleteSignature');
    }

    const target = isRefresh ? 'token' : endpoint![0];
    const token = params.access_token ?? null;
    const behaviour = this.scenarios.take(`lazada.${target}`);
    if (behaviour === 'fail') return { status: 500, body: 'mock outage' };
    if (behaviour === 'rate_limited') return failed('ApiCallLimit');
    if (behaviour === 'token_expired') this.expire(token);
    if (behaviour === 'refused' && target === 'products') {
      return failed('4110', 'Category attribute This parameter is mandatory');
    }

    let reply: ApiReply;
    if (isRefresh) {
      reply = this.refreshToken(params);
    } else {
      if (!this.isAccessToken(token)) return failed('IllegalAccessToken');
      reply = endpoint![1]({ ...params, behaviour });
    }
    return behaviour === 'timeout_after_accept' ? 'hang' : reply;
  }

  protected newOrderId(): string {
    return String(randomInt(1e14, 2.8e14));
  }

  protected largeOrderId(): string {
    return largeId();
  }

  protected newRefundId(): string {
    return this.newOrderId();
  }

  /** Real pushes name one line each. Here the first stands for all. */
  protected orderPush(order: MarketOrder): object {
    const [line] = linesOf(order);
    return this.push(0, {
      order_status: statusOf(line!),
      trade_order_id: order.id,
      trade_order_line_id: line!.id,
      status_update_time: order.updatedAt,
    });
  }

  protected minimalPush(order: MarketOrder): object {
    return { message_type: 0, data: { trade_order_id: order.id }, timestamp: Date.now() };
  }

  protected refundPush(refund: MarketRefund): object {
    return this.push(10, {
      reverse_order_id: idNumber(refund.id),
      reverse_status: refund.state === 'requested' ? 'REFUND_INIT' : 'REFUND_SUCCESS',
      trade_order_id: idNumber(refund.orderId),
      extraParams: {},
      status_update_time: refund.updatedAt,
    });
  }

  private push(message_type: number, data: object): object {
    return { seller_id: '1001', message_type, data, timestamp: Date.now(), site: 'lazada_my' };
  }

  protected signPush(body: string): string {
    return hmac(this.options.appSecret, this.options.appKey + body);
  }

  protected isTaken(status: number): boolean {
    return status === 200;
  }

  private refreshToken({ refresh_token }: Params): ApiReply {
    const tokens = this.refresh(refresh_token);
    if (!tokens) {
      return failed('IllegalRefreshToken', 'The specified refresh token is invalid or expired');
    }
    return ok({
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      expires_in: tokens.seconds,
      refresh_expires_in: 30 * 24 * 3600,
      country: 'my',
      account_platform: 'seller_center',
    });
  }

  private listOrders(params: Params): ApiReply {
    const { update_after, update_before, sort_by, sort_direction } = params;
    const [limit, offset] = [Number(params.limit), Number(params.offset)];
    if (!isTime(update_after) || !isTime(update_before)) return failed('17', 'Invalid Date Format');
    if (!(limit >= 1 && limit <= 100)) return failed('19', 'Invalid Limit');
    if (!(offset >= 0 && offset <= 5000)) return failed('14', 'Invalid Offset');
    if (sort_by !== 'updated_at' || sort_direction !== 'ASC') return failed('75');
    const from = Date.parse(String(update_after)) / 1000;
    const to = Date.parse(String(update_before)) / 1000;
    const found = [...this.orders.values()]
      .filter(({ updatedAt }) => updatedAt >= from && updatedAt <= to)
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1));
    const page = found.slice(offset, offset + limit);
    return ok({
      data: {
        count: page.length,
        countTotal: found.length,
        orders: page.map((order) => ({
          ...this.lazadaOrder(order),
          created_at: isoTime(order.createdAt),
          updated_at: isoTime(order.updatedAt),
        })),
      },
    });
  }

  private orderDetail({ order_id }: Params): ApiReply {
    const order = this.orders.get(String(order_id));
    return order ? ok({ data: this.lazadaOrder(order) }) : failed('16', 'Invalid Order ID');
  }

  private lazadaOrder(order: MarketOrder) {
    const [firstName = '', ...others] = order.buyerName.split(' ');
    return {
      order_id: idNumber(order.id),
      order_number: idNumber(order.id),
      customer_first_name: firstName,
      customer_last_name: others.join(' '),
      payment_method: 'MIXEDCARD',
      items_count: linesOf(order).length,
      statuses: [...new Set(linesOf(order).map(statusOf))],
      created_at: plainTime(order.createdAt),
      updated_at: plainTime(order.updatedAt),
      ...order.extra,
    };
  }

  /** Lazada doesn't count: two of one SKU are two items. */
  private orderItems({ order_id }: Params): ApiReply {
    const order = this.orders.get(String(order_id));
    if (!order) return failed('16', 'Invalid Order ID');
    return ok({
      data: order.items.flatMap((item) =>
        item.lines.map((line) => ({
          order_item_id: idNumber(line.id),
          order_id: idNumber(order.id),
          name: item.title,
          variation: item.variation,
          buyer_id: order.buyerId ? idNumber(order.buyerId) : null,
          sku: item.sku,
          sku_id: item.skuId,
          status: statusOf(line),
          currency: order.currency,
          item_price: Number(item.price),
          paid_price: Number(item.price),
          voucher_seller: 0,
          voucher_platform: 0,
          voucher_seller_lpi: 0,
          is_digital: item.isDigital ? 1 : 0,
          digital_delivery_info: order.buyerEmail,
          need_cancel_confirm: line.state === 'cancelling',
          is_cancel_pending: false,
          stage_pay_status: '',
          payment_time: order.paidAt ? order.paidAt * 1000 : null,
          created_at: plainTime(order.createdAt),
          updated_at: plainTime(order.updatedAt),
          ...item.extra,
        })),
      ),
    });
  }

  private deliverDigital({ digitalDeliveryReq, behaviour }: Params): ApiReply {
    const { orders } = parseObject(String(digitalDeliveryReq));
    if (!Array.isArray(orders) || orders.length === 0 || orders.length > 20) {
      return ok({ result: { success: false, errorCode: '700019', errorMsg: "order can't be null" } });
    }
    const results = (orders as { order_id: unknown; order_item_list: unknown[] }[]).map((each) => {
      const order = this.orders.get(String(each.order_id));
      const lines = new Map(order && linesOf(order).map((line) => [line.id, line]));
      return {
        order_id: each.order_id,
        order_item_list: each.order_item_list.slice(behaviour === 'missing_result' ? 1 : 0).map((id) => {
          const line = lines.get(String(id));
          if (!line) return { order_item_id: id, item_err_code: '700020', msg: 'not found', retry: false };
          line.state = 'completed';
          this.confirmed.push(line.id);
          return { order_item_id: id, item_err_code: '0', msg: '', retry: false };
        }),
      };
    });
    return ok({ result: { success: true, data: { orders: results } } });
  }

  private openSession({ order_id, behaviour }: Params): ApiReply {
    const order = this.orders.get(String(order_id));
    if (!order) return failed('16', 'Invalid Order ID');
    if (behaviour === 'refused') return failed('-22', 'order out of day limit: 30');
    return ok({ session_id: `100_2_${order.buyerId}_1_103` });
  }

  private sendMessage({ session_id, template_id, txt }: Params): ApiReply {
    const buyerId = /^100_2_(\d*)_1_103$/.exec(String(session_id))?.[1];
    if (buyerId === undefined || template_id !== '1' || !txt) {
      return ok({ success: 'false', err_code: '1', err_message: 'mock error' });
    }
    this.messages.push({ buyerId, text: String(txt) });
    const data = { message_id: String(this.messages.length), template_id: '1' };
    return ok({ success: 'true', err_code: '0', err_message: 'SUCCESS', data });
  }

  private listReverse(params: Params): ApiReply {
    const from = Number(params.ReverseOrderLineModifiedTimeRangeStart) / 1000;
    const to = Number(params.ReverseOrderLineModifiedTimeRangeEnd) / 1000;
    const [page, size] = [Number(params.page_no), Number(params.page_size)];
    if (!(from < to) || !(page >= 1) || !(size >= 1 && size <= 100)) return failed('105');
    const found = [...this.refunds.values()].filter(
      ({ updatedAt }) => updatedAt >= from && updatedAt <= to,
    );
    const items = found
      .slice((page - 1) * size, page * size)
      .map(({ id, orderId }) => ({ reverse_order_id: idNumber(id), trade_order_id: idNumber(orderId) }));
    return ok({
      result: { success: true, total: found.length, page_no: page, page_size: size, items },
    });
  }

  private reverseDetail({ reverse_order_id }: Params): ApiReply {
    const refund = this.refunds.get(String(reverse_order_id));
    if (!refund) return failed('106', 'ROC internal error');
    const item = this.orders.get(refund.orderId)!.items.find(({ sku }) => sku === refund.sku)!;
    const lines = item.lines.slice(0, refund.quantity);
    // In sen.
    const each = Math.round((Number(refund.amount) * 100) / lines.length);
    return ok({
      data: {
        reverse_order_id: idNumber(refund.id),
        trade_order_id: idNumber(refund.orderId),
        request_type: 'ONLY_REFUND',
        reverseOrderLineDTOList: lines.map((line, index) => ({
          reverse_order_line_id: Number(refund.id) + index + 1,
          trade_order_line_id: idNumber(line.id),
          reverse_status: REVERSE_STATUS[refund.state] ?? refund.state,
          refund_amount: each,
          item_unit_price: Math.round(Number(item.price) * 100),
          seller_sku_id: item.sku,
        })),
      },
    });
  }

  private createProduct({ payload, behaviour }: Params): ApiReply {
    const { Request: request } = parseObject(String(payload));
    const product = (request as Params | undefined)?.Product as Params | undefined;
    const skus = (product?.Skus as { Sku?: Params[] } | undefined)?.Sku;
    if (!product || !Array.isArray(skus) || skus.length === 0) return failed('4108');
    const isUsed = this.listed();
    if (skus.some(({ SellerSku }) => isUsed.has(String(SellerSku)))) {
      return failed('4105', 'BIZ_CHECK_SELLER_SKU_DUPLICATE');
    }
    const id = String(randomInt(1e9, 1e10));
    const { name, description } = (product.Attributes ?? {}) as Params;
    const item: MockItem = {
      id,
      title: String(name),
      description: String(description),
      itemSku: '',
      onSale: true,
      isHidden: this.isLookupLate,
      isPublished: true,
      skus: skus.map(({ SellerSku, saleProp, price }) => ({
        itemId: id,
        skuId: String(randomInt(1e9, 1e10)),
        sku: String(SellerSku),
        title: String(name),
        variation: Object.values((saleProp ?? {}) as Params).join(', '),
        price: String(price),
      })),
    };
    this.listedItems().set(id, item);
    const sku_list = item.skus.map(({ sku, skuId }) => ({
      seller_sku: sku,
      shop_sku: `${id}_MY`,
      sku_id: idNumber(skuId),
    }));
    return ok({
      data: {
        item_id: idNumber(id),
        sku_list: behaviour === 'missing_sku' ? sku_list.slice(1) : sku_list,
      },
    });
  }

  private getProducts({ filter, sku_seller_list, limit }: Params): ApiReply {
    const { list } = parseObject(`{"list":${String(sku_seller_list || '[]')}}`);
    if (filter !== 'all') return failed('36', 'Invalid status filter');
    if (!(Number(limit) >= 1 && Number(limit) <= 50)) return failed('19', 'Invalid Limit');
    if (!Array.isArray(list) || list.length > 100) return failed('70');
    const found = this.shownItems().filter(({ skus }) =>
      skus.some(({ sku }) => list.includes(sku)),
    );
    if (found.length === 0) return ok({ data: {} });
    return ok({ data: { total_products: found.length, products: found.map(productOf) } });
  }

  private getProduct({ item_id }: Params): ApiReply {
    const item = this.listedItems().get(String(item_id));
    return item ? ok({ data: productOf(item) }) : failed('208', 'Item not exist');
  }

  private updateProduct({ payload }: Params): ApiReply {
    const { Request: request } = parseObject(String(payload));
    const product = (request as Params | undefined)?.Product as Params | undefined;
    const item = this.listedItems().get(String(product?.ItemId));
    if (!item) return failed('208', 'Item not exist');
    const { name } = (product?.Attributes ?? {}) as Params;
    if (name) item.title = String(name);
    return ok({ data: { item_status: 'Active' } });
  }

  private deactivate({ apiRequestBody }: Params): ApiReply {
    const id = /<ItemId>([^<]+)<\/ItemId>/.exec(String(apiRequestBody))?.[1];
    if (!id) return failed('E0001', 'Parameter ItemId is mandatory');
    const item = this.listedItems().get(id);
    if (!item) return failed('E0002', 'Product not exists');
    if (!item.onSale) return failed('E0004', 'Product Status not online');
    item.onSale = false;
    delete item.status;
    return ok({ data: {} });
  }

  private updatePrice({ payload }: Params): ApiReply {
    const skus = String(payload).match(/<Sku>.*?<\/Sku>/gs) ?? [];
    const field = (xml: string, name: string) =>
      new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? '';
    if (skus.length < 1 || skus.length > 50) return failed('5', 'Invalid Request Format');
    const known = [...this.listed().values()];
    const isKnown = (xml: string) =>
      known.some(
        ({ itemId, skuId }) => itemId === field(xml, 'ItemId') && skuId === field(xml, 'SkuId'),
      ) && Number(field(xml, 'Price')) > 0;
    if (!skus.every(isKnown)) return failed('501', 'Update product failed');
    skus.forEach((xml) => this.prices.set(field(xml, 'SkuId'), field(xml, 'Price')));
    return ok({ data: {} });
  }

  private transactions(params: Params): ApiReply {
    const [from, to] = [Date.parse(String(params.start_time)), Date.parse(String(params.end_time))];
    if (!(to - from <= 180 * 24 * 3600 * 1000)) return failed('1000012');
    const order = this.orders.get(String(params.trade_order_id));
    const [limit, offset] = [Number(params.limit), Number(params.offset)];
    const isInRange = ({ transaction_date }: { transaction_date: string }) => {
      const day = Date.parse(`${transaction_date} UTC`);
      return from <= day && day <= to;
    };
    const all = order ? this.transactionsOf(order).filter(isInRange) : [];
    return ok({ data: all.slice(offset, offset + limit) });
  }

  private transactionsOf(order: MarketOrder) {
    const about = ({ id, state }: Line) => ({
      order_no: order.id,
      orderItem_no: id,
      transaction_date: dayText(order.updatedAt),
      paid_status: state === 'completed' ? 'Yes' : 'No',
      transaction_type: 'Orders-Sales',
    });
    if (order.settledAmount !== undefined) {
      const total = { transaction_number: `${order.id}-0`, fee_name: 'Order Total' };
      return [{ ...about({ id: '', state: order.state }), ...total, amount: order.settledAmount }];
    }
    const sales = order.items.flatMap((item) =>
      item.lines.flatMap((line) => {
        const common = about(line);
        const fee = `-${(Math.round(Number(item.price) * 10) / 100).toFixed(2)}`;
        return [
          { ...common, transaction_number: `${line.id}-1`, fee_name: 'Item Price Credit', amount: item.price },
          { ...common, transaction_number: `${line.id}-2`, fee_name: 'Commission', amount: fee },
        ];
      }),
    );
    const refunds = this.postedRefunds(order).map(({ id, sku, amount, updatedAt }) => ({
      ...about(order.items.find((item) => item.sku === sku)!.lines[0]!),
      transaction_date: dayText(updatedAt),
      transaction_number: `${id}-1`,
      fee_name: 'Reversal Item Price',
      amount: `-${amount}`,
    }));
    return [...sales, ...refunds];
  }
}

const productOf = ({ id, title, onSale, status, skus }: MockItem) => ({
  item_id: idNumber(id),
  status: status ?? (onSale ? 'Active' : 'InActive'),
  attributes: { name: title },
  skus: skus.map(({ sku, skuId }) => ({
    SellerSku: sku,
    SkuId: idNumber(skuId),
    Status: onSale ? 'active' : 'inactive',
  })),
});

const linesOf = ({ items }: { items: Item[] }): Line[] => items.flatMap((item) => item.lines);
const statusOf = ({ state }: Line): string => ITEM_STATUS[state] ?? state;
