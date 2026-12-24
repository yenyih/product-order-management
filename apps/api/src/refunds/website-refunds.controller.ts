import { Body, Controller, HttpCode, HttpStatus, Module, Param, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { RefundStatus } from '../generated/prisma/client.js';
import { parseInput } from '../http/api-error.js';
import { distinctIds, text } from '../http/input.js';
import { ORDER_ID, WebsiteKeyGuard, websiteOrderNotFound } from '../orders/website-orders.controller.js';
import { RefundService, RefundsModule } from './refund.service.js';

const requestInput = z.strictObject({
  requestKey: text(100),
  unitIds: distinctIds,
  reason: z.string().trim().pipe(text(500)),
});

/** For our own website. `:id` is the website's order ID. */
@Controller('v1/orders/:id/refunds')
@UseGuards(WebsiteKeyGuard)
export class WebsiteRefundsController {
  constructor(private readonly refunds: RefundService) {}

  /** A repeat with the same content gets the same answer. */
  @Post()
  @HttpCode(HttpStatus.OK)
  async request(
    @Param('id') orderId: string,
    @Body() body: unknown,
  ): Promise<{ id: string; status: RefundStatus; unitIds: string[] }> {
    if (!ORDER_ID.test(orderId)) throw websiteOrderNotFound();
    const request = parseInput(requestInput, body);
    const { id, status } = await this.refunds.requestFromWebsite(orderId, request);
    return { id, status, unitIds: request.unitIds };
  }
}

/** For the API only: it needs the website's API key. */
@Module({ imports: [RefundsModule], controllers: [WebsiteRefundsController] })
export class WebsiteRefundsModule {}
