/**
 * Random numbers from 0 to 1 that repeat for the same seed (mulberry32). A failed test prints it;
 * set TEST_SEED to use it again.
 */
export function seeded(onTestFailed: (listener: () => void) => void) {
  const seed = Number(process.env.TEST_SEED ?? Date.now() % 2 ** 32);
  onTestFailed(() => console.error(`TEST_SEED=${seed}`));
  return randomFrom(seed);
}

/** The same numbers for the same seed. */
export function randomFrom(seed: number) {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = <T>(choices: readonly T[]): T => choices[Math.floor(random() * choices.length)]!;
  return { random, pick };
}
