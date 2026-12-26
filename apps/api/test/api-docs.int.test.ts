import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { OpenAPIObject } from '@nestjs/swagger';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { normalPath } from '../src/auth/admin-paths.js';
import { can } from '../src/auth/permissions.js';
import { apiDocument } from '../src/http/api-docs.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { freeHostPort } from './helpers/host-port.js';
import { signIn } from './helpers/staff.js';

let testApp: TestApp;
let document: OpenAPIObject;

beforeAll(async () => {
  testApp = await startTestApp();
  document = apiDocument(testApp.app);
});

afterAll(async () => {
  await testApp?.close();
});

type Method = 'get' | 'post' | 'put';
interface Operation {
  method: Method;
  path: string;
  description: string;
  security?: Record<string, string[]>[];
  parameters: { in: string; name: string; required?: boolean; schema: Record<string, unknown> }[];
  requestBody?: { content: Record<string, { schema: { properties?: Record<string, unknown> } }> };
  responses: Record<string, unknown>;
}
const operations = () =>
  Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, operation]) => ({ path, method, ...operation }) as Operation),
  );
const find = (method: Method, path: string) => {
  const found = operations().find((each) => each.method === method && each.path === path);
  if (!found) throw new Error(`No ${method} ${path}`);
  return found;
};

/** As Express has them. */
const registered = () => {
  const { router } = testApp.app.getHttpAdapter().getInstance() as {
    router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] };
  };
  return router.stack
    .flatMap(({ route }) =>
      // Not Nest's own, which its middleware runs on.
      route && route.path !== '/{*splat}' ? Object.keys(route.methods).map((method) => `${method} ${route.path}`) : [],
    )
    .sort();
};

describe('the API docs', () => {
  it('have every route, and no other', () => {
    const described = operations().map(
      ({ method, path }) => `${method} ${path.replace(/\{(\w+)\}/g, ':$1')}`,
    );
    expect(described.length).toBeGreaterThan(50);
    expect(described.sort()).toEqual(registered());
  });

  it('say who may call each route', async () => {
    expect(find('get', '/admin/orders')).toMatchObject({
      description: 'Needs the permission `orders.view`: ADMIN, OPERATIONS, FINANCE.',
      security: [{ session: [] }],
    });
    expect(find('post', '/v1/orders')).toMatchObject({
      description: expect.stringContaining('website'),
      security: [{ websiteKey: [] }],
    });
    for (const [path, text] of [
      ['/webhooks/provider', 'Signed webhook'],
      ['/webhooks/shopee', 'Signed webhook'],
      ['/webhooks/lazada', 'Signed webhook'],
    ] as const) {
      expect(find('post', path).description).toContain(text);
    }
    expect(find('get', '/v1/order-page/{token}').description).toContain('Public link');
    expect(find('get', '/health').description).toBe('For anyone.');
    expect(find('post', '/admin/auth/login').security).toBeUndefined();
    const isStaff = ({ path }: Operation) => normalPath(path).startsWith('/admin/');
    expect(operations().filter((each) => !isStaff(each) && each.security?.[0]?.session)).toEqual([]);
  });

  it('are right about that: a role without the permission is refused, as described', async () => {
    const finance = await signIn(testApp.app, testApp.db, 'FINANCE');
    const needing = operations().filter(({ description }) => description.startsWith('Needs the permission'));
    const id = '0199a2aa-1e2d-776c-84aa-18cae4812c25';
    const refused = needing.filter(({ description }) => !description.includes('FINANCE'));
    expect(refused.length).toBeGreaterThan(20);
    expect(can('FINANCE', 'prices.edit')).toBe(false);
    const statuses = await Promise.all(
      refused.map(async ({ method, path, responses }) => {
        const address = path.replace(/\{\w+\}/g, id);
        const reply = method === 'get' ? await finance.get(address) : await finance[method](address, {});
        return [reply.body.code, Object.keys(responses).includes('403')];
      }),
    );
    expect(new Set(statuses.map(String))).toEqual(new Set(['FORBIDDEN,true']));
  });

  it('show the input that the route checks', () => {
    const list = find('get', '/admin/orders').parameters;
    expect(list.find(({ name }) => name === 'status')).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'string', enum: expect.arrayContaining(['NEEDS_ATTENTION']) },
    });
    const { schema } = find('post', '/v1/orders').requestBody!.content['application/json']!;
    expect(schema).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['orderId', 'items']),
      additionalProperties: false,
    });
    expect(schema.properties!.items).toMatchObject({ type: 'array', minItems: 1 });
    const detail = find('get', '/admin/orders/{id}').parameters;
    expect(detail).toEqual([
      expect.objectContaining({ name: 'id', in: 'path', schema: expect.objectContaining({ format: 'uuid' }) }),
    ]);
    expect(Object.keys(find('get', '/admin/orders/{id}').responses).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
    ]);
  });

  it('have an input for every route that takes one', () => {
    const empty = operations()
      .filter(({ path }) => !path.startsWith('/webhooks/'))
      .filter(({ parameters, requestBody }) => {
        const schemas = [
          ...parameters.map(({ schema }) => schema),
          ...(requestBody ? [requestBody.content['application/json']!.schema] : []),
        ];
        return schemas.some((schema) => !schema || Object.keys(schema).length === 0);
      })
      .map(({ method, path }) => `${method} ${path}`);
    expect(empty).toEqual([]);
  });

  it('are right that a thing that is not there is a 404', async () => {
    const admin = await signIn(testApp.app, testApp.db, 'ADMIN');
    const id = '0199a2aa-1e2d-776c-84aa-18cae4812c25';
    const simple = operations().filter(
      ({ path, requestBody }) => path.startsWith('/admin/') && path.includes('{id}') && !requestBody,
    );
    expect(simple.length).toBeGreaterThan(8);
    const replies = await Promise.all(
      simple.map(async ({ method, path, responses }) => {
        const address = path.replace(/\{\w+\}/g, id);
        const { status } = method === 'get' ? await admin.get(address) : await admin[method](address, {});
        return `${method} ${path}: ${status}, ${'404' in responses}`;
      }),
    );
    expect(replies.filter((each) => !each.endsWith(': 404, true'))).toEqual([]);
  });
});

