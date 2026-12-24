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
import { hashPageToken } from './delivery.service.js';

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
    decodeURIComponent(request.url!);
  } catch {
    // The router would answer 400. This is no token, so it gets the usual 404 instead.
    request.url = '/unreadable';
  }
  next();
}

/** The buyer's page, for whoever has the link from the email. */
@Controller('v1/order-page')
export class OrderPageController {
  constructor(private readonly db: PrismaService) {}

  @Get(':token')
  async find(@Param('token') token: string): Promise<OrderPage> {
    // Selects only what the buyer may see, and what decides it.
    const order = TOKEN.test(token)
      ? await this.db.order.findUnique({
          where: { accessTokenHash: hashPageToken(token) },
          select: {
            items: {
              orderBy: { externalLineId: 'asc' },
              select: {
                titleSnapshot: true,
                units: {
                  orderBy: { unitIndex: 'asc' },
                  select: {
                    status: true,
                    deliveryHold: true,
                    purchases: { where: { status: 'SUCCEEDED' }, select: { qrCode: true } },
                  },
                },
              },
            },
          },
        })
      : null;
    if (!order) throw orderNotFound();
    return {
      // An item without units, as with an unknown SKU, has nothing to show.
      items: order.items
        .filter(({ units }) => units.length > 0)
        .map(({ titleSnapshot, units }) => ({
          title: titleSnapshot,
          units: units.map(({ status, deliveryHold, purchases }) => {
            const shown = buyerStatus(status, deliveryHold);
            return {
              status: shown,
              qrCode: shown === 'ready' ? (purchases[0]?.qrCode ?? null) : null,
            };
          }),
        })),
    };
  }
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
