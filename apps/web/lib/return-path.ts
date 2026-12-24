/** Where to go if there is no page to return to. */
export const HOME = '/';

const BASE = 'http://app.invalid';

/** `next` if it is a page of this app, and otherwise the start page. Never an address elsewhere. */
export function returnPath(next: string | null | undefined): string {
  if (!next?.startsWith('/') || !URL.canParse(next, BASE)) return HOME;
  const { origin, pathname, search, hash } = new URL(next, BASE);
  // Read as a browser does: "/\evil.example" and "/x/..//evil.example" are other sites too.
  if (origin !== BASE || pathname.startsWith('//')) return HOME;
  if (/^\/(login|admin)(\/|$)/.test(pathname)) return HOME;
  return `${pathname}${search}${hash}`;
}

/** The login, which then returns to `from`. */
export function loginPath(from: Pick<Location, 'pathname' | 'search'>): string {
  const next = returnPath(`${from.pathname}${from.search}`);
  return next === HOME ? '/login' : `/login?${new URLSearchParams({ next })}`;
}
