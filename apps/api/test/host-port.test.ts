import { type AddressInfo, connect, createServer } from 'node:net';
import { expect, it } from 'vitest';
import { firstOutgoingPort, freeHostPort } from './helpers/host-port.js';

it('is one that no outgoing connection can hold', async () => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const outgoing = connect(port, '127.0.0.1');
  await new Promise((resolve) => outgoing.once('connect', resolve));
  const { localPort } = outgoing;
  outgoing.destroy();
  server.close();

  const ports = await Promise.all(Array.from({ length: 50 }, freeHostPort));
  expect(localPort).toBeGreaterThanOrEqual(firstOutgoingPort());
  expect(Math.max(...ports)).toBeLessThan(firstOutgoingPort());
  expect(Math.min(...ports)).toBeGreaterThan(1024);
});
