import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { expect, it } from 'vitest';
import { withAddresses } from '../../../scripts/local-env.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const PORTS = {
  POSTGRES_HOST_PORT: ['5433', '25433'],
  VALKEY_HOST_PORT: ['6380', '26380'],
  API_HOST_PORT: ['3000', '23000'],
  WEB_HOST_PORT: ['3001', '23001'],
  MOCKS_HOST_PORT: ['4000', '24000'],
} as const;

/** A copy of .env.example as the README says, with these ports changed and nothing else. */
async function envFile(changed: (keyof typeof PORTS)[]): Promise<string> {
  const example = await readFile(join(ROOT, '.env.example'), 'utf8');
  return changed.reduce((text, name) => {
    const line = `${name}=${PORTS[name][0]}\n`;
    expect(text).toContain(line);
    return text.replace(line, `${name}=${PORTS[name][1]}\n`);
  }, example);
}
const ALL = Object.keys(PORTS) as (keyof typeof PORTS)[];
/** Changing one port must change that one and no other, so each is tried alone, too. */
const CASES = [ALL, ...ALL.map((name) => [name])];
const portOf = (changed: string[], name: keyof typeof PORTS) =>
  PORTS[name][changed.includes(name) ? 1 : 0];

it.each(CASES)('gives pnpm dev addresses with the ports of .env (%s)', async (...changed) => {
  const env = withAddresses(parseEnv(await envFile(changed)));
  const port = (name: keyof typeof PORTS) => portOf(changed, name);
  const [api, web, mocks] = [port('API_HOST_PORT'), port('WEB_HOST_PORT'), port('MOCKS_HOST_PORT')];
  expect(env).toMatchObject({
    DATABASE_URL: `postgresql://esim:esim-local-only@localhost:${port('POSTGRES_HOST_PORT')}/esim`,
    VALKEY_URL: `redis://localhost:${port('VALKEY_HOST_PORT')}`,
    PORT: api,
    WEB_PORT: web,
    MOCKS_PORT: mocks,
    API_URL: `http://localhost:${api}`,
    WEB_ORIGIN: `http://localhost:${web}`,
    ORDER_PAGE_URL: `http://localhost:${web}/order`,
    PROVIDER_BASE_URL: `http://localhost:${mocks}/openapi`,
    SHOPEE_BASE_URL: `http://localhost:${mocks}/shopee`,
    LAZADA_BASE_URL: `http://localhost:${mocks}/lazada/rest`,
    LAZADA_AUTH_URL: `http://localhost:${mocks}/lazada/rest`,
    MAIL_URL: `http://localhost:${mocks}/mail`,
    PROVIDER_WEBHOOK_URL: `http://localhost:${api}/webhooks/provider`,
    SHOPEE_PUSH_URL: `http://localhost:${api}/webhooks/shopee`,
    LAZADA_PUSH_URL: `http://localhost:${api}/webhooks/lazada`,
  });
});

it('leaves an address alone that is set', () => {
  expect(withAddresses({ WEB_HOST_PORT: '23001', WEB_ORIGIN: 'https://office.example.com' })).toMatchObject(
    { WEB_ORIGIN: 'https://office.example.com', ORDER_PAGE_URL: 'https://office.example.com/order' },
  );
});

interface Service {
  environment?: Record<string, string>;
  ports?: { published: string }[];
}

it.each(CASES)('gives Compose addresses with the ports of .env (%s)', async (...changed) => {
  const folder = await mkdtemp(join(tmpdir(), 'ports-'));
  try {
    const file = join(folder, 'env');
    await writeFile(file, await envFile(changed));
    // Without this process's own variables, which would win.
    const { PATH, HOME } = process.env;
    const args = ['compose', '--env-file', file, '--profile', 'demo', 'config', '--format', 'json'];
    const { stdout } = await promisify(execFile)('docker', args, { cwd: ROOT, env: { PATH, HOME } });
    const { services } = JSON.parse(stdout) as { services: Record<string, Service> };
    const published = (name: string) => services[name]!.ports!.map((port) => port.published);
    expect(published('postgres')).toEqual([portOf(changed, 'POSTGRES_HOST_PORT')]);
    expect(published('valkey')).toEqual([portOf(changed, 'VALKEY_HOST_PORT')]);
    expect(published('api')).toEqual([portOf(changed, 'API_HOST_PORT')]);
    expect(published('web')).toEqual([portOf(changed, 'WEB_HOST_PORT')]);
    expect(published('mocks')).toEqual([portOf(changed, 'MOCKS_HOST_PORT')]);
    const web = `http://localhost:${portOf(changed, 'WEB_HOST_PORT')}`;
    for (const name of ['api', 'worker']) {
      expect(services[name]!.environment).toMatchObject({
        WEB_ORIGIN: web,
        ORDER_PAGE_URL: `${web}/order`,
      });
    }
    expect(services.demo!.environment).toMatchObject({ WEB_ORIGIN: web });
  } finally {
    await rm(folder, { recursive: true });
  }
});
