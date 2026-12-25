import type { Loss } from './prices.ts';
import { apiPost, apiPut } from '../api.ts';
import type { Channel, Person } from './orders.ts';

/** What default prices are made with. */
export interface PricingRule {
  markup: string;
  usdMyrRate: string;
}

export interface PricingSetting extends PricingRule {
  id: string;
  effectiveFrom: string;
  /** Null for what the system started with. */
  createdBy: Person | null;
}

/** Null means no limit. */
export interface ChannelInput {
  estimatedFeePct: string;
  maxVariations: number | null;
  maxPriceRatio: string | null;
}
export interface ChannelSetting extends ChannelInput {
  channel: Channel;
  maxTiers: number;
}

export interface Settings {
  pricing: PricingSetting;
  channels: ChannelSetting[];
}
export const SETTINGS = '/admin/settings';

/** What saving a rule would do now. */
export interface Preview {
  /** How many prices in listings would change. */
  changed: Record<Channel, number>;
  /** Why it would be refused, as `brokenLimitText` reads them. */
  violations: unknown[];
  /** What has to be confirmed. */
  belowCost: {
    /** With a markup under 1. Then only overrides are among the prices. */
    isEveryDefault: boolean;
    prices: Loss[];
  };
}
export const previewPricing = (rule: PricingRule) =>
  apiPost<Preview>(`${SETTINGS}/pricing/preview`, rule);

/** `basedOn` is the setting that staff saw. */
export const savePricing = (rule: PricingRule, basedOn: string, confirmBelowCost: boolean) =>
  apiPut<Settings>(`${SETTINGS}/pricing`, { ...rule, basedOn, confirmBelowCost });

export const saveChannel = (channel: Channel, input: ChannelInput) =>
  apiPut<Settings>(`${SETTINGS}/channels/${channel}`, input);
