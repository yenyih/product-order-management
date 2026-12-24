import { describe, expect, it } from 'vitest';
import { loginPath, returnPath } from './return-path.ts';

describe('returnPath', () => {
  it.each(['/orders', '/orders?status=FAILED&cursor=a_b', '/refunds/1#credit', '/'])(
    'keeps the page %s',
    (path) => expect(returnPath(path)).toBe(path),
  );

  it.each([
    null,
    undefined,
    '',
    'orders',
    'https://evil.example/orders',
    '//evil.example',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/x/..//evil.example',
    '/.//evil.example',
    '/%2e%2e//evil.example',
    'javascript:alert(1)',
    ' /orders',
  ])('never goes elsewhere: %j', (next) => expect(returnPath(next)).toBe('/'));

  it.each(['/login', '/login?next=%2Forders', '/admin/auth/me', '/x/../admin/orders'])(
    'does not return to %s, which is no page to return to',
    (next) => expect(returnPath(next)).toBe('/'),
  );
});

describe('loginPath', () => {
  it('remembers the page with its filters', () => {
    const path = loginPath({ pathname: '/orders', search: '?status=FAILED&from=2026-01-01' });
    expect(path).toBe('/login?next=%2Forders%3Fstatus%3DFAILED%26from%3D2026-01-01');
    const next = new URL(path, 'http://app').searchParams.get('next');
    expect(returnPath(next)).toBe('/orders?status=FAILED&from=2026-01-01');
  });

  it('is plain from the start page and from the login itself', () => {
    expect(loginPath({ pathname: '/', search: '' })).toBe('/login');
    expect(loginPath({ pathname: '/login', search: '?next=%2Forders' })).toBe('/login');
  });
});
