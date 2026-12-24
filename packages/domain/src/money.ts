import { Decimal as BaseDecimal } from 'decimal.js';

// Own clone, so nobody's global decimal.js settings can change money maths.
const Money = BaseDecimal.clone({
  defaults: true,
  precision: 60,
  rounding: BaseDecimal.ROUND_HALF_UP,
});

const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/;

export type Decimal = BaseDecimal;

/** Any decimal.js-compatible instance, including Prisma's own Decimal class. */
export type DecimalLike = Pick<BaseDecimal, 'd' | 'e' | 's' | 'toString'>;

export function money(value: string | DecimalLike): Decimal {
  const isText = typeof value === 'string';
  if (isText ? !PLAIN_DECIMAL.test(value) : !BaseDecimal.isDecimal(value)) {
    throw new TypeError(`Not a money value: ${JSON.stringify(value)}`);
  }
  const result = new Money(value.toString());
  if (!result.isFinite()) throw new TypeError(`Not a finite money value: ${result}`);
  return result;
}

/** Only for numbers that arrived in parsed JSON. */
export function fromWireNumber(value: number): Decimal {
  if (!Number.isFinite(value)) throw new TypeError(`Not a finite number: ${String(value)}`);
  return new Money(String(value));
}

export function roundMyr(value: DecimalLike): Decimal {
  return money(value).toDecimalPlaces(2, BaseDecimal.ROUND_HALF_UP);
}

export function toText(value: DecimalLike): string {
  const rounded = roundMyr(value);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

/**
 * Splits `total` by `weights` in whole sen. Each share is rounded toward zero and the
 * leftover sen goes to the last item with a non-zero weight, so a zero-weight item gets
 * nothing. All-zero weights split equally, and the last item takes the leftover.
 */
export function allocate(total: DecimalLike, weights: DecimalLike[]): Decimal[] {
  const amount = money(total);
  if (amount.decimalPlaces() > 2) {
    throw new RangeError(`Total has more than 2 decimals: ${amount}`);
  }
  let parts = weights.map((weight) => money(weight));
  if (parts.some((part) => part.lessThan(0))) throw new RangeError('Weights cannot be negative');
  if (parts.length === 0) {
    if (!amount.isZero()) throw new RangeError('Cannot split an amount over no weights');
    return [];
  }
  if (parts.every((part) => part.isZero())) parts = parts.map(() => new Money(1));

  const sum = parts.reduce((running, part) => running.plus(part), new Money(0));
  const sen = amount.times(100);
  const shares = parts.map((part) => sen.times(part).dividedToIntegerBy(sum));
  const taker = parts.findLastIndex((part) => !part.isZero());
  const leftover = sen.minus(shares.reduce((running, share) => running.plus(share), new Money(0)));
  return shares.map((share, index) =>
    (index === taker ? share.plus(leftover) : share).dividedBy(100),
  );
}
