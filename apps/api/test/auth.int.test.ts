import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Controller, Get, type INestApplication, Logger, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { AuditService } from '../src/audit/audit.service.js';
import { hashPassword } from '../src/auth/passwords.js';
import { can, type Permission } from '../src/auth/permissions.js';
import { AllowAnyone, RequirePermission } from '../src/auth/session.guard.js';
import { UsersService } from '../src/auth/users.service.js';
import type { PrismaService } from '../src/db/prisma.service.js';
import type { Role } from '../src/generated/prisma/client.js';
import { Cleanup } from '../src/outbox/cleanup.js';
import { seed } from '../src/seed.js';
import { startTestApp, type TestApp } from './helpers/containers.js';
import { countQueries } from './helpers/count-queries.js';
import { createListing, createOrder, createProduct } from './helpers/factories.js';
import { createSession, createUser, signIn } from './helpers/staff.js';

const PASSWORD = 'correct horse battery';
const WRONG = 'wrong horse battery';
const UNKNOWN_ID = '00000000-0000-7000-8000-000000000000';
const ROLES: Role[] = ['ADMIN', 'OPERATIONS', 'FINANCE'];

let testApp: TestApp;
let app: INestApplication;
let db: PrismaService;
let passwordHash: string;

beforeAll(async () => {
  testApp = await startTestApp({ TRUST_PROXY: '1' });
  ({ app, db } = testApp);
  passwordHash = await hashPassword(PASSWORD);
});

