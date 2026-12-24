'use client';

import { useEffect } from 'react';
import { useActions } from './actions';

const EVERY_MS = 4000;
const FOR_AT_MOST_MS = 10 * 60_000;

/**
 * Reads the page's data again every few seconds, while `isWaiting` says that something is on its
 * way and for 10 minutes at most. Not while the tab is hidden, and not while a dialog is open, so
 * that nothing changes behind what someone is deciding. Belongs inside an `ActionArea`.
 */
export function LookAgain({ isWaiting }: { isWaiting: boolean }) {
  const { reload, isDeciding } = useActions();
  useEffect(() => {
    if (!isWaiting) return;
    const since = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - since >= FOR_AT_MOST_MS) clearInterval(timer);
      else if (document.visibilityState === 'visible' && !isDeciding()) void reload();
    }, EVERY_MS);
    return () => clearInterval(timer);
  }, [isWaiting, reload, isDeciding]);
  return null;
}
