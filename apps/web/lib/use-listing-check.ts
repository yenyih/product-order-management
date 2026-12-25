'use client';

import { useCallback, useEffect, useState } from 'react';
import { type Check, checkListing } from './endpoints/listings.ts';

const PAUSE_MS = 400;

type Body = Parameters<typeof checkListing>[0];

interface Result {
  of: object;
  answer?: Check;
  error?: unknown;
}

/**
 * What the API says about `body`, a short pause after its last change. It is asked again when
 * `basis`, the products on the screen, is another one. `answer` and `error` are about what is there
 * now: neither is there while that is being checked.
 */
export function useListingCheck(body: Body, basis: object) {
  const key = JSON.stringify(body);
  const [round, setRound] = useState({});
  const [result, setResult] = useState<Result>();
  const [asked, setAsked] = useState({ key, basis, round });
  // A new object each time something changed, so that an answer can say what it is about.
  if (asked.key !== key || asked.basis !== basis || asked.round !== round) {
    setAsked({ key, basis, round });
  }
  useEffect(() => {
    let isOver = false;
    const timer = setTimeout(() => {
      checkListing(JSON.parse(asked.key) as Body).then(
        (answer) => !isOver && setResult({ of: asked, answer }),
        (error: unknown) => !isOver && setResult({ of: asked, error }),
      );
    }, PAUSE_MS);
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [asked]);
  const isCurrent = result?.of === asked;
  return {
    answer: isCurrent ? result.answer : undefined,
    error: isCurrent ? result.error : undefined,
    /** Asks once more about the same. */
    again: useCallback(() => setRound({}), []),
  };
}