it('do not promise a 404 where the address can only name what is there', () => {
  const { parameters, responses } = find('put', '/admin/settings/channels/{channel}');
  expect(parameters[0]!.schema.enum).toEqual(expect.arrayContaining(['SHOPEE']));
  expect(Object.keys(responses)).toContain('400');
  expect(Object.keys(responses)).not.toContain('404');
});

describe('what is wrong in the address', () => {
  it('is said before what is wrong in the body, on every route', async () => {
    const admin = await signIn(testApp.app, testApp.db, 'ADMIN');
    const both = operations().filter(
      ({ path, requestBody }) => path.includes('{') && requestBody && !path.startsWith('/webhooks/'),
    );
    expect(both.length).toBeGreaterThan(15);
    const replies = await Promise.all(
      both.map(async ({ method, path }) => {
        const address = path.replace(/\{\w+\}/g, 'not.an.id');
        const byKey = () =>
          request(testApp.app.getHttpServer())
            .post(address)
            .set('x-api-key', process.env.WEBSITE_API_KEY!)
            .send({ unknown: 1 });
        const { status, body } = path.startsWith('/admin/')
          ? await admin[method as 'post'](address, { unknown: 1 })
          : await byKey();
        const details = (body.details as { path: string; message: string }[] | undefined) ?? [];
        return [path, status, body.code, ...details.map((each) => `${each.path}: ${each.message}`)];
      }),
    );
    const isStaff = (path: unknown) => String(path).startsWith('/admin/');
    // One line, about the id. The body would have several, with the names of its fields.
    expect(
      replies.filter(
        ([path, ...said]) =>
          isStaff(path) &&
          !/^400,INVALID_INPUT,: Invalid (UUID|option: [^,]*)$/.test(said.join()),
      ),
    ).toEqual([]);
    expect(replies.filter(([path]) => !isStaff(path))).toEqual([
      ['/v1/orders/{id}/refunds', 404, 'ORDER_NOT_FOUND'],
    ]);
  });

  it('is said only to whoever may use the route', async () => {
    const url = '/admin/orders/not.an.id/close-held-units';
    const finance = await signIn(testApp.app, testApp.db, 'FINANCE');
    expect((await finance.post(url, {})).body.code).toBe('FORBIDDEN');
    expect((await request(testApp.app.getHttpServer()).post(url).send({})).status).toBeGreaterThan(400);
    const website = await request(testApp.app.getHttpServer()).post('/v1/orders/not.an.id/refunds').send({});
    expect(website.status).toBe(401);
  });
});

describe('where the API docs are', () => {
  /** What the real process answers. */
  async function ask(env: NodeJS.ProcessEnv) {
    const port = await freeHostPort();
    const child = spawn(
      process.execPath,
      ['--import', './test/helpers/swc-register.ts', 'src/main.ts'],
      { env: { ...process.env, PORT: String(port), ...env }, stdio: 'ignore' },
    );
    try {
      const url = `http://127.0.0.1:${port}`;
      await vi.waitFor(async () => expect((await request(url).get('/health')).status).toBe(200), 20_000);
      const [page, json] = [await request(url).get('/docs'), await request(url).get('/docs-json')];
      return { page, json };
    } finally {
      const ended = once(child, 'close');
      child.kill('SIGKILL');
      await ended;
    }
  }

  it('is /docs, and /docs-json for programs', async () => {
    const { page, json } = await ask({ NODE_ENV: 'development' });
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(json.body).toEqual(JSON.parse(JSON.stringify(document)));
  });

  it('is nowhere in production', async () => {
    const { page, json } = await ask({ NODE_ENV: 'production' });
    expect([page.status, json.status]).toEqual([404, 404]);
  });
});
