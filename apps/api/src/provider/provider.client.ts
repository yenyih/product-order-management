import { splitCatalogue } from '@esim/domain';
import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../clock.js';
import { providerConfig } from '../config.js';
import {
  type CreateResult,
  ProviderError,
  type ProviderOrder,
  type ProviderProductList,
  type ProviderProfile,
  SUCCESS,
  type TerminateResult,
  type UsageResult,
} from './provider.types.js';
import { type Token, TokenStore } from './token.store.js';

/** Each method as logged, and its path under the base URL. */
const PATHS = {
  'oauth/token': 'oauth/token',
  'products/list': 'eSIMApi/v2/products/list',
  'order/create': 'eSIMApi/v2/order/create',
  'order/orders': 'eSIMApi/v2/order/orders',
  'order/usage': 'eSIMApi/v2/order/usage',
  'order/terminate': 'eSIMApi/v2/order/terminate',
  'iccid/profile': 'eSIMApi/v2/iccid/profile',
};
type Method = keyof typeof PATHS;

interface Reply {
  code: string;
  subCode: string;
  data: Record<string, unknown>;
}

/** The wrapper around every business error: the subCode says which one. */
const BUSINESS_ERROR = '5000';
const TOKEN_REFUSED = ['2003', '2004'];
/**
 * The only answers by which order/create refuses to sell: this request bought nothing. On a resend
 * after an unknown outcome an earlier try may have, so the caller must look the order up first.
 */
const REFUSED_SUBCODES = ['4001', '4009', '4010', '4013', '5013'];
const PAGE_SIZE = 100;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** Codes come from outside and end up in logs, so only short plain ones are kept. */
const asCode = (value: unknown): string =>
  typeof value === 'string' && /^\w{0,20}$/.test(value) ? value : '';

const describe = ({ code, subCode }: Reply) =>
  subCode ? `code ${code} subCode ${subCode}` : `code ${code}`;

const businessCode = ({ code, subCode }: Reply) => (code === BUSINESS_ERROR ? subCode : '');

