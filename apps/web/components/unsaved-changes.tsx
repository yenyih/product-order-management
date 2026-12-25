'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { Dialog, useActions } from './actions';
import { Button } from './button';

/** Asks about unsaved changes, if there are any, before it does `leave`. */
type Guard = (leave: () => Promise<boolean>) => void;
let guard: Guard | null = null;

/**
 * For leaving the page by something that is no link, and that can't wait for the browser's own
 * question, such as logging out. `leave` resolves to whether it worked.
 */
export function askBeforeLeaving(leave: () => Promise<boolean>): void {
  if (guard) guard(leave);
  else void leave();
}

/**
 * Asks before the page is left while `has` says that something on it isn't saved: by a link, by
 * "back", or by closing or reloading the tab, where the browser asks in its own words. Belongs
 * inside an `ActionArea`.
 */
export function UnsavedChanges({ has }: { has: boolean }) {
  const { open, close } = useActions();
  const router = useRouter();
  const hasNow = useRef(has);
  // An entry of the history on top of the page's own, with the same address. "Back" then stays on
  // this page, which is the only way to ask before it is left.
  const hasEntry = useRef(false);
  const isLeaving = useRef(false);

  useEffect(() => {
    hasNow.current = has;
    if (!has) return;
    if (!hasEntry.current) {
      window.history.pushState(null, '', window.location.href);
      hasEntry.current = true;
    }
    const onUnload = (event: BeforeUnloadEvent) => {
      // Not twice.
      if (!isLeaving.current) event.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [has]);

  useEffect(() => {
    const ask = (leave: () => void, stay: () => void) => {
      const answer = (then: () => void) => {
        close();
        then();
      };
      open(
        <Dialog title="Leave without saving?" onClose={() => answer(stay)}>
          <p className="mb-4">What you changed here is not saved, and is lost if you leave.</p>
          <div className="flex gap-2">
            <Button look="primary" onClick={() => answer(stay)}>
              Stay
            </Button>
            <Button
              look="danger"
              onClick={() => {
                isLeaving.current = true;
                answer(leave);
              }}
            >
              Leave
            </Button>
          </div>
        </Dialog>,
      );
    };
    const onClick = (event: MouseEvent) => {
      if (!hasNow.current || isLeaving.current || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      const href = link?.getAttribute('href');
      if (!href || (link!.target && link!.target !== '_self')) return;
      // Before the link itself hears of it.
      event.preventDefault();
      event.stopPropagation();
      ask(
        // In place of the extra entry, so that "back" leads here with one press.
        () => router.replace(href),
        () => {},
      );
    };
    const onBack = () => {
      if (!hasEntry.current || isLeaving.current) return;
      hasEntry.current = false;
      if (!hasNow.current) return window.history.back();
      ask(
        () => window.history.back(),
        () => {
          window.history.pushState(null, '', window.location.href);
          hasEntry.current = true;
        },
      );
    };
    const mine: Guard = (leave) => {
      if (!hasNow.current || isLeaving.current) return void leave();
      ask(
        () =>
          void leave().then((hasWorked) => {
            // Still here, so the next one has to ask again.
            isLeaving.current = hasWorked;
          }),
        () => {},
      );
    };
    guard = mine;
    window.addEventListener('click', onClick, true);
    window.addEventListener('popstate', onBack);
    return () => {
      if (guard === mine) guard = null;
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('popstate', onBack);
    };
  }, [open, close, router]);
  return null;
}
