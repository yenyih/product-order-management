import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  itemsOf,
  type Marketplace,
  type MockItem,
  type MockSku,
  PREFIX,
  seededSkus,
} from './listings.js';
import type { Scenarios } from './scenarios.js';

export interface MarketplaceOptions {
  /** Where pushes go. Without it, none are sent. */
  pushUrl?: string;
  /** Before each further try of a push that wasn't taken. */
  pushRetryDelaysMs: number[];
  accessTokenTtlSeconds: number;
  /** The refresh token of the seller's first authorisation. */
  refreshToken: string;
  /** Finished orders of the past, which the API's seed adds to its database too. */
  sampleOrders?: SampleOrder[];
}

/** As in data/sample-orders.json. The API's seed reads more of it (apps/api/src/sample-orders.ts). */
export interface SampleOrder {
  channel: string;
  id: string;
  daysAgo: number;
  productCode: string;
  quantity: number;
  refund?: { id: string; daysAgo: number; units: number; buyerMyr?: string };
}

export interface Line {
  /** One per unit. Only Lazada shows them. */
  id: string;
  state: string;
}

export interface Item extends MockSku {
  quantity: number;
  lines: Line[];
  isDigital: boolean;
  /** Anything else the marketplace should say about the item. */
  extra: Record<string, unknown>;
}

export interface MarketOrder {
  id: string;
  /** `unpaid`, `paid`, `cancelling`, `cancelled`, `completed`, or the marketplace's own word. */
  state: string;
  currency: string;
  /** Digits, or '' if the marketplace hides it. */
  buyerId: string;
  buyerName: string;
  buyerEmail: string;
  createdAt: number;
  updatedAt: number;
  paidAt?: number;
  items: Item[];
  /** What it pays for the order, if a control call has set that. */
  settledAmount?: string;
  /** False while its refunds are paid, but not in what it pays yet. */
  postsRefunds: boolean;
  /** Anything else the marketplace should say about the order. */
  extra: Record<string, unknown>;
}

export interface MarketRefund {
  id: string;
  orderId: string;
  /** `requested`, `refunded`, `rejected`, `withdrawn`, or the marketplace's own word. */
  state: string;
  sku: string;
  quantity: number;
  amount: string;
  updatedAt: number;
}

export interface ApiRequest {
  method: string;
  /** Without the marketplace's own prefix or the query. */
  path: string;
  query: URLSearchParams;
  text: string;
}
export type ApiReply = { status: number; body: unknown } | 'hang' | undefined;

/** The control calls answer with this. */
export type ControlReply = { error: string } | Record<string, unknown>;

const PUSH_TIMEOUT_MS = 10_000;
/** Shows that a mock issued a token. Not a secret: the mock guards nothing. */
const TOKEN_KEY = 'mock-token-key';

const now = () => Math.floor(Date.now() / 1000);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Part of JavaScript since Node 21, but not yet of TypeScript's own types.
const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => unknown };

/** An id as the marketplace writes it: a number, whatever its size. The seed's made-up ones are text. */
export const idNumber = (id: string) => (/^\d+$/.test(id) ? rawJSON(id) : id);

/** Whole numbers that JavaScript can't hold stay text, with all their digits. */
const keepDigits = (_: string, value: unknown, context?: { source?: string }) =>
  typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
    ? context!.source
    : value;

/** Odd and above 2^53, so that a JavaScript number can't hold it. */
export const largeId = () => String(2n ** 53n + 2n * BigInt(randomInt(1e9)) + 1n);

export function parseObject(text: string): Record<string, unknown> {
  try {
    const json: unknown = JSON.parse(text || '{}', keepDigits);
    return isObject(json) ? json : {};
  } catch {
    return {};
  }
}

export const hmac = (key: string, base: string) =>
  createHmac('sha256', key).update(base, 'utf8').digest('hex');

