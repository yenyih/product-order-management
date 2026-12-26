// Prints every channel's listings with the default pricing rule. --markdown prints README tables.
import { readFileSync } from 'node:fs';
import {
  DEFAULT_LIMITS,
  type ListingDraft,
  buildListings,
  money,
  parseCatalogue,
  toText,
  validateListing,
} from '../packages/domain/dist/index.js';

const CHANNELS = ['SHOPEE', 'LAZADA', 'WEBSITE'] as const;
const RULE = { markup: money('1.5'), usdMyrRate: money('4.00') };

const catalogue = new URL('../data/provider-products.json', import.meta.url);
const products = parseCatalogue(JSON.parse(readFileSync(catalogue, 'utf8')));
const byCode = new Map(products.map((product) => [product.productCode, product]));
const markdown = process.argv.includes('--markdown');
const problems: string[] = [];

function summary({ variations }: ListingDraft) {
  const prices = variations.map((v) => v.priceMyr).sort((a, b) => a.comparedTo(b));
  const low = prices[0]!;
  const high = prices.at(-1)!;
  return {
    data: [...new Set(variations.map((v) => v.option1))],
    days: [...new Set(variations.map((v) => byCode.get(v.productCode)!.usageDays))].sort(
      (a, b) => a - b,
    ),
    count: variations.length,
    range: `${toText(low)} – ${toText(high)}`,
    ratio: low.isZero() ? 'n/a' : `${high.dividedBy(low).toFixed(2)}×`,
  };
}

let total = 0;
for (const channel of CHANNELS) {
  const listings = buildListings(channel, products, RULE);
  total += listings.length;

  if (markdown) {
    console.log(`\n### ${channel}: ${listings.length} listings\n`);
    console.log('| Listing | Data | Days | Variations | Price range (MYR) | Ratio |');
    console.log('|---|---|---|---|---|---|');
  }
  for (const listing of listings) {
    const { data, days, count, range, ratio } = summary(listing);
    console.log(
      markdown
        ? `| ${listing.title} | ${data.join(', ')} | ${days.join(', ')} | ${count} | ${range} | ${ratio} |`
        : [
            channel.padEnd(7),
            listing.title.padEnd(52),
            `Data ${data.length} × Days ${days.length}`.padEnd(17),
            String(count).padStart(3),
            `MYR ${range}`.padEnd(21),
            ratio,
          ].join('  '),
    );
  }

  for (const listing of listings) {
    for (const violation of validateListing(DEFAULT_LIMITS[channel], listing, byCode)) {
      problems.push(`${channel} "${listing.title}": ${violation.code}: ${violation.message}`);
    }
  }
  const listed = listings.flatMap((l) => l.variations.map((v) => v.productCode));
  const unique = new Set(listed);
  for (const { productCode } of products) {
    if (!unique.has(productCode)) problems.push(`${channel}: ${productCode} is not listed`);
  }
  if (listed.length !== unique.size) problems.push(`${channel}: a product is listed twice`);
}

if (!markdown) console.log(`\n${total} listings, ${products.length} products on each channel`);
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}