/** Names the problem only: error messages can contain hosts or parts of a reply. */
function reasonOf(error: unknown): string {
  if (error instanceof ProviderError) return error.reason;
  if (error instanceof SyntaxError) return 'unreadable response';
  const { name, cause } = Object(error) as { name?: string; cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? cause.code : (name ?? 'unknown error');
}

/** Talks to the provider (docs/provider-api.md). Make no calls inside a database transaction. */
@Injectable()
export class ProviderClient {
  private readonly logger = new Logger(ProviderClient.name);
  private readonly config = providerConfig();

  constructor(
    private readonly tokens: TokenStore,
    private readonly clock: Clock,
  ) {}

  /**
   * Never throws. From `deadline` on, a time of `Clock.monotonic`, it sends nothing more and the
   * result is RETRY: a process that was frozen must not buy what others have since given up on.
   */
  async createOrder(
    {
      productCode,
      channelOrderNo,
      idempotencyKey,
    }: { productCode: string; channelOrderNo: string; idempotencyKey: string },
    deadline: number,
  ): Promise<CreateResult> {
    let reply: Reply;
    try {
      const order = { productCode, channelOrderNo, idempotencyKey };
      reply = await this.call('order/create', order, deadline);
    } catch (error) {
      return { kind: 'RETRY', reason: reasonOf(error) };
    }
    if (reply.code === SUCCESS) {
      const providerOrderNo = text(reply.data.orderNo);
      return providerOrderNo
        ? { kind: 'ACCEPTED', providerOrderNo }
        : { kind: 'RETRY', reason: 'no orderNo' };
    }
    const subCode = businessCode(reply);
    return REFUSED_SUBCODES.includes(subCode)
      ? { kind: 'FAILED', code: subCode }
      : { kind: 'RETRY', reason: describe(reply) };
  }

  /** Null only when the provider says it has no such order. */
  async findOrder(channelOrderNo: string): Promise<ProviderOrder | null> {
    const method = 'order/orders';
    const reply = await this.call(method, { channelOrderNo });
    const { list } = reply.data;
    if (reply.code !== SUCCESS) throw new ProviderError(method, describe(reply));
    if (!Array.isArray(list)) throw new ProviderError(method, 'unreadable response');
    if (list.length === 0) return null;

    const found: unknown = list.find(
      (item) => isObject(item) && item.channelOrderNo === channelOrderNo,
    );
    if (!isObject(found)) throw new ProviderError(method, 'the list holds other orders');
    const { cardInfo, productCode, profileStatus, qrCode } = found;
    const orderNo = text(found.orderNo);
    const orderStatus = text(found.orderStatus);
    if (!orderNo || !orderStatus) throw new ProviderError(method, 'unreadable response');
    const card = isObject(cardInfo) ? cardInfo : {};
    return {
      orderNo,
      channelOrderNo,
      orderStatus,
      productCode: text(productCode),
      profileStatus: text(profileStatus),
      iccid: text(card.iccid),
      imsi: text(card.imsi),
      qrCode: text(qrCode),
      latestActivationTime: text(found.latestActivationTime),
      activatedStartTime: text(found.activatedStartTime),
    };
  }

  /**
   * Throws when a page fails or the pages don't add up to `total`. A change between pages that
   * leaves `total` the same can go unseen, unless it puts a product on two pages.
   */
  async listProducts(): Promise<ProviderProductList> {
    const rows = await this.productRows(1, [], new Set());
    return splitCatalogue({ data: { list: rows } });
  }

  async getUsage(orderNo: string): Promise<UsageResult> {
    const method = 'order/usage';
    const reply = await this.call(method, { orderNo });
    switch (businessCode(reply)) {
      case '5002':
        return { kind: 'NOT_FOUND' };
      case '5005':
        return { kind: 'NOT_SUPPORTED' };
      case '4068':
        return { kind: 'CALCULATING' };
    }
    const { dataUsage, dataTotal, dataResidual } = reply.data;
    const usedMb = text(dataUsage);
    if (reply.code !== SUCCESS) throw new ProviderError(method, describe(reply));
    if (!usedMb) throw new ProviderError(method, 'unreadable response');
    return {
      kind: 'OK',
      usedMb,
      ...(text(dataTotal) && { totalMb: text(dataTotal) }),
      ...(text(dataResidual) && { remainingMb: text(dataResidual) }),
    };
  }

  /** The provider documents no business errors for this, so any error throws. */
  async getProfile(iccid: string): Promise<ProviderProfile> {
    const method = 'iccid/profile';
    const reply = await this.call(method, { iccid });
    if (reply.code !== SUCCESS) throw new ProviderError(method, describe(reply));
    const { data } = reply;
    const state = text(data.state);
    if (!state) throw new ProviderError(method, 'unreadable response');
    return {
      iccid,
      state,
      eid: text(data.eid),
      installDevice: text(data.installDevice),
      installCount: text(data.installCount),
      installTime: text(data.installTime),
      updateTime: text(data.updateTime),
    };
  }

  async terminate(orderNo: string, iccid: string): Promise<TerminateResult> {
    const method = 'order/terminate';
    const reply = await this.call(method, { orderNo, iccid });
    if (reply.code === SUCCESS) return { kind: 'TERMINATED' };
    switch (businessCode(reply)) {
      case '6001':
        return { kind: 'NOT_SUPPORTED' };
      case '5003':
        return { kind: 'NOT_ALLOWED' };
      case '5001':
        return { kind: 'MISMATCH' };
      default:
        throw new ProviderError(method, describe(reply));
    }
  }

  /** Reads one page after another, from `pageNum` to the last. */
  private async productRows(
    pageNum: number,
    rows: unknown[],
    codes: Set<unknown>,
    expected?: number,
  ): Promise<unknown[]> {
    const method = 'products/list';
    const reply = await this.call(method, { pageNum, pageSize: PAGE_SIZE });
    if (reply.code !== SUCCESS) throw new ProviderError(method, describe(reply));
    const { total, list } = reply.data;
    if (typeof total !== 'number' || !Array.isArray(list)) {
      throw new ProviderError(method, 'unreadable response');
    }
    const onPage = list.map((row) => (isObject(row) ? row.productCode : undefined));
    // Either means the list changed between pages, and a product may have slipped through.
    if (expected !== undefined && total !== expected) {
      throw new ProviderError(method, 'total changed between pages');
    }
    if (onPage.some((code) => code !== undefined && codes.has(code))) {
      throw new ProviderError(method, 'a product is on two pages');
    }
    onPage.forEach((code) => codes.add(code));
    rows.push(...list);

    if (rows.length < total && list.length > 0) {
      return this.productRows(pageNum + 1, rows, codes, total);
    }
    if (rows.length !== total) {
      throw new ProviderError(method, `got ${rows.length} of ${total} products`);
    }
    return rows;
  }

  /** Sends with a token, and once more with a new one if the provider refuses it. */
  private async call(method: Method, body: object, deadline = Infinity): Promise<Reply> {
    const request = () => this.requestToken();
    const token = await this.tokens.accessToken(request);
    const reply = await this.post(method, body, token, deadline);
    if (!TOKEN_REFUSED.includes(reply.code)) return reply;
    const newToken = await this.tokens.accessToken(request, token);
    return this.post(method, body, newToken, deadline);
  }

  private async requestToken(): Promise<Token> {
    const method = 'oauth/token';
    const { accountId, secret } = this.config;
    const reply = await this.post(method, { accountId, secret });
    if (reply.code !== SUCCESS) throw new ProviderError(method, describe(reply));
    const accessToken = text(reply.data.accessToken);
    const { expires } = reply.data;
    if (!accessToken || typeof expires !== 'number') {
      throw new ProviderError(method, 'unreadable response');
    }
    return { accessToken, expiresAt: new Date(Date.now() + expires * 1000) };
  }

  /** Throws unless the provider sent an envelope. Logs no bodies or tokens. */
  private async post(
    method: Method,
    body: object,
    token?: string,
    deadline = Infinity,
  ): Promise<Reply> {
    // Nothing may be awaited between this check and the request.
    if (this.clock.monotonic() >= deadline) throw new ProviderError(method, 'too late to send');
    const started = performance.now();
    let outcome = '';
    try {
      const response = await fetch(`${this.config.baseUrl}/${PATHS[method]}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(body),
        // A redirect is not an answer: nothing is sent to where it points.
        redirect: 'manual',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      // Outside 2xx the body only counts when it refuses the token: nothing else in it is trusted.
      const json: unknown = await response.json().catch((error: unknown) => {
        if (response.ok) throw error;
      });
      if (!response.ok && !(isObject(json) && TOKEN_REFUSED.includes(asCode(json.code)))) {
        throw new ProviderError(method, `HTTP ${response.status}`);
      }
      if (!isObject(json) || !asCode(json.code)) {
        throw new ProviderError(method, 'unreadable response');
      }
      const reply = {
        code: asCode(json.code),
        subCode: asCode(json.subCode),
        data: isObject(json.data) ? json.data : {},
      };
      outcome = describe(reply);
      return reply;
    } catch (error) {
      outcome = reasonOf(error);
      throw new ProviderError(method, outcome);
    } finally {
      const ms = Math.round(performance.now() - started);
      this.logger.log(`${method} ${outcome} ${ms} ms`);
    }
  }
}
