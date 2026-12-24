import { createHash, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { PrismaService } from '../../src/db/prisma.service.js';
import type { Role } from '../../src/generated/prisma/client.js';

let sequence = 0;

/** A member of staff without a usable password. */
export function createUser(db: PrismaService, role: Role = 'ADMIN', passwordHash = 'none') {
  const email = `staff-${++sequence}@example.com`;
  return db.user.create({ data: { email, name: `Staff ${sequence}`, role, passwordHash } });
}

export async function createSession(db: PrismaService, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.session.create({
    data: {
      userId,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    },
  });
  return token;
}

/** Sends requests as the back office does for someone who is signed in, without logging in. */
export async function signIn(app: INestApplication, db: PrismaService, role: Role = 'ADMIN') {
  const user = await createUser(db, role);
  const token = await createSession(db, user.id);
  const headers = { Cookie: `session=${token}`, Origin: process.env.WEB_ORIGIN! };
  return {
    user,
    token,
    headers,
    get: (path: string, query: object = {}) => 
      request(app.getHttpServer()).get(path).set(headers).query(query),
    post: (path: string, body: object = {}) => 
      request(app.getHttpServer()).post(path).set(headers).send(body),
    put: (path: string, body: object = {}) =>
      request(app.getHttpServer()).put(path).set(headers).send(body),
  };
}

export type Staff = Awaited<ReturnType<typeof signIn>>;
