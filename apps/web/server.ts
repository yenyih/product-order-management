import { createServer } from 'node:http';
import next from 'next';
import { forwardedFor } from './lib/server/forwarded-for.ts';
import { keepLogsPrivate } from './lib/server/private-logs.ts';

// Runs the production build. `next start` can't be used, because it passes an X-Forwarded-For on
// as the client sent it: anyone could then choose the address that failed logins are counted by.

keepLogsPrivate(console);

// Not PORT: the root .env sets that for the API.
const port = Number(process.env.WEB_PORT || '3001');
// Read again by proxy.ts and the buyer's page. Checked here, so that a mistake shows at the start.
const { API_URL } = process.env;
if (!API_URL || !URL.canParse(API_URL) || new URL(API_URL).origin !== API_URL) {
  throw new Error('Invalid API_URL: use the address of the API, such as http://localhost:3000');
}

const app = next({ dev: false, dir: import.meta.dirname, port });
const handle = app.getRequestHandler();
await app.prepare();

const server = createServer((request, response) => {
  const { headers, socket } = request;
  headers['x-forwarded-for'] = forwardedFor(headers['x-forwarded-for'], socket.remoteAddress);
  // Next.js names the address that it rewrote to, which is no business of the browser's.
  const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => typeof response;
  response.writeHead = (...args: unknown[]) => {
    response.removeHeader('x-middleware-rewrite');
    return writeHead(...args);
  };
  void handle(request, response);
});
server.listen(port, () => console.log(`Web app listening on port ${port}`));

const stop = () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
