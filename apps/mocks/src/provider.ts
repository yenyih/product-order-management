import { randomBytes, randomInt } from 'node:crypto';
import { type Decimal, fromWireNumber, money } from '@esim/domain';
import { signProvider } from '@esim/domain/signature';
import type { Scenarios } from './scenarios.js';

export interface ProviderOptions {
  accountId: string;
  /** Checks token requests and signs webhooks. */
  secret: string;
  /** Without it, no webhooks are sent. */
  webhookUrl?: string;
  /** How long after `order/create` the eSIM is issued. */
  webhookDelayMs: number;
  /** Between the pushes of an order created event, which go on for 2 hours. */
  webhookRetryMs: number;
  /** Before each further push of a profile or order status event. */
  eventRetryDelaysMs: number[];
  tokenTtlSeconds: number;
  balanceUsd: string;
  /** The rows of the product list. */
  products: CatalogueRow[];
}

export interface CatalogueRow {
  productCode: string;
  productName: string;
  productType: string;
  netPrice: number;
  usagePeriod: number;
  validityPeriod: number;
  activeType: string;
  dataTotal?: number;
}

interface Order {
  orderNo: string;
  channelOrderNo: string;
  idempotencyKey: string;
  product: CatalogueRow;
  orderStatus: string;
  profileStatus: string;
  profileState: string;
  createdTime: string;
  latestActivationTime: string;
  usedMb: number;
  iccid?: string;
  imsi?: string;
  qrCode?: string;
  activatedStartTime?: string;
  activatedEndTime?: string;
  installTime?: string;
  updateTime?: string;
}

export interface Reply {
  code: string;
  msg: string;
  subCode: string;
  subMsg: string;
  data: unknown;
}

interface WebhookEvent {
  code: string;
  data: object;
}

export type StatusChange = 'installed' | 'activated' | 'used_up';

const SUCCESS_BODY = '{"code":"0000","msg":"success"}';
const WEBHOOK_TIMEOUT_MS = 10_000;
const CREATE_RETRY_FOR_MS = 2 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const INSTALL_DEVICE = 'iPhone 16 Pro';
/** Public codes are sent as `code`; any other code is wrapped in 5000 as `subCode`. */
const PUBLIC_CODES = ['1003', '1004', '2000', '2001', '2003', '2004', '0429', '5000'];

const ok = (data: unknown): Reply => ({
  code: '0000',
  msg: 'success',
  subCode: '',
  subMsg: '',
  data,
});

const error = (code: string): Reply => ({
  code,
  msg: 'mock error',
  subCode: '',
  subMsg: '',
  data: {},
});

const businessError = (subCode: string): Reply => ({
  ...error('5000'),
  subCode,
  subMsg: 'mock business error',
});

/** The reply that `fail:<code>` asks for. Under public code 5000, it means "still processing". */
const failure = (code: string): Reply => {
  if (code === '5000') return businessError(code);
  return PUBLIC_CODES.includes(code) ? error(code) : businessError(code);
};

const utc = (time = Date.now()) => new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value !== '' && value.length <= max;

/** The provider's API (docs/provider-api.md), kept in memory. */
export class ProviderMock {
  private tokens = new Map<string, number>();
  private orders = new Map<string, Order>();
  private balance: Decimal;
  private readonly timers = new Set<NodeJS.Timeout>();
  private running = new AbortController();
  /** Keeps ids unique across restarts and resets, as the client's database outlives both. */
  private readonly instance = String(randomInt(1e9)).padStart(9, '0');
  private issuedCount = 0;
  private answered: { channelOrderNo: string | null; status: number | null; isTaken: boolean }[] = [];

  constructor(
    private readonly options: ProviderOptions,
    private readonly scenarios: Scenarios,
  ) {
    this.balance = money(options.balanceUsd);
  }

  /** Returns 'hang' when the caller must get no reply. */
  async call(
    path: string,
    body: Record<string, unknown>,
    authorization = '',
  ): Promise<Reply | 'hang' | undefined> {
    if (!Object.hasOwn(this.endpoints, path)) return undefined;
    const [target, handle] = this.endpoints[path]!;
    const token = authorization.replace(/^Bearer /, '');
    if (target !== 'token') {
      const expiresAt = this.tokens.get(token);
      if (expiresAt === undefined) return error('2004');
      if (expiresAt <= Date.now()) return error('2003');
    }

    const behaviour = this.scenarios.take(target);
    if (behaviour === 'rate_limited') return error('0429');
    if (behaviour === 'token_expired') {
      if (this.tokens.has(token)) this.tokens.set(token, 0);
      return error('2003');
    }
    if (behaviour.startsWith('fail:')) return failure(behaviour.slice('fail:'.length));
    const reply = await handle(body, behaviour);
    return behaviour === 'timeout_after_accept' ? 'hang' : reply;
  }

