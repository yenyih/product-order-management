/**
 * How long a bar is. This is the only place where an amount becomes a number: never show it, as the
 * text of the API is what counts.
 */
export const sizeOf = (value: string | number | null): number => Number(value ?? 0);

const STEPS = [1, 2, 5, 10];
const MOST_PARTS = 5;

/** Round numbers around `values` and zero, from the lowest to the highest, for an axis. */
export function scaleOf(values: number[]): number[] {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  if (low === high) return [0, 1];
  const rough = (high - low) / MOST_PARTS;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = STEPS.find((each) => each * power >= rough * (1 - 1e-9))! * power;
  const first = Math.floor(low / step + 1e-9);
  const last = Math.ceil(high / step - 1e-9);
  // Without what is left over from calculating with fractions, such as 0.30000000000000004.
  return Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  );
}
