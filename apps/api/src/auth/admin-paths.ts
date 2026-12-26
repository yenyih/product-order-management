import type { Access } from './session.guard.js';

/** The only routes under /admin that need no permission. */
const WITHOUT_PERMISSION: Record<string, Access> = {
  'POST /admin/auth/login': 'ANYONE',
  'POST /admin/auth/logout': 'ANYONE',
  'GET /admin/auth/me': 'SIGNED_IN',
};

/**
 * One spelling for all that the router takes for the same path: any letter case, a slash at the end
 * or not, and encoded characters. Only ASCII is decoded, as "admin" and "/" need no more.
 */
export const normalPath = (path: string): string =>
  `/${path}`
    .replace(/%([0-7][\da-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\/{2,}/g, '/')
    .replace(/(?!^)\/$/, '')
    .toLowerCase();

/** Whether a route with this access is open although its path, or the request's, is under /admin. */
export function isOpenAdminPath(method: string, path: string, access: Access | undefined): boolean {
  const normal = normalPath(path);
  if (normal !== '/admin' && !normal.startsWith('/admin/')) return false;
  if (access !== undefined && access !== 'ANYONE' && access !== 'SIGNED_IN') return false;
  // Express answers HEAD with the route for GET.
  const route = `${method === 'HEAD' ? 'GET' : method} ${normal}`;
  return access === undefined || WITHOUT_PERMISSION[route] !== access;
}
