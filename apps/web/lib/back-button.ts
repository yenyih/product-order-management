type Listener = (event: PopStateEvent) => void;

let first: Listener | null = null;

/**
 * Tells `listener` about "back" and "forward" before Next.js hears of them, so that it can keep them
 * from it. All listeners of a window are told in the order in which they were added, also those that
 * capture, so this has to be the first: see instrumentation-client.ts. Returns how to end it.
 */
export function onBackFirst(listener: Listener): () => void {
  first = listener;
  return () => {
    if (first === listener) first = null;
  };
}

export const hearBack: Listener = (event) => first?.(event);
