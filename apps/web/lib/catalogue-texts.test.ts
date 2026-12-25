import { expect, it } from 'vitest';
import { reportText } from './catalogue-texts.ts';

const NOTHING = {
  products: 570,
  rejected: 0,
  inserted: 0,
  costChanged: 0,
  delisted: 0,
  belowCost: { WEBSITE: 0, SHOPEE: 0, LAZADA: 0 },
  breached: 0,
};

it('says that nothing has changed', () => {
  expect(reportText(NOTHING)).toBe('570 products read. Nothing has changed.');
});

it('names what has, and what someone has to look at', () => {
  const report = { ...NOTHING, inserted: 1, costChanged: 2, delisted: 3, rejected: 1, breached: 1 };
  expect(reportText({ ...report, belowCost: { WEBSITE: 0, SHOPEE: 4, LAZADA: 1 } })).toBe(
    '570 products read: 1 new, 2 with a new cost, 3 off sale. 1 product could not be read. ' +
      'Look at these: 4 prices on Shopee and 1 price on Lazada are below cost now, and 1 listing ' +
      'went over a limit.',
  );
  expect(reportText({ ...NOTHING, costChanged: 1, breached: 2 })).toBe(
    '570 products read: 1 with a new cost. Look at these: 2 listings went over a limit.',
  );
  expect(reportText({ ...NOTHING, costChanged: 1, belowCost: { WEBSITE: 1, SHOPEE: 0, LAZADA: 0 } })).toBe(
    '570 products read: 1 with a new cost. Look at these: 1 price on Website is below cost now.',
  );
});
