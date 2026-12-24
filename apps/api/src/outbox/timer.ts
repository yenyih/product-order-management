import { Logger } from '@nestjs/common';

const logger = new Logger('Timer');

/**
 * Runs `run` now, then again `everyMs` after each run ends, so runs never overlap. A run that
 * resolves to `true` has more to do, and the next one follows at once. The returned function
 * stops it and waits for the current run.
 */
export function startTimer(
  name: string,
  everyMs: number,
  run: () => Promise<unknown>,
): () => Promise<void> {
  let stopped = false;
  let next: NodeJS.Timeout | undefined;

  const tick = async () => {
    let more = false;
    try {
      more = (await run()) === true;
    } catch (error) {
      logger.error(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (stopped) return;
    next = setTimeout(() => {
      current = tick();
    }, more ? 0 : everyMs);
  };
  let current = tick();

  return async () => {
    stopped = true;
    clearTimeout(next);
    await current;
  };
}
