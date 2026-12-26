import { CHANNELS } from './codes.ts';
import type { Channel } from './endpoints/orders.ts';
import { refusedPricesOf } from './endpoints/prices.ts';
import type { Waiting } from './endpoints/waiting.ts';

export interface WaitingLine {
  number: number;
  /** Goes on after the number. */
  text: string;
  /** The list with exactly these. */
  href: string;
}

/** What waits, the most urgent for buyers first. Without what is zero. */
export function waitingFor(waiting: Waiting): WaitingLine[] {
  const line = (number: number, one: string, many: string, href: string) =>
    number > 0 ? [{ number, text: number === 1 ? one : many, href }] : [];
  const { productsOffSale, pricesNotTaken, pricesBelowCost } = waiting;
  return [
    ...line(
      waiting.orders,
      'order needs attention',
      'orders need attention',
      '/orders?status=NEEDS_ATTENTION',
    ),
    ...line(waiting.refunds, 'refund needs you', 'refunds need you', '/refunds'),
    ...line(
      waiting.failedImports,
      'import from a marketplace failed',
      'imports from a marketplace failed',
      '/failed-imports',
    ),
    ...(Object.keys(productsOffSale) as (keyof typeof productsOffSale)[]).flatMap((channel) =>
      line(
        productsOffSale[channel],
        `product on ${CHANNELS[channel]} is no longer sold by the provider`,
        `products on ${CHANNELS[channel]} are no longer sold by the provider`,
        `/catalogue?channel=${channel}&unlisted=false&onSale=false`,
      ),
    ),
    ...line(
      waiting.listingProblems,
      'listing has a problem at its marketplace',
      'listings have a problem at their marketplace',
      '/listings?marketplace=FAILED',
    ),
    ...line(
      waiting.listingsOverLimit,
      'listing is over a limit',
      'listings are over a limit',
      '/listings?breach=true',
    ),
    ...(Object.keys(pricesNotTaken) as (keyof typeof pricesNotTaken)[]).flatMap((channel) =>
      line(
        pricesNotTaken[channel],
        `price was not taken by ${CHANNELS[channel]}`,
        `prices were not taken by ${CHANNELS[channel]}`,
        refusedPricesOf(channel),
      ),
    ),
    ...(Object.keys(pricesBelowCost) as Channel[]).flatMap((channel) => {
      const place = channel === 'WEBSITE' ? 'the website' : CHANNELS[channel];
      return line(
        pricesBelowCost[channel],
        `price on ${place} is below cost`,
        `prices on ${place} are below cost`,
        `/prices?${channel === 'WEBSITE' ? '' : `view=${channel}&`}belowCost=true`,
      );
    }),
  ];
}
