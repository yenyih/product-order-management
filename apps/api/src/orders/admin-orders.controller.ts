import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Module,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { AuditModule } from '../audit/audit.module.js';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { ClockModule } from '../clock.js';
import { PurchaseService } from '../fulfilment/purchase.service.js';
import { PurchasesModule } from '../fulfilment/purchases.module.js';
import { type RetryRefusal, RetryRefusedError } from '../fulfilment/retry-rules.js';
import { Channel, OrderStatus } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { id, text, time } from '../http/input.js';
import { limit, timeCursor } from '../http/paging.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { ATTENTION_CODES } from './attention.js';
import { OrderActions } from './order-actions.service.js';
import { OrderLists } from './order-lists.service.js';

const MAX_BULK = 500;
const MAX_FACTS = 1000;

const attentionCode = z.enum(ATTENTION_CODES);
const email = z.email().max(254);
const listQuery = z.strictObject({
  channel: z.enum(Channel).optional(),
  status: z.enum(OrderStatus).optional(),
  attention: attentionCode.optional(),
  from: time.optional(),
  to: time.optional(),
  /** The channel's own, in full. */
  orderNumber: text(200).optional(),
  /** In full, in any letter case. */
  buyerEmail: email.optional(),
  cursor: timeCursor.optional(),
  limit,
});
const identifyInput = z.strictObject({ productId: id });
const resendInput = z.strictObject({ orderIds: z.array(id).min(1).max(MAX_BULK) });
const emailInput = z.strictObject({ email });
/** Facts that the order's page showed. */
const factIds = z.array(id).max(MAX_FACTS);
const closeInput = z.strictObject({ reason: z.string().trim().pipe(text(500)), factIds });
/** Codes with the facts that were shown for them. */
const acknowledgeInput = z.strictObject({
  codes: z
    .array(z.strictObject({ code: attentionCode, factIds }))
    .min(1)
    .max(ATTENTION_CODES.length),
});

const RETRY_REFUSALS: Record<RetryRefusal, string> = {
  UNIT_NOT_FOUND: 'No such unit',
  UNIT_ON_HOLD: 'This unit is on hold because of a cancellation or a refund. Settle that first',
  UNIT_HAS_REFUND: 'This unit is being refunded, or has been',
  UNIT_NOT_FAILED: 'This unit has not failed, or someone has just started another attempt',
  PURCHASE_NOT_FAILED: 'The latest purchase of this unit has not failed',
  ALREADY_BOUGHT:
    'The provider has sold us an eSIM for an earlier attempt after all, so nothing more was bought',
  TRY_AGAIN_LATER:
    'The provider could not tell us whether an earlier attempt bought an eSIM. Try again in a few minutes',
  ORDER_NUMBER_TOO_LONG:
    'Another attempt would need a longer order number than the provider takes. Refund this unit instead',
};

@Controller('admin/orders')
export class AdminOrdersController {
  constructor(
    private readonly lists: OrderLists,
    private readonly actions: OrderActions,
  ) {}

  @Get()
  @RequirePermission('orders.view')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    return this.lists.list(query);
  }

  @Get(':id')
  @RequirePermission('orders.view')
  detail(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) orderId: string) {
    return this.lists.detail(orderId, staff.role);
  }

  @Post('resend-deliveries')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  resendMany(
    @CurrentUser() staff: CurrentStaff,
    @Body({ schema: resendInput }) body: z.output<typeof resendInput>,
  ) {
    return this.actions.resendDeliveries(body.orderIds, staff.id);
  }

  @Post(':id/buy-held-units')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  buyHeldUnits(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) orderId: string) {
    return this.actions.buyHeldUnits(orderId, staff.id);
  }

  @Post(':id/close-held-units')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  closeHeldUnits(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) orderId: string,
    @Body({ schema: closeInput }) body: z.output<typeof closeInput>,
  ) {
    const { reason, factIds } = body;
    return this.actions.closeHeldUnits(orderId, { reason, factIds }, staff.id);
  }

  @Post(':id/items/:itemId/identify')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  identify(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) orderId: string,
    @Param('itemId', { schema: id }) itemId: string,
    @Body({ schema: identifyInput }) body: z.output<typeof identifyInput>,
  ) {
    const { productId } = body;
    return this.actions.identifyItem(
      orderId,
      itemId,
      productId,
      staff.id,
    );
  }

  @Post(':id/resend-delivery')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  resend(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) orderId: string,
  ): Promise<void> {
    return this.actions.resendDelivery(orderId, staff.id);
  }

  @Post(':id/mark-sent')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  markSent(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) orderId: string) {
    return this.actions.markSent(orderId, staff.id);
  }

  /** A POST, although it only reads: each time is audited, and no address leads to the link. */
  @Post(':id/page-link')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  pageLink(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) orderId: string) {
    return this.actions.getPageLink(orderId, staff.id);
  }

  @Post(':id/new-page-link')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  newPageLink(@CurrentUser() staff: CurrentStaff, @Param('id', { schema: id }) orderId: string) {
    return this.actions.renewPageLink(orderId, staff.id);
  }

  @Post(':id/buyer-email')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  changeEmail(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) orderId: string,
    @Body({ schema: emailInput }) body: z.output<typeof emailInput>,
  ) {
    const { email } = body;
    return this.actions.changeEmail(orderId, email, staff.id);
  }

  @Post(':id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  acknowledge(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) orderId: string,
    @Body({ schema: acknowledgeInput }) body: z.output<typeof acknowledgeInput>,
  ): Promise<void> {
    const { codes } = body;
    return this.actions.acknowledge(orderId, codes, staff.id);
  }

  @Post(':id/retry-confirmation')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('orders.manage')
  retryConfirmation(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) orderId: string,
  ): Promise<void> {
    return this.actions.retryConfirmation(orderId, staff.id);
  }
}

@Controller('admin/units')
export class AdminUnitsController {
  constructor(private readonly purchases: PurchaseService) {}

  @Post(':id/retry-purchase')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('purchases.retry')
  async retryPurchase(
    @CurrentUser() staff: CurrentStaff,
    @Param('id', { schema: id }) unitId: string,
  ): Promise<{ purchaseId: string }> {
    try {
      return { purchaseId: await this.purchases.retryFailed(unitId, staff.id) };
    } catch (error) {
      if (!(error instanceof RetryRefusedError)) throw error;
      const { code } = error;
      const status = code === 'UNIT_NOT_FOUND' ? HttpStatus.NOT_FOUND : HttpStatus.CONFLICT;
      throw new ApiError(status, { code, message: RETRY_REFUSALS[code] });
    }
  }
}

/** For the API only. It needs the provider's settings, to buy again after a failure. */
@Module({
  imports: [AuditModule, ClockModule, OutboxModule, PurchasesModule],
  controllers: [AdminOrdersController, AdminUnitsController],
  providers: [OrderActions, OrderLists],
})
export class AdminOrdersModule {}
