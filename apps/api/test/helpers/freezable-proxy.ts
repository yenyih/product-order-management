import { type AddressInfo, type Socket, connect, createServer } from 'node:net';

export interface FreezableProxy {
  /** `target` with its host and port replaced by the proxy's. */
  url: string;
  /** Keeps connections open but stops passing data, like a hung server. */
  freeze: () => void;
  close: () => void;
}

export async function startFreezableProxy(target: string): Promise<FreezableProxy> {
  const upstreamUrl = new URL(target);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(upstreamUrl.port), upstreamUrl.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.href,
    freeze: () => {
      for (const socket of sockets) socket.unpipe().pause();
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
