import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { money } from '@esim/domain';
import { CurrentUser, RequirePermission } from '../auth/session.guard.js';
import type { CurrentStaff } from '../auth/session.service.js';
import { Channel } from '../generated/prisma/client.js';
import { parseInput } from '../http/api-error.js';
import { id, rate } from '../http/input.js';
import { PricingService } from './pricing.service.js';

const rule = { markup: rate('0.01', '100'), usdMyrRate: rate('0.01', '1000') };
const previewInput = z.strictObject(rule);
const pricingInput = z.strictObject({
  ...rule,
  /** The setting that staff saw. */
  basedOn: id,
  confirmBelowCost: z.boolean().default(false),
});
const channelInput = z.strictObject({
  estimatedFeePct: rate('0', '100'),
  /** Null means no limit. */
  maxVariations: z.int().min(1).max(10_000).nullable(),
  maxPriceRatio: rate('1', '10000').nullable(),
});

const ruleOf = ({ markup, usdMyrRate }: z.infer<typeof previewInput>) => ({
  markup: money(markup),
  usdMyrRate: money(usdMyrRate),
});

@Controller('admin/settings')
@RequirePermission('settings.edit')
export class SettingsController {
  constructor(private readonly pricing: PricingService) {}

  @Get()
  settings() {
    return this.pricing.settings();
  }

  @Post('pricing/preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() body: unknown) {
    return this.pricing.previewSettings(ruleOf(parseInput(previewInput, body)));
  }

  @Put('pricing')
  async savePricing(@CurrentUser() staff: CurrentStaff, @Body() body: unknown) {
    const { basedOn, confirmBelowCost, ...input } = parseInput(pricingInput, body);
    const options = { basedOn: basedOn.toLowerCase(), confirmBelowCost };
    await this.pricing.saveSettings(ruleOf(input), options, staff.id);
    return this.pricing.settings();
  }

  @Put('channels/:channel')
  async saveChannel(
    @CurrentUser() staff: CurrentStaff,
    @Param('channel') channel: string,
    @Body() body: unknown,
  ) {
    const input = parseInput(channelInput, body);
    await this.pricing.saveChannel(parseInput(z.enum(Channel), channel), input, staff.id);
    return this.pricing.settings();
  }
}
