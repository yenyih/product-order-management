import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { money } from '@esim/domain';
import {
  Body,
  type CanActivate,
  Controller,
  type ExecutionContext,
  Get,
  HttpStatus,
  Injectable,
  Module,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { websiteConfig } from '../config.js';
import { PrismaService } from '../db/prisma.service.js';
import type { OrderStatus, UnitStatus } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { amount, text, time } from '../http/input.js';
import { type NormalisedOrder, OrderConflictError, OrderIntakeService } from './order-intake.service.js';
import { OrdersModule } from './orders.module.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest();

/** Lets in only requests with the website's API key in `x-api-key`. */
@Injectable()
export class WebsiteKeyGuard implements CanActivate {
  private readonly expected = sha256(websiteConfig().apiKey);

  canActivate(context: ExecutionContext): boolean {
    const sent = context.switchToHttp().getRequest<IncomingMessage>().headers['x-api-key'];
    // Hashes have one length, so the comparison takes the same time for every key.
    if (typeof sent === 'string' && timingSafeEqual(sha256(sent), this.expected)) return true;
    throw new ApiError(HttpStatus.UNAUTHORIZED, {
      code: 'UNAUTHORIZED',
      message: 'Missing or wrong API key',
    });
  }
}

/** The website's own. */
const ORDER_ID = /^[\w-]{1,60}$/;
/** What the database can hold. */
const MAX_TOTAL_MYR = money('9999999999.99');

/** Read when it is needed, as the limit is only set for the API. WebsiteKeyGuard has checked it. */
const maxUnits = () => websiteConfig().maxUnitsPerOrder;

const orderInput = z.strictObject({
  orderId: z.string().regex(ORDER_ID, 'Use 1 to 60 letters, digits, "-" and "_"'),
  buyerName: text(200).nullish(),
  buyerEmail: z.email().max(254),
  paidAt: time,
  orderedAt: time.nullish(),
  items: z
    .array(
      z.strictObject({
        lineId: text(60),
        sku: text(100),
        quantity: z.int().positive(),
        unitPriceMyr: amount,
      }),
    )
    .min(1)
    .refine((items) => new Set(items.map((item) => item.lineId)).size === items.length, {
      error: 'Each lineId can be used once',
      abort: true,
    })
    .refine((items) => items.reduce((sum, item) => sum + item.quantity, 0) <= maxUnits(), {
      error: () => `An order can have at most ${maxUnits()} units`,
      abort: true,
    })
    .refine(
      (items) =>
        items
          .reduce((sum, item) => sum.plus(money(item.unitPriceMyr).times(item.quantity)), money('0'))
          .lessThanOrEqualTo(MAX_TOTAL_MYR),
      'The order total is too large',
    ),
});

type OrderRequest = z.output<typeof orderInput>;

const normalise = (order: OrderRequest): NormalisedOrder => ({
  channel: 'WEBSITE',
  externalOrderId: order.orderId,
  // The website sends an order only once it is paid.
  paymentState: 'PAID',
  buyerName: order.buyerName ?? null,
  buyerEmail: order.buyerEmail,
  orderedAt: order.orderedAt ?? order.paidAt,
  paidAt: order.paidAt,
  items: order.items.map((item) => ({
    externalLineId: item.lineId,
    sku: item.sku,
    title: '',
    unitPriceMyr: money(item.unitPriceMyr),
    quantity: item.quantity,
  })),
});

export const websiteOrderNotFound = () =>
  new ApiError(HttpStatus.NOT_FOUND, { code: 'ORDER_NOT_FOUND', message: 'No such order' });

/** For a path. Any other text is no order of ours, so it says that, and not what is wrong with it. */
export const websiteOrderId = z.string().refine((orderId) => {
  if (!ORDER_ID.test(orderId)) throw websiteOrderNotFound();
  return true;
});

interface OrderView {
  orderId: string;
  status: OrderStatus;
  items: { lineId: string; quantity: number; units: { id: string; status: UnitStatus }[] }[];
}

/** For our own website. `:id` and `orderId` are the website's order ID; `id` is ours. */
@Controller('v1/orders')
@UseGuards(WebsiteKeyGuard)
export class WebsiteOrdersController {
  constructor(
    private readonly intake: OrderIntakeService,
    private readonly db: PrismaService,
  ) {}

  /** 201 for a new order, 200 for an identical repeat. */
  @Post()
  async create(
    @Body({ schema: orderInput }) body: OrderRequest,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<{ id: string; orderId: string }> {
    const order = normalise(body);
    try {
      const { orderId: id, created } = await this.intake.upsert(order);
      response.statusCode = created ? HttpStatus.CREATED : HttpStatus.OK;
      return { id, orderId: order.externalOrderId };
    } catch (error) {
      if (!(error instanceof OrderConflictError)) throw error;
      throw new ApiError(HttpStatus.CONFLICT, {
        code: 'ORDER_CONFLICT',
        message: 'An order with this orderId and different content already exists',
      });
    }
  }

  @Get(':id')
  async find(@Param('id') orderId: string): Promise<OrderView> {
    const order = ORDER_ID.test(orderId)
      ? await this.db.order.findUnique({
          where: { channel_externalOrderId: { channel: 'WEBSITE', externalOrderId: orderId } },
          select: {
            status: true,
            items: {
              orderBy: { externalLineId: 'asc' },
              select: {
                externalLineId: true,
                quantity: true,
                units: { orderBy: { unitIndex: 'asc' }, select: { id: true, status: true } },
              },
            },
          },
        })
      : null;
    if (!order) throw websiteOrderNotFound();
    return {
      orderId,
      status: order.status,
      items: order.items.map(({ externalLineId, quantity, units }) => ({
        lineId: externalLineId,
        quantity,
        units,
      })),
    };
  }
}

/** For the API only: it needs the website's API key. */
@Module({ imports: [OrdersModule], controllers: [WebsiteOrdersController] })
export class WebsiteOrdersModule {}
