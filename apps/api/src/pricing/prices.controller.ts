import { money } from '@esim/domain';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Module,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { can } from '../auth/permissions.js';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { Channel, PushStatus } from '../generated/prisma/client.js';
import { amount, flag, id, text } from '../http/input.js';
import { limit } from '../http/paging.js';
import { PriceLists } from './price-lists.service.js';
import { PricingModule, PricingService } from './pricing.service.js';
import { SettingsController } from './settings.controller.js';

/** As many as there are products. */
const MAX_CHANGES = 570;

const listQuery = z.strictObject({
  channel: z.enum(Channel),
  destination: id.optional(),
  search: z.string().trim().pipe(text(100)).optional(),
  pushStatus: z.enum(PushStatus).optional(),
  overridden: flag.optional(),
  belowCost: flag.optional(),
  breach: flag.optional(),
  cursor: text(200).optional(),
  limit,
});
const price = amount.refine(
  (value) => money(value).greaterThanOrEqualTo('0.01') && money(value).lessThanOrEqualTo('99999.99'),
  'Use an amount from 0.01 to 99999.99',
);
const overridesInput = z.strictObject({
  channel: z.enum(Channel),
  changes: z
    .array(z.strictObject({ productId: id.toLowerCase(), overrideMyr: price.nullable() }))
    .min(1)
    .max(MAX_CHANGES)
    .refine(
      (changes) => new Set(changes.map(({ productId }) => productId)).size === changes.length,
      'Each product can be named once',
    ),
  confirmBelowCost: z.boolean().default(false),
});

const pushInput = z.strictObject({ listingId: id });

@Controller('admin/prices')
export class PricesController {
  constructor(
    private readonly lists: PriceLists,
    private readonly pricing: PricingService,
  ) {}

  @Get()
  @RequirePermission('listings.view')
  list(
    @CurrentUser() staff: CurrentStaff,
    @Query({ schema: listQuery }) query: z.output<typeof listQuery>,
  ) {
    return this.lists.list(query, staff.role);
  }

  @Put()
  @RequirePermission('prices.edit')
  setOverrides(
    @CurrentUser() staff: CurrentStaff,
    @Body({ schema: overridesInput }) body: z.output<typeof overridesInput>,
  ) {
    const { channel, changes, confirmBelowCost } = body;
    const options = { confirmBelowCost, showCosts: can(staff.role, 'profit.view') };
    return this.pricing.setOverrides(channel, changes, options, staff.id);
  }

  @Post('push')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prices.edit')
  push(
    @CurrentUser() staff: CurrentStaff,
    @Body({ schema: pushInput }) body: z.output<typeof pushInput>,
  ) {
    return this.pricing.pushAgain(body.listingId, staff.id);
  }
}

/** For the API only. */
@Module({
  imports: [PricingModule],
  controllers: [PricesController, SettingsController],
  providers: [PriceLists],
  exports: [PriceLists],
})
export class AdminPricesModule {}
