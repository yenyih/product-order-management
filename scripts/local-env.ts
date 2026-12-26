// For running outside Docker: `node scripts/local-env.ts <command...>` runs a command with the
// variables of .env, and with those that follow from the ports and the database's login. A value
// that is set already, in the shell or in .env, wins. docker-compose.yml builds its own.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';

type Env = Record<string, string | undefined>;

/** `env` with what its ports lead to. An empty value counts as not set. */
export function withAddresses(env: Env): Env {
  const get = (name: string, fallback: string) => env[name] || fallback;
  const [api, web, mocks] = [
    get('API_HOST_PORT', '3000'),
    get('WEB_HOST_PORT', '3001'),
    get('MOCKS_HOST_PORT', '4000'),
  ];
  const login = [get('POSTGRES_USER', 'esim'), get('POSTGRES_PASSWORD', 'esim-local-only')]
    .map(encodeURIComponent)
    .join(':');
  const database = `localhost:${get('POSTGRES_HOST_PORT', '5433')}/${get('POSTGRES_DB', 'esim')}`;
  const apiUrl = `http://localhost:${api}`;
  const mocksUrl = `http://localhost:${mocks}`;
  const webOrigin = get('WEB_ORIGIN', `http://localhost:${web}`);
  const addresses = {
    DATABASE_URL: `postgresql://${login}@${database}`,
    VALKEY_URL: `redis://localhost:${get('VALKEY_HOST_PORT', '6380')}`,
    PORT: api,
    WEB_PORT: web,
    MOCKS_PORT: mocks,
    API_URL: apiUrl,
    WEB_ORIGIN: webOrigin,
    ORDER_PAGE_URL: `${webOrigin}/order`,
    PROVIDER_BASE_URL: `${mocksUrl}/openapi`,
    SHOPEE_BASE_URL: `${mocksUrl}/shopee`,
    LAZADA_BASE_URL: `${mocksUrl}/lazada/rest`,
    LAZADA_AUTH_URL: `${mocksUrl}/lazada/rest`,
    MAIL_URL: `${mocksUrl}/mail`,
    PROVIDER_WEBHOOK_URL: `${apiUrl}/webhooks/provider`,
    SHOPEE_PUSH_URL: `${apiUrl}/webhooks/shopee`,
    LAZADA_PUSH_URL: `${apiUrl}/webhooks/lazada`,
  };
  return {
    ...env,
    ...Object.fromEntries(Object.entries(addresses).map(([name, value]) => [name, get(name, value)])),
  };
}

if (import.meta.main) {
  const file = new URL('../.env', import.meta.url);
  if (existsSync(file)) process.loadEnvFile(file);
  const [command = '', ...args] = process.argv.slice(2);
  const child = spawn(command, args, { stdio: 'inherit', env: withAddresses(process.env) });
  // The terminal sends Ctrl+C to the command too. This only waits until it has ended.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  child.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    process.exitCode = code ?? 128 + constants.signals[signal!];
  });
}