afterAll(async () => {
  await testApp?.close();
  delete process.env.TRUST_PROXY;
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE "User", "LoginFailure" CASCADE`;
});

afterEach(() => vi.unstubAllEnvs());

let lastIp = 0;
/** An address that no other test has used. */
const newIp = () => `10.0.${Math.floor(++lastIp / 250)}.${lastIp % 250}`;

const post = (path: string, body: object = {}, headers: Record<string, string> = {}) =>
  request(app.getHttpServer())
    .post(path)
    .set({ Origin: process.env.WEB_ORIGIN!, 'X-Forwarded-For': newIp(), ...headers })
    .send(body);
const login = (email: string, password: string, ip = newIp()) =>
  post('/admin/auth/login', { email, password }, { 'X-Forwarded-For': ip });
const cookieOf = (response: request.Response) => String(response.headers['set-cookie']);
const tokenOf = (response: request.Response) => /session=([^;]*)/.exec(cookieOf(response))![1]!;
const me = (token: string) =>
  request(app.getHttpServer()).get('/admin/auth/me').set('Cookie', `other=1; session=${token}`);
const audits = () => db.auditLog.findMany({ orderBy: { id: 'asc' } });

describe('permissions', () => {
  const TABLE: Record<Permission, Role[]> = {
    'listings.view': ['ADMIN', 'OPERATIONS', 'FINANCE'],
    'listings.edit': ['ADMIN', 'OPERATIONS'],
    'prices.edit': ['ADMIN', 'OPERATIONS'],
    'orders.view': ['ADMIN', 'OPERATIONS', 'FINANCE'],
    'orders.manage': ['ADMIN', 'OPERATIONS'],
    'purchases.retry': ['ADMIN', 'OPERATIONS'],
    'refunds.approve': ['ADMIN'],
    'refunds.confirm_unit': ['ADMIN', 'OPERATIONS'],
    'refunds.record_credit': ['ADMIN', 'FINANCE'],
    'profit.view': ['ADMIN', 'FINANCE'],
    'settings.edit': ['ADMIN'],
    'users.edit': ['ADMIN'],
    'audit.view': ['ADMIN'],
  };
  it.each(Object.entries(TABLE))('%s is for %j', (permission, roles) => {
    expect(ROLES.filter((role) => can(role, permission as Permission))).toEqual(roles);
  });
});

describe('the startup check', () => {
  const start = async (controller: new () => object) => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [controller],
    }).compile();
    const started = module.createNestApplication({ logger: false });
    try {
      await started.init();
    } finally {
      await started.close();
    }
  };

  it('refuses an /admin route without a permission', async () => {
    @Controller('admin/things')
    class Things {
      @Get()
      @RequirePermission('orders.view')
      list() {}

      @Post(':id/open')
      open() {}
    }
    await expect(start(Things)).rejects.toThrow('POST /admin/things/:id/open');
  });

  it('refuses one however its path is written', async () => {
    @Controller()
    class Split {
      @Get(['public', '/Admin/split/'])
      list() {}
    }
    await expect(start(Split)).rejects.toThrow('/admin/split');
  });

  it('accepts routes with a permission, and routes elsewhere', async () => {
    @Controller()
    class Fine {
      @Get('admin/fine')
      @RequirePermission('orders.view')
      list() {}

      @Get('administration')
      other() {}
    }
    await expect(start(Fine)).resolves.toBeUndefined();
  });
});

describe('a request under /admin', () => {
  @Controller()
  class Open {
    @Get(':area/things')
    things() {
      return 'open';
    }

    @Get(':area')
    index() {
      return 'open';
    }

    @Get('files/*path')
    files() {
      return 'open';
    }

    @Post(':area/anyone')
    @AllowAnyone()
    anyone() {
      return 'open';
    }

    @Get(':area/allowed')
    @RequirePermission('orders.view')
    allowed() {
      return 'open';
    }
  }
  let other: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [Open],
    }).compile();
    other = module.createNestApplication({ logger: false });
    await other.init();
  });
  afterAll(() => other?.close());

  it.each([
    '/admin/things',
    '/ADMIN/things',
    '/admin/things/',
    '/%61dmin/things',
    '/%41dmi%6E/things/?a=1',
    '/admin',
    '/Admin/',
    '/admin%2Fusers',
    '/admin%2fusers/things',
  ])('is refused when its route has no permission: GET %s', async (path) => {
    const { headers } = await signIn(other, db);
    const response = await request(other.getHttpServer()).get(path).set(headers);
    expect([response.status, response.body.code]).toEqual([403, 'FORBIDDEN']);
  });

  it('is refused when its route is open to anyone', async () => {
    const send = (path: string) =>
      request(other.getHttpServer()).post(path).set('Origin', process.env.WEB_ORIGIN!);
    expect((await send('/admin/anyone')).status).toBe(403);
    expect((await send('/public/anyone')).status).toBe(201);
  });

  it('goes on with a permission, and paths elsewhere are left alone', async () => {
    const get = (path: string, headers = {}) =>
      request(other.getHttpServer()).get(path).set(headers);
    const { headers } = await signIn(other, db, 'FINANCE');
    expect((await get('/admin/allowed', headers)).status).toBe(200);
    expect((await get('/administration/things')).status).toBe(200);
    expect((await get('/files/admin/things')).status).toBe(200);
  });

  it.each(['/admin/auth/login', '/Admin/Auth/LOGIN/'])('may be a login at %s', async (path) => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    expect((await post(path, { email: user.email, password: PASSWORD })).status).toBe(200);
  });

  it('may ask who is signed in, also with HEAD', async () => {
    const { headers } = await signIn(app, db);
    const head = await request(app.getHttpServer()).head('/admin/auth/me').set(headers);
    expect(head.status).toBe(200);
  });
});

describe('login', () => {
  it('opens a session of 12 hours, and stores only the hash of its token', async () => {
    const user = await createUser(db, 'FINANCE', passwordHash);
    const response = await login(user.email.toUpperCase(), PASSWORD);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: user.id,
      email: user.email,
      name: user.name,
      role: 'FINANCE',
      permissions: ['listings.view', 'orders.view', 'refunds.record_credit', 'profit.view'],
    });
    expect(cookieOf(response)).toMatch(
      /^session=[\w-]{43}; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax$/,
    );
    const token = tokenOf(response);
    const [session] = await db.session.findMany();
    expect(session!.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    const hours = (session!.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThanOrEqual(12.01);
    expect((await me(token)).body).toEqual(response.body);

    const again = tokenOf(await login(user.email, PASSWORD));
    expect(again).not.toBe(token);
    expect(await db.session.count()).toBe(2);
  });

  it('ties the cookie to HTTPS and this host in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const user = await createUser(db, 'ADMIN', passwordHash);
    const response = await login(user.email, PASSWORD);
    expect(cookieOf(response)).toMatch(
      /^__Host-session=[\w-]{43}; Max-Age=43200; Path=\/; HttpOnly; SameSite=Lax; Secure$/,
    );
    const token = tokenOf(response);
    const meWith = (name: string) =>
      request(app.getHttpServer()).get('/admin/auth/me').set('Cookie', `${name}=${token}`);
    expect((await meWith('__Host-session')).status).toBe(200);
    // Another subdomain, or plain HTTP, could have set this one.
    expect((await meWith('session')).status).toBe(401);
    const logout = await post('/admin/auth/logout', {}, { Cookie: `__Host-session=${token}` });
    expect(cookieOf(logout)).toMatch(/^__Host-session=; Max-Age=0; Path=\/;.*; Secure$/);
    expect(await db.session.count()).toBe(0);
  });

  it('logs one warning when it fails, without the email or the password', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      await login('typed-in@example.com', WRONG, '10.6.6.6');
      expect(warn.mock.calls).toEqual([[{ code: 'WRONG_LOGIN', address: '10.6.6.6' }, 'Login failed']]);
      warn.mockClear();
      const user = await createUser(db, 'ADMIN', passwordHash);
      await login(user.email, PASSWORD);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('answers 503 while too many passwords are being checked, and counts no failure', async () => {
    let isOver = false;
    const keepBusy = async (): Promise<void> => {
      await hashPassword(PASSWORD);
      if (!isOver) await keepBusy();
    };
    const user = await createUser(db, 'ADMIN', passwordHash);
    const busy = Array.from({ length: 20 }, () => keepBusy());
    const response = await login(user.email, PASSWORD);
    isOver = true;
    await Promise.all(busy);
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('BUSY');
    expect(response.headers['retry-after']).toBe('1');
    expect(await db.loginFailure.count()).toBe(0);
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it('gives an unknown email, a wrong password and a disabled account the same answer', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    const disabled = await createUser(db, 'ADMIN', passwordHash);
    await db.user.update({ where: { id: disabled.id }, data: { active: false } });
    const tries: [string, string][] = [
      ['nobody@example.com', PASSWORD],
      [user.email, WRONG],
      [disabled.email, PASSWORD],
    ];
    const replies = await Promise.all(
      tries.map(async ([email, password]) => login(email, password)),
    );
    for (const reply of replies) {
      expect(reply.status).toBe(401);
      expect(reply.body).toEqual({ code: 'WRONG_LOGIN', message: 'Wrong email or password' });
      expect(reply.headers['set-cookie']).toBeUndefined();
    }
  });

  it('does the same work for each of them', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    const disabled = await createUser(db, 'ADMIN', passwordHash);
    await db.user.update({ where: { id: disabled.id }, data: { active: false } });
    await login(user.email, WRONG);
    const unknown = await countQueries(() => login('nobody@example.com', PASSWORD));
    const wrong = await countQueries(() => login(user.email, WRONG));
    const off = await countQueries(() => login(disabled.email, PASSWORD));
    expect([wrong.count, off.count]).toEqual([unknown.count, unknown.count]);
  });

  it.each([{}, { email: 'a@example.com' }, { email: 'not an email', password: 'x' }, { email: 'a@example.com', password: { $ne: '' } }])(
    'refuses %j',
    async (body) => {
      expect((await post('/admin/auth/login', body)).status).toBe(400);
    },
  );
});

describe('the login limit', () => {
  const failTimes = (count: number, attempt: (index: number) => Promise<request.Response>) =>
    Promise.all(Array.from({ length: count }, (_, index) => attempt(index)));
  const hashOf = (email: string) => createHash('sha256').update(email).digest('hex');
  /** Failures from before, without the time it takes to make them. */
  const addFailures = (count: number, of: (index: number) => { emailHash: string; ip: string }) =>
    db.loginFailure.createMany({ data: Array.from({ length: count }, (_, index) => of(index)) });

  it('refuses an email from one address after ten failures, also with the right password', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    const ip = newIp();
    const replies = await failTimes(10, () => login(user.email, WRONG, ip));
    expect(replies.map(({ status }) => status)).toEqual(Array(10).fill(401));
    const refused = await login(user.email.toUpperCase(), PASSWORD, ip);
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('TOO_MANY_ATTEMPTS');

    await db.$executeRaw`UPDATE "LoginFailure" SET "createdAt" = now() - interval '15 minutes'`;
    expect((await login(user.email, PASSWORD, ip)).status).toBe(200);
  });

  it('lets no one lock out an admin who logs in from another address', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    await addFailures(49, (index) => ({ emailHash: hashOf(`other-${index}`), ip: '10.9.9.8' }));
    const replies = await failTimes(3, () => login(user.email, WRONG, '10.9.9.8'));
    expect(replies.map(({ status }) => status).sort()).toEqual([401, 429, 429]);
    expect((await login(user.email, PASSWORD)).status).toBe(200);

    await addFailures(50, () => ({ emailHash: hashOf(user.email), ip: '10.9.9.7' }));
    expect((await login(user.email, PASSWORD, '10.9.9.7')).status).toBe(429);
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it('refuses an email after a hundred failures from anywhere, until its password is reset', async () => {
    const admin = await signIn(app, db);
    const user = await createUser(db, 'OPERATIONS', passwordHash);
    await addFailures(99, () => ({ emailHash: hashOf(user.email), ip: newIp() }));
    expect((await login(user.email, WRONG)).status).toBe(401);
    expect((await login(user.email, PASSWORD)).status).toBe(429);

    const path = `/admin/users/${user.id}/reset-password`;
    expect((await admin.post(path, { password: PASSWORD })).status).toBe(200);
    expect((await login(user.email, PASSWORD)).status).toBe(200);
    // They still count for the addresses.
    expect(await db.loginFailure.count()).toBe(100);
  });

  it('refuses an address after fifty failures, whichever emails it tried', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    await addFailures(49, (index) => ({ emailHash: hashOf(`nobody-${index}`), ip: '10.9.9.9' }));
    expect((await login('nobody@example.com', WRONG, '10.9.9.9')).status).toBe(401);
    expect((await login(user.email, PASSWORD, '10.9.9.9')).status).toBe(429);
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it('takes the IPv6 addresses of one /64 for one', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    await failTimes(10, (index) => login(user.email, WRONG, `2001:DB8:0:7::${index + 1}`));
    expect((await login(user.email, PASSWORD, '2001:db8:0:7:ffff::1')).status).toBe(429);
    expect((await login(user.email, PASSWORD, '2001:db8:0:8::1')).status).toBe(200);
  });

  it('lets no more than ten through at once', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    const ip = newIp();
    const replies = await failTimes(15, () => login(user.email, WRONG, ip));
    expect(replies.filter(({ status }) => status === 401)).toHaveLength(10);
    expect(replies.filter(({ status }) => status === 429)).toHaveLength(5);
  });

  it('starts again for an email that got in, but not for the address', async () => {
    const user = await createUser(db, 'ADMIN', passwordHash);
    await addFailures(49, () => ({ emailHash: hashOf(user.email), ip: '10.8.8.8' }));
    expect((await login(user.email, PASSWORD)).status).toBe(200);
    expect((await login(user.email, WRONG, '10.8.8.8')).status).toBe(401);
    expect((await login(user.email, WRONG, '10.8.8.8')).status).toBe(429);
    expect((await login(user.email, WRONG)).status).toBe(401);
  });

  it('stores no email', async () => {
    await login('typed-in-the-wrong-field@example.com', WRONG);
    expect(JSON.stringify(await db.loginFailure.findMany())).not.toContain('typed-in');
  });

  it('believes no proxy header unless told to', async () => {
    vi.stubEnv('TRUST_PROXY', undefined);
    const other = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const direct = other.createNestApplication({ logger: false });
    await direct.init();
    try {
      await request(direct.getHttpServer())
        .post('/admin/auth/login')
        .set({ Origin: process.env.WEB_ORIGIN!, 'X-Forwarded-For': '10.7.7.7' })
        .send({ email: 'nobody@example.com', password: WRONG });
      expect((await db.loginFailure.findFirstOrThrow()).ip).toBe('127.0.0.1');
    } finally {
      await direct.close();
    }
  });
});

describe('a session', () => {
  it('ends at logout, which works any number of times', async () => {
    const { token } = await signIn(app, db);
    const logout = () => post('/admin/auth/logout', {}, { Cookie: `session=${token}` });
    const response = await logout();
    expect(response.status).toBe(204);
    expect(cookieOf(response)).toMatch(/^session=; Max-Age=0;/);
    expect(await db.session.count()).toBe(0);
    expect((await me(token)).status).toBe(401);
    expect((await logout()).status).toBe(204);
  });

  it('does not count once it is expired, unknown, or of a disabled account', async () => {
    const { user, token } = await signIn(app, db);
    expect((await me(token)).status).toBe(200);
    await db.user.update({ where: { id: user.id }, data: { active: false } });
    expect((await me(token)).status).toBe(401);
    await db.user.update({ where: { id: user.id }, data: { active: true } });
    await db.session.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await me(token)).status).toBe(401);
    expect((await me('x'.repeat(43))).status).toBe(401);
    expect((await me('')).status).toBe(401);
  });

  it('is cleaned up after it has expired, as are old failed logins', async () => {
    const user = await createUser(db);
    await createSession(db, user.id);
    await db.session.create({
      data: { userId: user.id, tokenHash: 'old', expiresAt: new Date(Date.now() - 1000) },
    });
    const old = new Date(Date.now() - 25 * 3_600_000);
    await db.loginFailure.createMany({
      data: [
        { emailHash: 'a', ip: '10.0.0.1', createdAt: old },
        { emailHash: 'a', ip: '10.0.0.1' },
      ],
    });
    expect(await new Cleanup(db).runOnce()).toBe(2);
    expect((await db.session.findFirstOrThrow()).tokenHash).not.toBe('old');
    expect(await db.loginFailure.count()).toBe(1);
  });

  it('is kept out of caches', async () => {
    const { get } = await signIn(app, db);
    expect((await get('/admin/users')).headers['cache-control']).toBe('no-store');
  });
});

describe('the Origin check', () => {
  it.each([
    ['another site', { Origin: 'https://evil.example' }],
    ['none', { Origin: '' }],
    ['null', { Origin: 'null' }],
  ])('refuses a write from %s', async (_, headers) => {
    const { token } = await signIn(app, db);
    const cookie = { Cookie: `session=${token}` };
    const paths = ['/admin/users', '/admin/auth/login', '/admin/auth/logout'];
    const replies = await Promise.all(
      paths.map(async (path) => post(path, {}, { ...cookie, ...headers })),
    );
    expect(replies.map(({ status, body }) => [status, body.code])).toEqual(
      Array(3).fill([403, 'WRONG_ORIGIN']),
    );
    const missing = await request(app.getHttpServer()).post('/admin/users').set(cookie);
    expect(missing.status).toBe(403);
    expect(await db.session.count()).toBe(1);
  });
});

describe('users', () => {
  const NEW = { email: 'New.Person@Example.com', name: 'New Person', role: 'FINANCE', password: PASSWORD };

  it('are for admins only, whether the user exists or not', async () => {
    const operations = await signIn(app, db, 'OPERATIONS');
    const anyone = await createUser(db);
    const refused = await Promise.all(
      [anyone.id, UNKNOWN_ID, 'nonsense'].map(async (id) => operations.post(`/admin/users/${id}/disable`)),
    );
    for (const { status, body } of refused) {
      expect(status).toBe(403);
      expect(body).toEqual({ code: 'FORBIDDEN', message: 'Your role does not allow this' });
    }
    expect((await post('/admin/users', NEW)).status).toBe(401);
  });

  it('can be created and then log in', async () => {
    const admin = await signIn(app, db);
    const response = await admin.post('/admin/users', NEW);
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      email: 'new.person@example.com',
      name: 'New Person',
      role: 'FINANCE',
      active: true,
      createdAt: expect.any(String),
    });
    expect((await login(NEW.email, PASSWORD)).status).toBe(200);
    expect(await audits()).toMatchObject([
      {
        actorId: admin.user.id,
        action: 'user.create',
        entity: 'User',
        entityId: response.body.id,
        before: null,
        after: { name: 'New Person', role: 'FINANCE' },
      },
    ]);
    const { passwordHash: stored } = await db.user.findUniqueOrThrow({ where: { id: response.body.id } });
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);

    const twice = await admin.post('/admin/users', { ...NEW, email: 'new.person@example.com' });
    expect([twice.status, twice.body.code]).toEqual([409, 'EMAIL_TAKEN']);
  });

  it.each([
    ['a short password', { password: 'elevenchars' }],
    ['an unknown role', { role: 'OWNER' }],
    ['no email', { email: 'nobody' }],
    ['another field', { active: false }],
  ])('are refused with %s', async (_, change) => {
    const admin = await signIn(app, db);
    expect((await admin.post('/admin/users', { ...NEW, ...change })).status).toBe(400);
  });

  it('are listed in pages, without their password hashes', async () => {
    const admin = await signIn(app, db);
    await createUser(db, 'FINANCE');
    await createUser(db, 'OPERATIONS');
    const first = await admin.get('/admin/users', { limit: 2 });
    expect(first.body.items.map((user: { role: string }) => user.role)).toEqual(['OPERATIONS', 'FINANCE']);
    const second = await admin.get('/admin/users', { limit: 2, cursor: first.body.nextCursor });
    expect(second.body).toMatchObject({ items: [{ id: admin.user.id }], nextCursor: null });
    expect(JSON.stringify(first.body)).not.toMatch(/password/i);
    expect((await admin.get('/admin/users', { limit: 101 })).status).toBe(400);
  });

  it.each([
    ['role', { role: 'FINANCE' }, 'user.change_role'],
    ['disable', {}, 'user.disable'],
    ['reset-password', { password: 'another long password' }, 'user.reset_password'],
  ])('lose their sessions on %s', async (action, body, audited) => {
    const admin = await signIn(app, db);
    const other = await signIn(app, db, 'OPERATIONS');
    expect((await admin.post(`/admin/users/${other.user.id}/${action}`, body)).status).toBe(200);
    expect((await me(other.token)).status).toBe(401);
    expect((await me(admin.token)).status).toBe(200);
    expect(await audits()).toMatchObject([
      { actorId: admin.user.id, action: audited, entity: 'User', entityId: other.user.id },
    ]);
    expect(JSON.stringify(await audits())).not.toContain('another long');
    expect((await admin.post(`/admin/users/${UNKNOWN_ID}/${action}`, body)).status).toBe(404);
  });

  it('keep the session in which they reset their own password, and no other', async () => {
    const admin = await signIn(app, db);
    const elsewhere = await createSession(db, admin.user.id);
    await admin.post(`/admin/users/${admin.user.id}/reset-password`, { password: PASSWORD });
    expect((await me(admin.token)).status).toBe(200);
    expect((await me(elsewhere)).status).toBe(401);
    expect((await login(admin.user.email, PASSWORD)).status).toBe(200);
  });

  it('are left alone by a repeat', async () => {
    const admin = await signIn(app, db);
    const other = await signIn(app, db, 'FINANCE');
    expect((await admin.post(`/admin/users/${other.user.id}/role`, { role: 'FINANCE' })).status).toBe(200);
    expect((await me(other.token)).status).toBe(200);
    const disable = () => admin.post(`/admin/users/${other.user.id}/disable`);
    expect([(await disable()).status, (await disable()).status]).toEqual([200, 200]);
    expect(await audits()).toHaveLength(1);
  });

  it('can be enabled again, once, and then log in', async () => {
    const admin = await signIn(app, db);
    const other = await createUser(db, 'FINANCE', passwordHash);
    await admin.post(`/admin/users/${other.id}/disable`);
    expect((await login(other.email, PASSWORD)).status).toBe(401);
    const enable = () => admin.post(`/admin/users/${other.id}/enable`);
    expect((await enable()).body).toMatchObject({ id: other.id, active: true });
    expect((await enable()).status).toBe(200);
    expect((await login(other.email, PASSWORD)).status).toBe(200);
    expect(await audits()).toMatchObject([
      { action: 'user.disable' },
      {
        actorId: admin.user.id,
        action: 'user.enable',
        entityId: other.id,
        before: { active: false },
        after: { active: true },
      },
    ]);
    const operations = await signIn(app, db, 'OPERATIONS');
    expect((await operations.post(`/admin/users/${other.id}/enable`)).status).toBe(403);
  });

  it.each([
    ['disabled', { active: false }],
    ['no admin any more', { role: 'FINANCE' }],
  ] as const)('are not changed by someone who is %s by then', async (_, change) => {
    const actor = await createUser(db);
    await createUser(db);
    const other = await createUser(db, 'FINANCE');
    await db.user.update({ where: { id: actor.id }, data: change });
    // As when the guard let the request in just before.
    const staff = { id: actor.id, sessionId: UNKNOWN_ID };
    const users = app.get(UsersService);
    const input = { email: 'late@example.com', name: 'Late', role: 'ADMIN' as const, password: PASSWORD };
    const results = await Promise.allSettled([
      users.changeRole(staff, other.id, 'ADMIN'),
      users.disable(staff, other.id),
      users.resetPassword(staff, other.id, PASSWORD),
      users.create(staff, input),
    ]);
    expect(results).toMatchObject(
      Array(4).fill({ status: 'rejected', reason: { status: 403, body: { code: 'FORBIDDEN' } } }),
    );
    expect(await db.user.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
    expect(await db.user.count()).toBe(3);
    expect(await audits()).toEqual([]);
  });

  it('always include an active admin', async () => {
    const admin = await signIn(app, db);
    const disabled = await createUser(db);
    await db.user.update({ where: { id: disabled.id }, data: { active: false } });
    const replies = [
      await admin.post(`/admin/users/${admin.user.id}/disable`),
      await admin.post(`/admin/users/${admin.user.id}/role`, { role: 'FINANCE' }),
    ];
    expect(replies.map(({ status, body }) => [status, body.code])).toEqual(
      Array(2).fill([409, 'LAST_ADMIN']),
    );
    expect(await audits()).toEqual([]);
  });

  it('include one also when two admins disable each other at once', async () => {
    const [one, two] = [await signIn(app, db), await signIn(app, db)];
    const change = (by: typeof one, target: typeof one) =>
      by.post(`/admin/users/${target.user.id}/disable`);
    const replies = await Promise.all([change(one, two), change(two, one)]);
    expect(replies.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(await db.user.count({ where: { role: 'ADMIN', active: true } })).toBe(1);
  });
});

describe('the audit log', () => {
  const entry = { action: 'test', entity: 'Order', entityId: '1', before: null, after: null };
  const record = (entries: Partial<Parameters<AuditService['record']>[1][number]>[]) =>
    db.runInTransaction((tx) =>
      app.get(AuditService).record(tx, entries.map((each) => ({ ...entry, actorId: null, ...each }))),
    );

  it('never holds secrets or addresses, at any depth', async () => {
    const secrets = {
      qrCode: 'HIDDEN',
      ICCID: 'HIDDEN',
      buyerEmail: 'HIDDEN',
      passwordHash: 'HIDDEN',
      access_token: 'HIDDEN',
      clientSecret: 'HIDDEN',
      note: 'mail hidden@example.com about LPA:1$rsp.example$HIDDEN',
    };
    await record([
      { before: secrets, after: { kept: 1, at: new Date(0), list: [{ deeper: secrets }] } },
    ]);
    const [saved] = await audits();
    expect(JSON.stringify(saved)).not.toMatch(/hidden/i);
    expect(saved).toMatchObject({
      before: { note: expect.any(String) },
      after: { kept: 1, at: '1970-01-01T00:00:00.000Z', list: [{ deeper: {} }] },
    });
    expect(Object.keys(saved!.before as object)).toEqual(['note']);
  });

  it('takes as many statements for 50 entries as for 1', async () => {
    const one = await countQueries(() => record([{}]));
    const many = await countQueries(() => record(Array(50).fill({})));
    expect(many.count).toBe(one.count);
  });

  it('is rolled back with the change', async () => {
    await expect(
      db.runInTransaction(async (tx) => {
        await app.get(AuditService).record(tx, [{ ...entry, actorId: null }]);
        throw new Error('undone');
      }),
    ).rejects.toThrow('undone');
    expect(await audits()).toEqual([]);
  });

  it('is listed newest first, with filters, in pages of at most 100', async () => {
    const admin = await signIn(app, db);
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    await db.auditLog.createMany({
      data: [1, 2, 3, 4, 5].map((n) => ({
        ...entry,
        id: `01890000-0000-7000-8000-00000000000${n}`,
        before: undefined,
        after: { n },
        entityId: n % 2 ? 'odd' : 'even',
        entity: n === 5 ? 'User' : 'Order',
        actorId: n === 3 ? admin.user.id : null,
        // Two at the same time: the id decides.
        createdAt: day(n === 2 ? 1 : n),
      })),
    });
    const list = async (query: object) => {
      const { status, body } = await admin.get('/admin/audit', query);
      expect(status).toBe(200);
      return { ns: body.items.map((item: { after: { n: number } }) => item.after.n), ...body };
    };
    expect((await list({})).ns).toEqual([5, 4, 3, 2, 1]);
    expect((await list({ entity: 'Order', entityId: 'odd' })).ns).toEqual([3, 1]);
    expect((await list({ actorId: admin.user.id })).items).toEqual([
      expect.objectContaining({ actor: { id: admin.user.id, name: admin.user.name } }),
    ]);
    expect((await list({ from: day(3).toISOString(), to: day(5).toISOString() })).ns).toEqual([4, 3]);

    const pages: number[][] = [];
    const walk = async (cursor?: string): Promise<void> => {
      const page = await list({ limit: 2, ...(cursor && { cursor }) });
      pages.push(page.ns);
      if (page.nextCursor) await walk(page.nextCursor);
    };
    await walk();
    expect(pages).toEqual([[5, 4], [3, 2], [1]]);
    const bad = await Promise.all(
      [{ limit: 101 }, { cursor: 'nonsense' }, { actorId: 'x' }, { page: 2 }].map(async (query) =>
        admin.get('/admin/audit', query),
      ),
    );
    expect(bad.map(({ status }) => status)).toEqual([400, 400, 400, 400]);
    const finance = await signIn(app, db, 'FINANCE');
    expect((await finance.get('/admin/audit')).status).toBe(403);
  });

  it('says what people call the thing that an entry is about', async () => {
    const admin = await signIn(app, db);
    const product = await createProduct(db, { raw: { productName: 'China 1GB/Day' } });
    const listing = await createListing(db, { productIds: [product.id] });
    const order = await createOrder(db);
    const about = (entity: string, entityId: string) => ({ ...entry, entity, entityId, actorId: null });
    await record([
      about('Order', order.id),
      about('Listing', listing.id),
      about('ProviderProduct', product.id),
      about('User', admin.user.id),
      // Of another kind, gone, and no id at all.
      about('Listing', order.id),
      about('Order', '0199a2aa-1e2d-776c-84aa-18cae4812c25'),
      about('ChannelConfig', 'SHOPEE'),
    ]);
    const { body } = await admin.get('/admin/audit');
    const { externalOrderId } = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    const found = new Map(
      body.items.map((each: { entity: string; entityId: string; about: string | null }) => [
        `${each.entity} ${each.entityId}`,
        each.about,
      ]),
    );
    expect(found.get(`Order ${order.id}`)).toBe(externalOrderId);
    expect(found.get(`Listing ${listing.id}`)).toBe(listing.title);
    expect(found.get(`ProviderProduct ${product.id}`)).toBe('China 1GB/Day');
    expect(found.get(`User ${admin.user.id}`)).toBe(admin.user.name);
    expect([...found.values()].filter((name) => name === null)).toHaveLength(3);
  });
});

describe('the seed', () => {
  const catalogue: unknown = JSON.parse(
    readFileSync(new URL('../../../data/provider-products.json', import.meta.url), 'utf8'),
  );
  const run = () => seed(db, catalogue);

  it('adds one user per role, only while there is none, with the documented passwords if told to', async () => {
    vi.stubEnv('SEED_LOCAL_USERS', 'true');
    await run();
    await run();
    const users = await db.user.findMany({ orderBy: { role: 'asc' } });
    expect(users.map(({ role, email }) => [role, email])).toEqual([
      ['ADMIN', 'admin@example.com'],
      ['OPERATIONS', 'operations@example.com'],
      ['FINANCE', 'finance@example.com'],
    ]);
    expect((await login('admin@example.com', 'local-only-admin')).status).toBe(200);
  });

  it('takes the passwords from the environment', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SEED_LOCAL_USERS', undefined);
    vi.stubEnv('SEED_ADMIN_PASSWORD', 'a password for admins');
    vi.stubEnv('SEED_OPERATIONS_PASSWORD', 'a password for operations');
    vi.stubEnv('SEED_FINANCE_PASSWORD', 'a password for finance');
    await run();
    expect((await login('finance@example.com', 'a password for finance')).status).toBe(200);
  });

  it.each([
    ['production', 'true'],
    ['test', undefined],
    ['test', '1'],
  ])('needs them with NODE_ENV=%s and SEED_LOCAL_USERS=%s', async (nodeEnv, local) => {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv('SEED_LOCAL_USERS', local);
    await expect(run()).rejects.toThrow('SEED_ADMIN_PASSWORD');
    // The documented ones are no better when they are given by hand.
    vi.stubEnv('SEED_ADMIN_PASSWORD', 'local-only-admin');
    vi.stubEnv('SEED_OPERATIONS_PASSWORD', 'a password for operations');
    vi.stubEnv('SEED_FINANCE_PASSWORD', 'a password for finance');
    await expect(run()).rejects.toThrow('SEED_ADMIN_PASSWORD');
    expect(await db.user.count()).toBe(0);
    await createUser(db);
    vi.stubEnv('SEED_ADMIN_PASSWORD', undefined);
    await expect(run()).resolves.toBeUndefined();
  });

  it('refuses a short one', async () => {
    vi.stubEnv('SEED_LOCAL_USERS', 'true');
    vi.stubEnv('SEED_FINANCE_PASSWORD', 'short');
    await expect(run()).rejects.toThrow('SEED_FINANCE_PASSWORD');
    expect(await db.user.count()).toBe(0);
  });
});
