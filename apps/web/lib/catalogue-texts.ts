import { channelName } from './codes.ts';
import type { CatalogueReport } from './endpoints/catalogue.ts';
import { count } from './format.ts';

/** What a check of the catalogue found, in words. */
export function reportText(report: CatalogueReport): string {
  const { products, rejected, inserted, costChanged, delisted, belowCost, breached } = report;
  const changes = [
    inserted > 0 && `${inserted} new`,
    costChanged > 0 && `${costChanged} with a new cost`,
    delisted > 0 && `${delisted} off sale`,
  ].filter((each) => each !== false);
  const read = count(products, 'product') + ' read';
  const losses = Object.entries(belowCost).filter(([, number]) => number > 0);
  const lossText = losses
    .map(([channel, number]) => `${count(number, 'price')} on ${channelName(channel)}`)
    .join(' and ');
  const isOne = losses.length === 1 && losses[0]![1] === 1;
  const toLookAt = [
    losses.length > 0 && `${lossText} ${isOne ? 'is' : 'are'} below cost now`,
    breached > 0 && `${count(breached, 'listing')} went over a limit`,
  ].filter((each) => each !== false);
  return [
    changes.length > 0 ? `${read}: ${changes.join(', ')}.` : `${read}. Nothing has changed.`,
    rejected > 0 && `${count(rejected, 'product')} could not be read.`,
    toLookAt.length > 0 && `Look at these: ${toLookAt.join(', and ')}.`,
  ]
    .filter((each) => each !== false)
    .join(' ');
}