export function isSame(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** What the mocks of both marketplaces share: orders, refunds, tokens, pushes and controls. */
export abstract class MarketplaceMock {
  protected orders = new Map<string, MarketOrder>();
  protected refunds = new Map<string, MarketRefund>();
  /** By item id, then SKU id. */
  protected prices = new Map<string, string>();
  protected confirmed: string[] = [];
  /** Chat messages passed on to buyers, oldest first. */
  protected messages: { buyerId: string; text: string }[] = [];
  /** The paths called, oldest first. */
  private calls: string[] = [];
  private usedRefreshTokens = new Set<string>();
  private refusedAccessTokens = new Set<string>();
  /** The seed's. Kept, as the provider's catalogue may change later. */
  private seeded?: MockSku[];
  private items?: Map<string, MockItem>;
  /** Whether searches don't show new items yet. */
  protected isLookupLate = false;
  private readonly timers = new Set<NodeJS.Timeout>();
  private running = new AbortController();
  /** With the id of the order or refund that each named. `status` is null without an answer. */
  private pushes: { id: string; status: number | null; body: string }[] = [];

  constructor(
    private readonly marketplace: Marketplace,
    private readonly products: unknown[],
    protected readonly options: MarketplaceOptions,
    protected readonly scenarios: Scenarios,
  ) {
    this.addSamples();
  }

  protected abstract newOrderId(): string;
  /** For `large_ids`. */
  protected abstract largeOrderId(): string;
  protected abstract newRefundId(): string;
  protected abstract respond(request: ApiRequest): ApiReply;
  /** What a push says, and the signature over exactly that text. */
  protected abstract orderPush(order: MarketOrder): object;
  protected abstract refundPush(refund: MarketRefund, order: MarketOrder): object;
  protected abstract signPush(body: string): string;
  /** The same push with only the fields that name its order. */
  protected abstract minimalPush(order: MarketOrder): object;
  /** Whether the marketplace takes this answer to a push as success. */
  protected abstract isTaken(status: number, body: string): boolean;

  call(request: ApiRequest): ApiReply {
    this.calls.push(request.path);
    return this.respond(request);
  }

  /**
   * `create`, `change`, `refund`, `settlement`, `push`, `empty`, `late_lookup` or `item`, as posted
   * to the mock's control address.
   */
  control(action: string, body: Record<string, unknown>): ControlReply | undefined {
    switch (action) {
      case 'create':
        return this.create(body);
      case 'change':
        return this.change(body);
      case 'refund':
        return this.refund(body);
      case 'settlement':
        return this.settle(body);
      case 'push':
        return this.pushAgain(body);
      case 'empty':
        // As a new shop: without the seed's items.
        this.items = new Map();
        return {};
      case 'late_lookup':
        // Items made from now on are left out of searches, until this is called with `late: false`.
        this.isLookupLate = body.late !== false;
        if (!this.isLookupLate) this.listedItems().forEach((item) => (item.isHidden = false));
        return {};
      case 'item':
        return this.changeItem(body);
    }
  }

  state() {
    return {
      orders: [...this.orders.values()],
      refunds: [...this.refunds.values()],
      calls: this.calls,
      pushes: this.pushes,
      prices: Object.fromEntries(this.prices),
      published: Object.fromEntries(
        [...this.listedItems()].filter(([, { isPublished }]) => isPublished),
      ),
      items: Object.fromEntries(
        [...this.listedItems()].map(([id, { title, onSale }]) => [id, { title, onSale }]),
      ),
      confirmed: this.confirmed,
      messages: this.messages,
      listings: [...this.listed().values()],
    };
  }

  reset(): void {
    this.running.abort();
    this.running = new AbortController();
    this.timers.forEach(clearTimeout);
    this.timers.clear();
    this.orders.clear();
    this.refunds.clear();
    this.prices.clear();
    this.items = undefined;
    this.isLookupLate = false;
    this.confirmed = [];
    this.messages = [];
    this.calls = [];
    this.pushes = [];
    this.usedRefreshTokens.clear();
    this.refusedAccessTokens.clear();
    this.addSamples();
  }

  /** Without pushes, as they were seen long ago. */
  private addSamples(): void {
    const ago = (days: number) => now() - days * 24 * 3600;
    const own = (this.options.sampleOrders ?? []).filter((each) => each.channel === this.marketplace);
    for (const { id, daysAgo, productCode, quantity, refund } of own) {
      const sku = this.listed().get(`${PREFIX[this.marketplace]}-${productCode}`)!;
      const at = ago(daysAgo);
      const lines = Array.from({ length: quantity }, (_, index) => ({
        id: `${id}${index + 1}`,
        state: 'completed',
      }));
      this.orders.set(id, {
        id,
        state: 'completed',
        currency: 'MYR',
        buyerId: '',
        buyerName: 'Sample Buyer',
        buyerEmail: '',
        createdAt: at,
        updatedAt: at,
        paidAt: at,
        items: [{ ...sku, quantity, lines, isDigital: true, extra: {} }],
        postsRefunds: true,
        extra: {},
      });
      if (!refund) continue;
      this.refunds.set(refund.id, {
        id: refund.id,
        orderId: id,
        state: 'refunded',
        sku: sku.sku,
        quantity: refund.units,
        amount: refund.buyerMyr ?? (Number(sku.price) * refund.units).toFixed(2),
        updatedAt: ago(refund.daysAgo),
      });
    }
  }

  protected listed(): Map<string, MockSku> {
    return new Map(
      [...this.listedItems().values()].flatMap(({ skus }) => skus.map((each) => [each.sku, each])),
    );
  }

  /** The seed's items and those made by a call, by id. */
  protected listedItems(): Map<string, MockItem> {
    this.seeded ??= [...seededSkus(this.marketplace, this.products).values()];
    return (this.items ??= itemsOf(this.seeded));
  }

  /** Those that a search shows. */
  protected shownItems(): MockItem[] {
    return [...this.listedItems().values()].filter(({ isHidden }) => !isHidden);
  }

  /** As if someone did it by hand: a new status, other SKUs, a second item like it, or deleting it. */
  private changeItem({ id, status, skus, copy, remove }: Record<string, unknown>): ControlReply {
    const item = this.listedItems().get(String(id));
    if (!item) return { error: 'unknown item' };
    if (isText(status)) {
      item.status = status;
      item.onSale = /^(normal|active)$/i.test(status);
    }
    if (Array.isArray(skus)) {
      item.skus = skus.map(
        (sku) =>
          item.skus.find((each) => each.sku === sku) ?? {
            ...item.skus[0]!,
            sku: String(sku),
            skuId: String(randomInt(1e9, 1e10)),
          },
      );
    }
    if (remove) this.listedItems().delete(item.id);
    if (!copy) return {};
    const copyId = String(randomInt(1e9, 1e10));
    const copied = item.skus.map((sku) => ({
      ...sku,
      itemId: copyId,
      skuId: String(randomInt(1e9, 1e10)),
    }));
    this.listedItems().set(copyId, { ...item, id: copyId, skus: copied });
    return { id: copyId };
  }

  // ---------------------------------------------------------------- Tokens

  /**
   * Tokens prove themselves, so that restarting the mock doesn't lock out a client whose database
   * kept them. A refresh token works once.
   */
  protected refresh(refreshToken: unknown) {
    if (
      !isText(refreshToken) ||
      this.usedRefreshTokens.has(refreshToken) ||
      !(refreshToken === this.options.refreshToken || this.isGenuine(refreshToken, 'refresh'))
    ) {
      return undefined;
    }
    this.usedRefreshTokens.add(refreshToken);
    const seconds = this.options.accessTokenTtlSeconds;
    return {
      accessToken: this.issue('access', Date.now() + seconds * 1000),
      refreshToken: this.issue('refresh', Date.now() + 30 * 24 * 3600 * 1000),
      seconds,
    };
  }

  protected isAccessToken(token: string | null): boolean {
    return token !== null && !this.refusedAccessTokens.has(token) && this.isGenuine(token, 'access');
  }

  protected expire(token: string | null): void {
    if (token) this.refusedAccessTokens.add(token);
  }

  private issue(kind: string, expiresAt: number): string {
    const text = `${this.marketplace}.${kind}.${expiresAt}.${randomBytes(6).toString('hex')}`;
    return `${text}.${hmac(TOKEN_KEY, text).slice(0, 16)}`;
  }

  private isGenuine(token: string, kind: string): boolean {
    const [marketplace, tokenKind, expiresAt, random, mark = ''] = token.split('.');
    const text = `${marketplace}.${tokenKind}.${expiresAt}.${random}`;
    return (
      marketplace === this.marketplace &&
      tokenKind === kind &&
      Number(expiresAt) > Date.now() &&
      isSame(mark, hmac(TOKEN_KEY, text).slice(0, 16))
    );
  }

  // ---------------------------------------------------------------- Controls

  private create({
    items,
    state = 'paid',
    currency = 'MYR',
    buyerId = String(randomInt(1e8, 1e9)),
    buyerName = 'Aina Rahman',
    buyerEmail = '',
    createdAt,
    extra = {},
  }: Record<string, unknown>): ControlReply {
    if (!Array.isArray(items) || items.length === 0) return { error: 'items must be a list' };
    const behaviour = this.scenarios.take(`${this.marketplace.toLowerCase()}.new_order`);
    const made = items.map((item) =>
      this.newItem(isObject(item) ? item : {}, String(state), behaviour),
    );
    if (made.includes(undefined)) return { error: 'an item needs a listed sku, or a price' };
    const at = typeof createdAt === 'number' ? createdAt : now();
    const order: MarketOrder = {
      id: behaviour === 'large_ids' ? this.largeOrderId() : this.newOrderId(),
      state: String(state),
      currency: String(currency),
      buyerId: String(buyerId),
      buyerName: String(buyerName),
      buyerEmail: String(buyerEmail),
      createdAt: at,
      updatedAt: at,
      paidAt: state === 'unpaid' ? undefined : at,
      items: made as Item[],
      postsRefunds: true,
      extra: isObject(extra) ? extra : {},
    };
    this.orders.set(order.id, order);
    this.pushOrder(order);
    return { id: order.id };
  }

  private newItem(
    { sku, price, quantity = 1, extra = {} }: Record<string, unknown>,
    state: string,
    behaviour: string,
  ): Item | undefined {
    if (!isText(sku)) return undefined;
    const listed = this.listed().get(sku);
    if (!listed && !isText(price)) return undefined;
    const isLarge = behaviour === 'large_ids';
    return {
      ...(listed ?? { itemId: '900001', skuId: String(randomInt(1e9)), sku, title: sku, variation: '' }),
      ...(isLarge && { itemId: largeId(), skuId: largeId() }),
      price: isText(price) ? price : listed!.price,
      quantity: Number(quantity),
      lines: Array.from({ length: Number(quantity) }, () => ({
        id: isLarge ? largeId() : this.newOrderId(),
        state,
      })),
      isDigital: behaviour !== 'not_digital',
      extra: isObject(extra) ? extra : {},
    } as Item;
  }

  /** Changes a whole order, or with `lineId` one of its lines. */
  private change(body: Record<string, unknown>): ControlReply {
    const { id, lineId, state, buyerEmail, buyerName, updatedAt, extra, itemExtra } = body;
    const order = this.orders.get(String(id));
    if (!order) return { error: 'unknown order' };
    if (isText(state)) {
      const lines = order.items.flatMap((item) => item.lines);
      if (lineId !== undefined) {
        const line = lines.find((each) => each.id === lineId);
        if (!line) return { error: 'unknown line' };
        line.state = state;
      } else {
        lines.filter((line) => line.state !== 'cancelled').forEach((line) => (line.state = state));
        order.state = state;
      }
      if (state === 'paid') order.paidAt ??= now();
    }
    if (isText(buyerEmail)) order.buyerEmail = buyerEmail;
    if (isText(buyerName)) order.buyerName = buyerName;
    if (isObject(extra)) order.extra = extra;
    // Of the first item.
    if (isObject(itemExtra)) order.items[0]!.extra = itemExtra;
    order.updatedAt = typeof updatedAt === 'number' ? updatedAt : now();
    this.pushOrder(order);
    return {};
  }

  private refund(body: Record<string, unknown>): ControlReply {
    const { id, orderId, state = 'requested', sku, quantity = 1, amount, updatedAt } = body;
    const known = this.refunds.get(String(id));
    const order = this.orders.get(known?.orderId ?? String(orderId));
    const item = order?.items.find((each) => each.sku === (known?.sku ?? sku ?? each.sku));
    if (!order || !item) return { error: 'unknown refund, order or sku' };
    const refund: MarketRefund = {
      ...(known ?? {
        id: this.newRefundId(),
        orderId: order.id,
        sku: item.sku,
        quantity: Number(quantity),
        amount: isText(amount) ? amount : item.price,
      }),
      state: String(state),
      updatedAt: typeof updatedAt === 'number' ? updatedAt : now(),
    };
    this.refunds.set(refund.id, refund);
    this.send(refund.id, this.refundPush(refund, order));
    return { id: refund.id };
  }

  /** Sets what the marketplace pays, or holds its refunds back from that. Sends no push. */
  private settle({ id, amount, postsRefunds }: Record<string, unknown>): ControlReply {
    const order = this.orders.get(String(id));
    if (!order) return { error: 'unknown order' };
    if (isText(amount)) order.settledAmount = amount;
    if (typeof postsRefunds === 'boolean') order.postsRefunds = postsRefunds;
    return {};
  }

  /** The refunds that what it pays takes into account. */
  protected postedRefunds({ id, postsRefunds }: MarketOrder): MarketRefund[] {
    if (!postsRefunds) return [];
    return [...this.refunds.values()].filter(
      ({ orderId, state }) => orderId === id && state === 'refunded',
    );
  }

  /** Sends the push of an order once more, whatever the scenarios say. */
  private pushAgain({ id }: Record<string, unknown>): ControlReply {
    const order = this.orders.get(String(id));
    if (!order) return { error: 'unknown order' };
    void this.deliver(order.id, JSON.stringify(this.orderPush(order)), [], this.running.signal);
    return {};
  }

  // ---------------------------------------------------------------- Pushes

  private pushOrder(order: MarketOrder): void {
    this.send(order.id, this.orderPush(order), this.minimalPush(order));
  }

  private send(id: string, push: object, minimal = push): void {
    const behaviour = this.scenarios.take(`${this.marketplace.toLowerCase()}.push`);
    if (behaviour === 'no_webhook') return;
    const body = JSON.stringify(behaviour === 'minimal_push' ? minimal : push);
    const { signal } = this.running;
    void this.deliver(id, body, [...this.options.pushRetryDelaysMs], signal);
    if (behaviour === 'duplicate_webhook') void this.deliver(id, body, [], signal);
  }

  private async deliver(
    id: string,
    body: string,
    retryDelays: number[],
    signal: AbortSignal,
  ): Promise<void> {
    const { pushUrl } = this.options;
    if (!pushUrl || signal.aborted) return;
    const reply = await fetch(pushUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.signPush(body) },
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
    })
      .then(async (response) => ({ status: response.status, body: await response.text() }))
      .catch(() => ({ status: null, body: '' }));
    if (signal.aborted) return;
    this.pushes.push({ id, ...reply });
    if (reply.status !== null && this.isTaken(reply.status, reply.body)) return;
    const delay = retryDelays.shift();
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.deliver(id, body, retryDelays, signal);
    }, delay);
    this.timers.add(timer);
  }
}
