import { money, roundMyr, toText } from '@esim/domain';
import { expect, it } from 'vitest';
import { Prisma } from '../src/generated/prisma/client.js';

it('accepts the Decimal class Prisma returns for money columns', () => {
  const fromPrisma = new Prisma.Decimal('17.285');

  expect(money(fromPrisma).times(3).toString()).toBe('51.855');
  expect(roundMyr(fromPrisma).toString()).toBe('17.29');
  expect(toText(fromPrisma)).toBe('17.29');
});
