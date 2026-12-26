/** An address that was asked for, and that the page does not have yet. */
interface Asked {
  pathname: string;
  search: string;
}

// One for the whole app, as every part of a page has to build on the same.
let waiting: Asked[] = [];
let lastSeen = '';
const listeners = new Set<() => void>();

const hrefOf = ({ pathname, search }: Asked) => `${pathname}?${search}`;

function change(next: Asked[]) {
  waiting = next;
  listeners.forEach((listener) => listener());
}

/** The latest one asked for, or null if the address is up to date. */
export const asked = (): Asked | null => waiting.at(-1) ?? null;

export function askFor(href: string): void {
  const [pathname = '', search = ''] = href.split('?');
  change([...waiting, { pathname, search }]);
}

/**
 * What the address is now. If it is one that was asked for, those before it are done with. Any
 * other came from somewhere else, such as a link, and then nothing is waited for any more.
 */
export function seeAddress(pathname: string, search: string): void {
  const href = hrefOf({ pathname, search });
  const latest = asked();
  const isNews = href !== lastSeen;
  lastSeen = href;
  if (!latest) return;
  if (hrefOf(latest) === href) return change([]);
  if (!isNews) return;
  const index = waiting.findIndex((each) => hrefOf(each) === href);
  change(index === -1 ? [] : waiting.slice(index + 1));
}

/** "Back" and "forward" win over what is still on its way. */
const forget = () => change([]);

export function onAsked(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('popstate', forget);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener('popstate', forget);
    // The list was left, and with it what it was still to show.
    waiting = [];
  };
}