  private readonly endpoints: Record<
    string,
    [string, (body: Record<string, unknown>, behaviour: string) => Reply | Promise<Reply>]
  > = {
    'oauth/token': ['token', (body) => this.issueToken(body)],
    'eSIMApi/v2/products/list': ['products', (body) => this.listProducts(body)],
    'eSIMApi/v2/order/create': ['create', (body, behaviour) => this.create(body, behaviour)],
    'eSIMApi/v2/order/orders': ['orders', (body) => this.findOrders(body)],
    'eSIMApi/v2/order/usage': ['usage', (body) => this.usage(body)],
    'eSIMApi/v2/iccid/profile': ['profile', (body) => this.profile(body)],
    'eSIMApi/v2/order/terminate': ['terminate', (body) => this.terminate(body)],
    'eSIMApi/v2/account/balance': ['balance', () => this.accountBalance()],
  };

  /** Every webhook sent, oldest first, and how it was answered: null without an answer. */
  webhooks() {
    return this.answered;
  }

  list() {
    return [...this.orders.values()].map(({ product, ...order }) => ({
      ...order,
      productCode: product.productCode,
    }));
  }

  /** Returns why the change can't be made, if it can't. */
  changeStatus(orderNo: unknown, status: unknown): string | undefined {
    const order = [...this.orders.values()].find((each) => each.orderNo === orderNo);
    if (!order) return 'unknown orderNo';
    if (!order.iccid) return 'the eSIM is not issued yet';
    if (status !== 'installed' && status !== 'activated' && status !== 'used_up') {
      return 'status must be installed, activated or used_up';
    }
    this.apply(order, status);
  }

  reset(): void {
    this.running.abort();
    this.running = new AbortController();
    this.timers.forEach(clearTimeout);
    this.timers.clear();
    this.tokens.clear();
    this.orders.clear();
    this.answered = [];
    this.balance = money(this.options.balanceUsd);
  }

  private issueToken({ accountId, secret }: Record<string, unknown>): Reply {
    if (accountId !== this.options.accountId || secret !== this.options.secret) {
      return error('2001');
    }
    const accessToken = randomBytes(16).toString('hex');
    const expires = this.options.tokenTtlSeconds;
    this.tokens.set(accessToken, Date.now() + expires * 1000);
    return ok({ accessToken, expires });
  }

  private listProducts({ pageNum, pageSize }: Record<string, unknown>): Reply {
    const page = Number(pageNum);
    const size = Number(pageSize);
    if (!Number.isInteger(page) || !Number.isInteger(size) || page < 1 || size < 1 || size > 100) {
      return error('1004');
    }
    const { products } = this.options;
    return ok({ total: products.length, list: products.slice((page - 1) * size, page * size) });
  }

  private async create(body: Record<string, unknown>, behaviour: string): Promise<Reply> {
    const { productCode, channelOrderNo, idempotencyKey } = body;
    if (!isText(productCode, 200) || !isText(channelOrderNo, 100) || !isText(idempotencyKey, 64)) {
      return error('1003');
    }
    const sold = this.orders.get(idempotencyKey);
    if (sold) {
      // The same key may only repeat the same request.
      return sold.product.productCode === productCode && sold.channelOrderNo === channelOrderNo
        ? ok({ orderNo: sold.orderNo })
        : error('1003');
    }
    const product = this.options.products.find((each) => each.productCode === productCode);
    if (!product) return businessError('4001');
    const price = fromWireNumber(product.netPrice);
    if (this.balance.lessThan(price)) return businessError('4010');
    this.balance = this.balance.minus(price);

    const order: Order = {
      orderNo: `PVMOCK${this.instance}${this.nextNumber()}`,
      channelOrderNo,
      idempotencyKey,
      product,
      orderStatus: 'NOTACTIVE',
      profileStatus: 'ungenerated',
      profileState: 'Released',
      createdTime: utc(),
      latestActivationTime: utc(Date.now() + product.validityPeriod * DAY_MS),
      usedMb: 0,
    };
    this.orders.set(idempotencyKey, order);
    if (behaviour === 'webhook_before_response') await this.issue(order, behaviour);
    else this.later(this.options.webhookDelayMs, () => this.issue(order, behaviour));
    return ok({ orderNo: order.orderNo });
  }

  private nextNumber(): string {
    return String(++this.issuedCount).padStart(6, '0');
  }

