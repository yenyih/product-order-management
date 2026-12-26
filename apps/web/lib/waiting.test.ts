import { expect, it } from 'vitest';
import { waitingFor } from './waiting.ts';

const NOTHING = {
  orders: 0,
  refunds: 0,
  listingsOverLimit: 0,
  listingProblems: 0,
  failedImports: 0,
  productsOffSale: { SHOPEE: 0, LAZADA: 0 },
  pricesNotTaken: { SHOPEE: 0, LAZADA: 0 },
  pricesBelowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 0 },
};

it('is empty if nothing waits', () => {
  expect(waitingFor(NOTHING)).toEqual([]);
});

it('leads to the list with exactly these', () => {
  const all = waitingFor({
    orders: 1,
    refunds: 2,
    listingsOverLimit: 3,
    listingProblems: 1,
    failedImports: 5,
    productsOffSale: { SHOPEE: 1, LAZADA: 2 },
    pricesNotTaken: { SHOPEE: 6, LAZADA: 0 },
    pricesBelowCost: { WEBSITE: 7, SHOPEE: 0, LAZADA: 1 },
  });
  expect(all.map(({ number, text, href }) => [number, text, href])).toEqual([
    [1, 'order needs attention', '/orders?status=NEEDS_ATTENTION'],
    [2, 'refunds need you', '/refunds'],
    [5, 'imports from a marketplace failed', '/failed-imports'],
    [
      1,
      'product on Shopee is no longer sold by the provider',
      '/catalogue?channel=SHOPEE&unlisted=false&onSale=false',
    ],
    [
      2,
      'products on Lazada are no longer sold by the provider',
      '/catalogue?channel=LAZADA&unlisted=false&onSale=false',
    ],
    [1, 'listing has a problem at its marketplace', '/listings?marketplace=FAILED'],
    [3, 'listings are over a limit', '/listings?breach=true'],
    [6, 'prices were not taken by Shopee', '/prices?view=SHOPEE&pushStatus=FAILED'],
    [7, 'prices on the website are below cost', '/prices?belowCost=true'],
    [1, 'price on Lazada is below cost', '/prices?view=LAZADA&belowCost=true'],
  ]);
});
