import { type Decimal, type DecimalLike, money, roundMyr } from './money.js';

export type PricingRule = { markup: DecimalLike; usdMyrRate: DecimalLike };

export function defaultPrice(netPriceUsd: DecimalLike, rule: PricingRule): Decimal {
  return roundMyr(money(netPriceUsd).times(money(rule.markup)).times(money(rule.usdMyrRate)));
}

export function effectivePrice(defaultMyr: DecimalLike, overrideMyr: DecimalLike | null): Decimal {
  return money(overrideMyr ?? defaultMyr);
}
