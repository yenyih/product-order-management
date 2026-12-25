'use client';

import { useEffect } from 'react';
import { useActions } from './actions';

const EVERY_MS = 4000;
const FOR_AT_MOST_MS = 10 * 60_000;

/**
 * Reads the page's data again while `isWaiting` says that something is on its way, for 10 minutes
 * at most: a few seconds after the last look has ended, so that a slow answer is waited for and no
 * looks pile up. Not while the tab is hidden, and not while a dialog is open, so that nothing
 * changes behind what someone is deciding. Belongs inside an `ActionArea`. `onStop` is told once the
 * 10 minutes are over; with another `key` it starts anew.
 */
export function LookAgain({ isWaiting, onStop }: { isWaiting: boolean; onStop?: () => void }) {
  const { reload, isDeciding } = useActions();
  useEffect(() => {
    if (!isWaiting) return;
    const since = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isLooking = false;
    let isOver = false;
    const wait = () => {
      clearTimeout(timer);
      if (isOver || isLooking || document.visibilityState !== 'visible') return;
      timer = setTimeout(look, EVERY_MS);
    };
    const look = () => {
      if (Date.now() - since >= FOR_AT_MOST_MS) return onStop?.();
      if (isDeciding()) return wait();
      isLooking = true;
      void reload().finally(() => {
        isLooking = false;
        wait();
      });
    };
    // Stops the waiting when the tab is hidden, and starts it again when it is shown.
    document.addEventListener('visibilitychange', wait);
    wait();
    return () => {
      isOver = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wait);
    };
  }, [isWaiting, onStop, reload, isDeciding]);
  return null;
}
