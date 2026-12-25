/**
 * Lets only `running` calls of `work` run at once in this process, and `waiting` more wait for them
 * in turn. Any other one throws what `refuse` makes, at once.
 */
export function atMost(running: number, waiting: number, refuse: () => Error) {
  let taken = 0;
  const queue: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (taken < running) taken += 1;
    // Whoever ends hands its place over, so `taken` stays the same.
    else if (queue.length < waiting) await new Promise<void>((resolve) => queue.push(resolve));
    else throw refuse();
    try {
      return await work();
    } finally {
      const next = queue.shift();
      if (next) next();
      else taken -= 1;
    }
  };
}
