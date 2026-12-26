'use client';

import { useCallback, useEffect, useState } from 'react';

const PAUSE_MS = 400;

interface Result<T> {
  of: object;
  answer?: T;
  error?: unknown;
}

/**
 * What the API says about `question`, a short pause after its last change. It is asked again when
 * `basis`, what else is on the screen, is another one. `answer` and `error` are about what is there
 * now: neither is there while that is being checked. `ask` must stay the same function.
 */
export function useCheck<T>(question: string, basis: unknown, ask: (question: string) => Promise<T>) {
  const [round, setRound] = useState({});
  const [result, setResult] = useState<Result<T>>();
  const [asked, setAsked] = useState({ question, basis, round });
  // A new object each time something changed, so that an answer can say what it is about.
  if (asked.question !== question || asked.basis !== basis || asked.round !== round) {
    setAsked({ question, basis, round });
  }
  useEffect(() => {
    let isOver = false;
    const timer = setTimeout(() => {
      ask(asked.question).then(
        (answer) => !isOver && setResult({ of: asked, answer }),
        (error: unknown) => !isOver && setResult({ of: asked, error }),
      );
    }, PAUSE_MS);
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [asked, ask]);
  const isCurrent = result?.of === asked;
  return {
    answer: isCurrent ? result.answer : undefined,
    error: isCurrent ? result.error : undefined,
    /** Asks once more about the same. */
    again: useCallback(() => setRound({}), []),
  };
}
