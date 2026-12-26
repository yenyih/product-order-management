'use client';

import { useRef, useState } from 'react';

/**
 * Runs `work` when asked, never twice at once. `run` resolves to whether it worked; if not, `error`
 * says why, until the next try.
 */
export function useAction(work: () => Promise<unknown>) {
  const [state, setState] = useState<{ busy: boolean; error: unknown }>({
    busy: false,
    error: null,
  });
  // A second click can come before the first one has disabled the button.
  const isRunning = useRef(false);
  const run = async (): Promise<boolean> => {
    if (isRunning.current) return false;
    isRunning.current = true;
    setState({ busy: true, error: null });
    try {
      await work();
      setState({ busy: false, error: null });
      return true;
    } catch (error) {
      setState({ busy: false, error });
      return false;
    } finally {
      isRunning.current = false;
    }
  };
  return { ...state, run, forget: () => setState({ busy: false, error: null }) };
}