  /** Gives the order its eSIM, and tells the client. Resolves after the first push. */
  private async issue(order: Order, behaviour: string): Promise<void> {
    if (behaviour.startsWith('issue_fail:')) {
      return this.failIssue(order, behaviour.slice('issue_fail:'.length));
    }
    const number = order.orderNo.slice(-6);
    order.iccid = `8999${this.instance}${number}`;
    order.imsi = `99999${this.instance.slice(0, 4)}${number}`;
    order.qrCode = `LPA:1$rsp.mock.invalid$${randomBytes(16).toString('hex').toUpperCase()}`;
    order.profileStatus = 'nodownload';
    order.updateTime = utc();
    if (behaviour === 'no_webhook') return;
    await this.tellIssued(order, behaviour === 'duplicate_webhook' ? 2 : 1);
  }

  /** Sends the webhook of an issued order once more. Returns what is wrong, if anything. */
  repeatWebhook(channelOrderNo: unknown): string | undefined {
    const order = [...this.orders.values()].find((each) => each.channelOrderNo === channelOrderNo);
    if (!order?.iccid) return 'no issued order has this channelOrderNo';
    void this.tellIssued(order, 1);
  }

  private async tellIssued(order: Order, times: 1 | 2): Promise<void> {
    const { orderNo, channelOrderNo, iccid, qrCode, imsi, latestActivationTime } = order;
    const data = createdEvent(order, {
      orderNo,
      channelOrderNo,
      iccid,
      qrCode,
      imsi,
      msisdn: `99${orderNo.slice(-6)}`,
      latestActivationTime,
    });
    await this.pushCreated(data, '0000', times);
  }

  /** The provider couldn't issue the eSIM: nothing is sold, so nothing is charged. */
  private async failIssue(order: Order, code: string): Promise<void> {
    order.profileStatus = 'failed';
    this.balance = this.balance.plus(fromWireNumber(order.product.netPrice));
    const { orderNo, channelOrderNo } = order;
    await this.pushCreated(createdEvent(order, { orderNo, channelOrderNo }), code, 1);
  }

  private async pushCreated(data: object, code: string, times: 1 | 2): Promise<void> {
    // Taken once, so a reset during the first push also stops the second.
    const { signal } = this.running;
    const deadline = Date.now() + CREATE_RETRY_FOR_MS;
    const retry = () => (Date.now() < deadline ? this.options.webhookRetryMs : undefined);
    await this.push({ code, data }, retry, signal);
    if (times === 2) await this.push({ code, data }, retry, signal);
  }

  private apply(order: Order, status: StatusChange): void {
    const now = utc();
    order.updateTime = now;
    if (status !== 'used_up') {
      order.installTime ??= now;
      order.profileState = status === 'installed' ? 'Installed' : 'Enabled';
      order.profileStatus = status === 'installed' ? 'downloaded' : 'activated';
      this.sendProfileEvent(order);
    }
    if (status === 'installed') return;

    const total = totalMb(order.product);
    if (status === 'activated') {
      order.activatedStartTime ??= now;
      order.activatedEndTime ??= utc(Date.now() + order.product.usagePeriod * DAY_MS);
      order.usedMb = Math.min(100, total ?? 100);
      this.setOrderStatus(order, 'INUSE');
    } else {
      order.usedMb = total ?? 1024;
      this.setOrderStatus(order, 'USED');
    }
  }

  private sendProfileEvent(order: Order): void {
    this.sendStatusEvent(4, {
      ...this.profileOf(order),
      eid: undefined,
      imsi: undefined,
      iccidOrderList: [order.orderNo],
    });
  }

  private setOrderStatus(order: Order, orderStatus: string): void {
    order.orderStatus = orderStatus;
    const { orderNo, channelOrderNo, iccid } = order;
    this.sendStatusEvent(5, {
      orderNo,
      channelOrderNo,
      iccid,
      orderStatus,
      statusChangeTime: utc(),
    });
  }

  private sendStatusEvent(eventType: 4 | 5, change: object): void {
    const event = { code: '0000', data: { eventType, businessType: 'ESIM', data: [change] } };
    const delays = [...this.options.eventRetryDelaysMs];
    void this.push(event, () => delays.shift(), this.running.signal);
  }

  private signed({ code, data }: WebhookEvent): string {
    const msg = code === '0000' ? 'success' : 'mock error';
    const body = { code, msg, timestamp: utc(), data };
    return JSON.stringify({ ...body, sign: signProvider(body, this.options.secret) });
  }

