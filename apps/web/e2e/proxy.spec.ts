import { randomUUID } from 'node:crypto';
import { type IncomingHttpHeaders, request } from 'node:http';
import { expect, test } from '@playwright/test';
import { loginOf } from './helpers.ts';

// What stands between the browser and the API: the rewrite of /admin, and the headers of the pages.

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

/** Sends the path exactly as given, unlike fetch, and from any address of this host. */
function send(
  path: string,
  {
    method = 'GET',
    from = '127.0.0.1',
    headers = {},
    body,
  }: { method?: string; from?: string; headers?: Record<string, string>; body?: object } = {},
): Promise<Answer> {
  const { port, host, origin } = new URL(process.env.E2E_WEB_URL!);
  return new Promise((resolve, reject) => {
    const sent = request(
      {
        host: '127.0.0.1',
        port,
        localAddress: from,
        method,
        path,
        headers: {
          host,
          ...(method !== 'GET' && { origin }),
          'content-type': 'application/json',
          ...headers,
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode!, headers: response.headers, text }),
        );
      },
    );
    sent.on('error', reject);
    sent.end(body && JSON.stringify(body));
  });
}

const codeOf = ({ text }: Answer) => (JSON.parse(text) as { code: string }).code;

test('failed logins count for the address that sent them, whatever the client claims', async () => {
  const email = `nobody-${randomUUID()}@example.com`;
  const failFrom = (from: string, claimed?: string) =>
    send('/admin/auth/login', {
      method: 'POST',
      from,
      headers: claimed ? { 'x-forwarded-for': claimed } : {},
      body: { email, password: 'a wrong password' },
    });

  const answers = await Promise.all(
    Array.from({ length: 10 }, (_, index) => failFrom('127.0.0.2', `203.0.113.${index}`)),
  );
  expect(answers.map(codeOf)).toEqual(Array(10).fill('WRONG_LOGIN'));

  const eleventh = await failFrom('127.0.0.2', '203.0.113.99');
  expect([eleventh.status, codeOf(eleventh)]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
  // Claiming the address of the one that is locked out changes nothing either.
  expect(codeOf(await failFrom('127.0.0.3', '127.0.0.2'))).toBe('WRONG_LOGIN');
  expect(codeOf(await failFrom('127.0.0.2'))).toBe('TOO_MANY_ATTEMPTS');
});

test('the cookie comes through as the API set it, and other sites cannot use it', async () => {
  const login = await send('/admin/auth/login', { method: 'POST', body: loginOf('admin') });
  expect(login.status).toBe(200);
  const [cookie] = login.headers['set-cookie']!;
  expect(cookie).toMatch(
    /^__Host-session=[\w-]{43}; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax; Secure$/,
  );

  const headers = { cookie: cookie!.split(';', 1)[0]! };
  const me = await send('/admin/auth/me', { headers });
  expect(me.status).toBe(200);
  expect(me.headers['cache-control']).toBe('no-store');

  const write = `/admin/refunds/${randomUUID()}/reject`;
  const body = { reason: 'x' };
  const elsewhere = { ...headers, origin: 'https://evil.example' };
  const refused = await send(write, { method: 'POST', headers: elsewhere, body });
  expect([refused.status, codeOf(refused)]).toEqual([403, 'WRONG_ORIGIN']);
  expect((await send(write, { method: 'POST', headers, body })).status).toBe(404);

  await send('/admin/auth/logout', { method: 'POST', headers });
  expect((await send('/admin/auth/me', { headers })).status).toBe(401);
});

test('nothing of the API is reached but /admin', async () => {
  const paths = [
    '/health',
    '/v1/orders/1',
    `/v1/order-page/${'a'.repeat(43)}`,
    '/webhooks/provider',
    '/admin/../health',
    '/admin/%2e%2e/health',
    '/admin/..%2fhealth',
    '/admin%2f..%2fhealth',
    '/admin//..//health',
    '//admin/../health',
  ];
  const answers = await Promise.all(paths.map((path) => send(path)));
  answers.forEach(({ headers, text }, index) => {
    // The API answers with JSON, always.
    expect(headers['content-type'] ?? '', paths[index]).not.toContain('json');
    expect(text, paths[index]).not.toContain('"status"');
  });
});

test('pages come with headers that keep them private', async () => {
  const paths = ['/login', '/', '/no-such-page', `/order/${'a'.repeat(43)}`];
  const answers = await Promise.all(paths.map((path) => send(path)));
  answers.forEach(({ headers }, index) => {
    const path = paths[index];
    const policy = String(headers['content-security-policy']);
    expect(policy, path).toContain("frame-ancestors 'none'");
    expect(policy, path).toMatch(/script-src 'self' 'nonce-[\w+/=]+' 'strict-dynamic';/);
    expect(policy, path).not.toMatch(/unsafe|https?:/);
    expect(headers['cache-control'], path).toContain('no-store');
    expect(headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': path!.startsWith('/order/') ? 'no-referrer' : 'same-origin',
    });
    expect(headers, path).not.toHaveProperty('x-powered-by');
  });
  expect(answers.map(({ status }) => status)).toEqual([200, 200, 404, 404]);
});

test('no answer names the address of the API', async () => {
  const { host } = new URL(process.env.E2E_API_URL!);
  const answers = await Promise.all(['/admin/auth/me', '/login'].map((path) => send(path)));
  answers.forEach((answer) => expect(JSON.stringify(answer)).not.toContain(host));
});
