'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { onBackFirst } from '@/lib/back-button';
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
 * "back", or by closing or reloading the tab, where the browser asks in its own words. Another query
 * of the same path leaves it too, as a screen may start anew with it. Only one that keeps what was
 * entered, whatever its query, says so with `staysWithQuery`. Belongs inside an `ActionArea`.
 */
export function UnsavedChanges({
  has,
  staysWithQuery = false,
}: {
  has: boolean;
  staysWithQuery?: boolean;
}) {
  const { open, close } = useActions();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const hasNow = useRef(has);
  const isLeaving = useRef(false);
  /** The page's own entry of the history, to put it back. The state is that of Next.js. */
  const here = useRef<{ href: string; state: unknown }>(null);
  useEffect(() => {
    here.current = { href: window.location.href, state: window.history.state };
  }, [pathname, search]);

  useEffect(() => {
    hasNow.current = has;
    if (!has) return;
    const onUnload = (event: BeforeUnloadEvent) => {
      // Not twice.
      if (!isLeaving.current) event.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [has]);

  useEffect(() => {
    const ask = (leave: () => void) => {
      open(
        <Dialog title="Leave without saving?" onClose={close}>
          <p className="mb-4">What you changed here is not saved, and is lost if you leave.</p>
          <div className="flex gap-2">
            <Button look="primary" onClick={close}>
              Stay
            </Button>
            <Button
              look="danger"
              onClick={() => {
                isLeaving.current = true;
                close();
                leave();
              }}
            >
              Leave
            </Button>
          </div>
        </Dialog>,
      );
    };
    const isLeft = (to: { pathname: string; search: string }) => {
      if (!hasNow.current || isLeaving.current || !here.current) return false;
      const from = new URL(here.current.href);
      return to.pathname !== from.pathname || (!staysWithQuery && to.search !== from.search);
    };
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a') : null;
      const href = link?.getAttribute('href');
      if (!href || (link!.target && link!.target !== '_self') || !isLeft(link!)) return;
      // Before the link itself hears of it.
      event.preventDefault();
      event.stopPropagation();
      ask(() => router.push(href));
    };
    /** "Back" has changed the address already, but not the page: Next.js must not hear of it. */
    const onBack = (event: PopStateEvent) => {
      if (!isLeft(window.location) || !here.current) return;
      event.stopImmediatePropagation();
      window.history.pushState(here.current.state, '', here.current.href);
      // From the entry that was just added to where "back" led.
      ask(() => window.history.back());
    };
    const mine: Guard = (leave) => {
      if (!hasNow.current || isLeaving.current) return void leave();
      ask(
        () =>
          void leave().then((hasWorked) => {
            // Still here, so the next one has to ask again.
            isLeaving.current = hasWorked;
          }),
      );
    };
    guard = mine;
    window.addEventListener('click', onClick, true);
    const endBack = onBackFirst(onBack);
    return () => {
      endBack();
      if (guard === mine) guard = null;
      window.removeEventListener('click', onClick, true);
    };
  }, [open, close, router, staysWithQuery]);
  return null;
}
