import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { HttpMailer } from './mailer.js';

afterEach(() => vi.unstubAllEnvs());

it.each([301, 302, 303, 307, 308])(
  'does not take a %d as sent, and sends nothing to where it points',
  async (status) => {
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url!);
      if (request.url === '/mail') response.writeHead(status, { Location: '/elsewhere' });
      response.end();
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    vi.stubEnv('MAIL_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/mail`);
    try {
      await expect(
        new HttpMailer().send({ to: 'buyer@example.com', subject: 's', text: 't' }),
      ).rejects.toThrow(new RegExp(`^MAIL_HTTP_${status}$`));
      expect(paths).toEqual(['/mail']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);