  /** Pushes until the exact success body comes back, or `nextDelay` gives up. */
  private async push(
    event: WebhookEvent,
    nextDelay: () => number | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const { webhookUrl } = this.options;
    if (!webhookUrl || signal.aborted) return;
    const { orderInfo } = event.data as { orderInfo?: { channelOrderNo?: string } };
    const note = (status: number | null, isTaken: boolean) => {
      const channelOrderNo = orderInfo?.channelOrderNo ?? null;
      if (!signal.aborted) this.answered.push({ channelOrderNo, status, isTaken });
      return isTaken;
    };
    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8' },
        // Stamped and signed for this push, as repeats and retries differ in both.
        body: this.signed(event),
        signal: AbortSignal.any([signal, AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)]),
      });
      const text = await response.text();
      if (note(response.status, response.ok && text === SUCCESS_BODY)) return;
    } catch {
      note(null, false);
      // Not reachable or too slow: retried like any other failure.
    }
    const delay = signal.aborted ? undefined : nextDelay();
    if (delay !== undefined) this.later(delay, () => this.push(event, nextDelay, signal));
  }

  private later(ms: number, run: () => Promise<void>): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void run();
    }, ms);
    this.timers.add(timer);
  }

  private findOrders({ orderNo, iccid, channelOrderNo }: Record<string, unknown>): Reply {
    if (!orderNo && !iccid && !channelOrderNo) return businessError('5032');
    const list = [...this.orders.values()]
      .filter(
        (order) =>
          (!orderNo || order.orderNo === orderNo) &&
          (!iccid || order.iccid === iccid) &&
          (!channelOrderNo || order.channelOrderNo === channelOrderNo),
      )
      .map((order) => ({
        orderNo: order.orderNo,
        channelOrderNo: order.channelOrderNo,
        productCode: order.product.productCode,
        productName: order.product.productName,
        orderType: orderType(order.product),
        orderStatus: order.orderStatus,
        profileStatus: order.profileStatus,
        activatedStartTime: order.activatedStartTime,
        activatedEndTime: order.activatedEndTime,
        latestActivationTime: order.latestActivationTime,
        createdTime: order.createdTime,
        qrCode: order.qrCode,
        cardInfo: order.iccid ? { iccid: order.iccid, imsi: order.imsi } : undefined,
      }));
    return ok({ list });
  }

  private usage({ orderNo }: Record<string, unknown>): Reply {
    const order = [...this.orders.values()].find((each) => each.orderNo === orderNo);
    if (!order) return businessError('5002');
    const total = totalMb(order.product);
    return ok({
      ...(total !== undefined && {
        dataTotal: String(total),
        dataResidual: String(total - order.usedMb),
      }),
      dataUsage: String(order.usedMb),
      refuelingTotal: '0',
      qtaconsumption: String(order.usedMb),
    });
  }

  private profile({ iccid }: Record<string, unknown>): Reply {
    const order = [...this.orders.values()].find((each) => each.iccid && each.iccid === iccid);
    return order ? ok(this.profileOf(order)) : error('1003');
  }

  private profileOf(order: Order) {
    const installed = order.installTime !== undefined;
    return {
      iccid: order.iccid,
      eid: `8999${this.instance}`.padEnd(32, '0'),
      imsi: order.imsi,
      state: order.profileState,
      installDevice: installed ? INSTALL_DEVICE : undefined,
      installCount: installed ? '1' : '0',
      installTime: order.installTime,
      updateTime: order.updateTime,
    };
  }

  private terminate({ orderNo, iccid }: Record<string, unknown>): Reply {
    const order = [...this.orders.values()].find((each) => each.orderNo === orderNo);
    if (!order || !iccid || order.iccid !== iccid) return businessError('5001');
    // Stands in for the card type, which the catalogue doesn't give.
    if (!order.product.productCode.includes('-K7-')) return businessError('6001');
    if (order.orderStatus !== 'INUSE' && order.orderStatus !== 'USED') return businessError('5003');
    this.setOrderStatus(order, 'TERMINATION');
    return ok({});
  }

  private accountBalance(): Reply {
    return ok({
      currency: 'USD',
      settlementType: 'CASH',
      accountList: [{ type: 'BASIC', status: 'ENABLE', balance: this.balance.toFixed(2) }],
    });
  }
}

/** The data of an order created event (provider-api.md 7.2). */
const createdEvent = (order: Order, orderInfo: object) => ({
  eventType: 1,
  businessType: 'ESIM',
  idempotencyKey: order.idempotencyKey,
  orderInfo: { ...orderInfo, createdTime: order.createdTime, orderType: orderType(order.product) },
});

/** Only data plans have a total for the whole period. */
const totalMb = ({ productType, dataTotal }: CatalogueRow) =>
  productType === 'DATA_PACK' && dataTotal !== undefined ? dataTotal * 1024 : undefined;

const orderType = ({ productType, activeType }: CatalogueRow) => {
  const automatic = activeType === 'AUTO_ACTIVATE';
  if (productType === 'DAILY_PACK') return automatic ? 'DAILY' : 'DAYPASS';
  return automatic ? 'MULTIPLEMONTHS_AUTO' : 'MULTIPLEMONTHS';
};
