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
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { ClockModule } from '../clock.js';
import { Channel, type Refund, RefundStatus } from '../generated/prisma/client.js';
import { parseInput } from '../http/api-error.js';
import { amount, distinctIds, id, text } from '../http/input.js';
import { limit, timeCursor } from '../http/paging.js';
import { RefundChecks, RefundChecksModule } from './refund-checks.service.js';
import { RefundLists } from './refund-lists.service.js';
import { RefundService, RefundsModule } from './refund.service.js';

const MAX_LINES = 500;

const listQuery = z.strictObject({
  status: z.enum(RefundStatus).optional(),
  channel: z.enum(Channel).optional(),
  /** The channel's own, in full. */
  orderNumber: text(200).optional(),
  needsMe: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  cursor: timeCursor.optional(),
  limit,
});
const approveInput = z.strictObject({
  lines: z
    .array(z.strictObject({ unitId: id, buyerRefundMyr: amount }))
    .min(1)
    .max(MAX_LINES)
    .refine(
      (lines) => new Set(lines.map(({ unitId }) => unitId)).size === lines.length,
      'Each unit can be named once',
    ),
  /** Staff decide although no one could find out whether the eSIMs were used. */
  usageUnknown: z.boolean().default(false),
});
const rejectInput = z.strictObject({ reason: z.string().trim().pipe(text(500)) });
const paidInput = z.strictObject({ paymentReference: z.string().trim().pipe(text(100)) });
const confirmInput = z.strictObject({ unitIds: distinctIds });
const creditInput = z.strictObject({ amountUsd: amount });

const summaryOf = ({ id, status }: Refund) => ({ id, status });

@Controller('admin/refunds')
export class AdminRefundsController {
  constructor(
    private readonly lists: RefundLists,
    private readonly refunds: RefundService,
    private readonly checks: RefundChecks,
  ) {}

  @Get()
  @RequirePermission('orders.view')
  list(@CurrentUser() staff: CurrentStaff, @Query() query: unknown) {
    return this.lists.list(parseInput(listQuery, query), staff.role);
  }

  @Get(':id')
  @RequirePermission('orders.view')
  detail(@CurrentUser() staff: CurrentStaff, @Param('id') refundId: string) {
    return this.lists.detail(parseInput(id, refundId), staff.role);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.approve')
  async approve(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') refundId: string,
    @Body() body: unknown,
  ) {
    const { lines, usageUnknown } = parseInput(approveInput, body);
    return summaryOf(
      await this.refunds.approve(parseInput(id, refundId), lines, staff.id, { usageUnknown }),
    );
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.approve')
  async reject(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') refundId: string,
    @Body() body: unknown,
  ) {
    const { reason } = parseInput(rejectInput, body);
    return summaryOf(await this.refunds.reject(parseInput(id, refundId), reason, staff.id));
  }

  /** Waits for the provider's answer, and shows it. */
  @Post(':id/check-usage')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.confirm_unit')
  async checkUsage(@CurrentUser() staff: CurrentStaff, @Param('id') input: string) {
    const refundId = parseInput(id, input);
    await this.checks.checkUsage(refundId, staff.id);
    return this.lists.detail(refundId, staff.role);
  }

  @Post(':id/buyer-refunded')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.record_credit')
  async buyerRefunded(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') refundId: string,
    @Body() body: unknown,
  ) {
    const { paymentReference } = parseInput(paidInput, body);
    return summaryOf(
      await this.refunds.markBuyerRefunded(parseInput(id, refundId), paymentReference, staff.id),
    );
  }

  @Post(':id/confirm-units')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.confirm_unit')
  async confirmUnits(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') refundId: string,
    @Body() body: unknown,
  ) {
    const { unitIds } = parseInput(confirmInput, body);
    return summaryOf(
      await this.refunds.confirmUnits(parseInput(id, refundId), unitIds, staff.id),
    );
  }
}

/** What the provider credited us, for the eSIM of a refund line or for a spare one. */
@Controller('admin')
export class AdminCreditsController {
  constructor(private readonly refunds: RefundService) {}

  @Post('refund-lines/:id/credit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.record_credit')
  async recordCredit(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') lineId: string,
    @Body() body: unknown,
  ) {
    const { amountUsd } = parseInput(creditInput, body);
    return summaryOf(await this.refunds.recordCredit(parseInput(id, lineId), amountUsd, staff.id));
  }

  @Post('purchases/:id/credit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refunds.record_credit')
  recordSpareCredit(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') purchaseId: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { amountUsd } = parseInput(creditInput, body);
    return this.refunds.recordSpareCredit(parseInput(id, purchaseId), amountUsd, staff.id);
  }
}

/** For the API only. */
@Module({
  imports: [ClockModule, RefundsModule, RefundChecksModule],
  controllers: [AdminRefundsController, AdminCreditsController],
  providers: [RefundLists],
})
export class AdminRefundsModule {}
