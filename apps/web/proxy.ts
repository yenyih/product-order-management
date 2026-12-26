import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';

/** Without encoded characters: the API has none in its addresses, and `..%2f` may leave /admin. */
const API_PATH = /^\/admin(\/[\w-]+)+$/;

/**
 * Sends /admin/* on to the API, and nothing else. For pages it makes the content security policy.
 * Next.js puts the nonce, which it finds in the request's header, on its own scripts.
 */
export function proxy(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;
  if (API_PATH.test(pathname)) {
    return NextResponse.rewrite(new URL(`${pathname}${search}`, process.env.API_URL));
  }

  const nonce = randomBytes(16).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const policy = [
    "default-src 'self'",
    // React's development build needs eval.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    // QR codes are drawn on our server, and are in the page itself.
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = { matcher: '/((?!_next/static/).*)' };
