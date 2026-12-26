import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  Controller,
  Get,
  HttpStatus,
  Module,
  type NestModule,
  Param,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { PrismaService } from '../db/prisma.service.js';
import type { UnitStatus } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { OpenTo } from '../http/open-access.js';
import { hashPageToken } from './page-links.js';

/** 32 bytes as base64url. */
const TOKEN = /^[\w-]{43}$/;

type BuyerStatus = 'preparing' | 'ready' | 'on_hold' | 'cancelled' | 'refunded';

export interface OrderPage {
  items: { title: string; units: { status: BuyerStatus; qrCode: string | null }[] }[];
}

/** What a buyer is told. A failed purchase is ours to sort out. */
const BUYER_STATUS: Record<UnitStatus, BuyerStatus> = {
  PENDING: 'preparing',
  PURCHASING: 'preparing',
  FAILED: 'preparing',
  ISSUED: 'ready',
  DELIVERED: 'ready',
  CANCELLED: 'cancelled',
  REFUNDED: 'refunded',
};

/** A hold doesn't matter any more once the unit is cancelled or refunded. */
function buyerStatus(status: UnitStatus, isHeld: boolean): BuyerStatus {
  const shown = BUYER_STATUS[status];
  return isHeld && (shown === 'preparing' || shown === 'ready') ? 'on_hold' : shown;
}

const orderNotFound = () =>
  new ApiError(HttpStatus.NOT_FOUND, { code: 'ORDER_NOT_FOUND', message: 'No such order' });

/** Keeps the page private, errors included. Mounted on the path of the page. */
function privatePage(request: IncomingMessage, response: ServerResponse, next: () => void): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Robots-Tag', 'noindex');
  try {
    // Not the query string, which the page ignores.
    decodeURIComponent(request.url!.split('?', 1)[0]!);
  } catch {
    // The router would answer 400. This is no token, so it gets the usual 404 instead.
    request.url = '/unreadable';
  }
  next();
}

/** The buyer's page, for whoever has the link from the email. */
@Controller('v1/order-page')
@OpenTo('public link')
export class OrderPageController {
  constructor(private readonly db: PrismaService) {}

  @Get(':token')
  async find(@Param('token') token: string): Promise<OrderPage> {
    const rows = TOKEN.test(token) ? await this.rowsOf(hashPageToken(token)) : [];
    if (rows.length === 0) throw orderNotFound();
    const items = new Map<string, Row[]>();
    for (const row of rows) items.set(row.itemId, [...(items.get(row.itemId) ?? []), row]);
    return { items: [...items.values()].map(itemOf) };
  }

  /**
   * One row per unit, or one for an item without units. A single statement, so that a change made
   * meanwhile is seen whole or not at all. It selects only what the buyer may see, and what decides
   * that.
   */
  private rowsOf(tokenHash: string): Promise<Row[]> {
    return this.db.$queryRaw<Row[]>`
      SELECT i.id AS "itemId", i."titleSnapshot" AS title, i.quantity,
             i."cancelledQuantity",
             COALESCE(o."cancelledAt", i."cancelledAt") IS NOT NULL AS "isCancelled",
             u.status::text AS status,
             u."deliveryHold" AS "isHeld", p."qrCode"
      FROM "Order" o
      JOIN "OrderItem" i ON i."orderId" = o.id
      LEFT JOIN "EsimUnit" u ON u."orderItemId" = i.id
      LEFT JOIN "EsimPurchase" p ON p."unitId" = u.id AND p.status = 'SUCCEEDED'
      WHERE o."accessTokenHash" = ${tokenHash}
      ORDER BY i."externalLineId", u."unitIndex"`;
  }
}

interface Row {
  itemId: string;
  title: string;
  quantity: number;
  cancelledQuantity: number;
  isCancelled: boolean;
  /** Null, as are the two below, for an item without units. */
  status: UnitStatus | null;
  isHeld: boolean | null;
  qrCode: string | null;
}

function itemOf(rows: Row[]): OrderPage['items'][number] {
  const { title, quantity, cancelledQuantity, isCancelled } = rows[0]!;
  const units = rows.flatMap(({ status, isHeld, qrCode }) => {
    if (status === null) return [];
    const shown = buyerStatus(status, isHeld!);
    return [{ status: shown, qrCode: shown === 'ready' ? qrCode : null }];
  });
  // Units that are still to be added, as for an unknown SKU, and those cancelled before that.
  const count = quantity - units.length;
  const missing = Array.from({ length: count }, (_, index) => ({
    status:
      isCancelled || index >= count - cancelledQuantity
        ? ('cancelled' as const)
        : ('preparing' as const),
    qrCode: null,
  }));
  return { title, units: [...units, ...missing] };
}

/** For the API. It needs no secret: it only finds orders by the hash of a token. */
@Module({ controllers: [OrderPageController] })
export class OrderPageModule implements NestModule {
  constructor(private readonly host: HttpAdapterHost) {}

  configure(): void {
    // Not through Nest's middleware consumer, whose paths make the router decode them first.
    this.host.httpAdapter.use('/v1/order-page', privatePage);
  }
}
