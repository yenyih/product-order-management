import { createHash, randomBytes } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Role } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { hashPassword, isPassword } from './passwords.js';

export const SESSION_SECONDS = 12 * 60 * 60;
/** Failures of one email, or from one address, in the minutes below. */
const MAX_FAILURES = 10;
const FAILURE_MINUTES = 15;

/** Who sent a request. */
export interface CurrentStaff {
  id: string;
  email: string;
  name: string;
  role: Role;
  sessionId: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** One answer for every reason, so that it tells nothing about who has an account. */
const wrongLogin = () =>
  new ApiError(HttpStatus.UNAUTHORIZED, {
    code: 'WRONG_LOGIN',
    message: 'Wrong email or password',
  });

@Injectable()
export class SessionService {
  /** Checked when there is no such user, so that this takes as long. */
  private readonly noPassword = hashPassword(randomBytes(32).toString('hex'));

  constructor(private readonly db: PrismaService) {}

  /** `email` in lower case. Returns the session's token, which only the browser keeps. */
  async login(
    email: string,
    password: string,
    ip: string,
  ): Promise<{ token: string; user: Omit<CurrentStaff, 'sessionId'> }> {
    const emailHash = sha256(email);
    const failureId = await this.countFailure(emailHash, ip);
    const user = await this.db.user.findUnique({
      where: { email },
      select: { id: true, name: true, role: true, active: true, passwordHash: true },
    });
    const isRight = await isPassword(password, user?.passwordHash ?? (await this.noPassword));
    if (!user || !isRight || !user.active) throw wrongLogin();

    const token = randomBytes(32).toString('base64url');
    const { id, name, role, passwordHash } = user;
    await this.db.runInTransaction(async (tx) => {
      // An admin may have disabled the account, or reset the password, since it was read. Their
      // change locks the row too, and ends the sessions that are there by then.
      const isSame = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM "User"
        WHERE id = ${id}::uuid AND active AND "passwordHash" = ${passwordHash} FOR UPDATE`;
      if (isSame.length === 0) throw wrongLogin();
      await tx.loginFailure.deleteMany({ where: { id: failureId } });
      // The others still count for the addresses they came from.
      await tx.loginFailure.updateMany({ where: { emailHash }, data: { emailHash: null } });
      await tx.$executeRaw`
        INSERT INTO "Session" ("userId", "tokenHash", "expiresAt")
        VALUES (${id}::uuid, ${sha256(token)}, now() + make_interval(secs => ${SESSION_SECONDS}))`;
    });
    return { token, user: { id, email, name, role } };
  }

  /**
   * Counts a try as a failure before the password is checked, and login takes it back. Otherwise
   * many tries at once would all pass the limit. Throws 429 if there were too many.
   */
  private countFailure(emailHash: string, ip: string): Promise<string> {
    return this.db.runInTransaction(async (tx) => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(key) FROM (
          SELECT hashtextextended(name, 0) AS key
          FROM unnest(${[`login:${emailHash}`, `login:${ip}`]}::text[]) name ORDER BY key) keys`;
      const [failures] = await tx.$queryRaw<[{ email: number; ip: number }]>`
        SELECT count(*) FILTER (WHERE "emailHash" = ${emailHash})::int AS email,
               count(*) FILTER (WHERE ip = ${ip})::int AS ip
        FROM "LoginFailure"
        WHERE ("emailHash" = ${emailHash} OR ip = ${ip})
          AND "createdAt" > now() - make_interval(mins => ${FAILURE_MINUTES})`;
      if (failures.email >= MAX_FAILURES || failures.ip >= MAX_FAILURES) {
        throw new ApiError(HttpStatus.TOO_MANY_REQUESTS, {
          code: 'TOO_MANY_ATTEMPTS',
          message: `Too many failed logins. Try again in ${FAILURE_MINUTES} minutes`,
        });
      }
      const { id } = await tx.loginFailure.create({
        data: { emailHash, ip },
        select: { id: true },
      });
      return id;
    });
  }

  /** Reads the role again each time, so that a change counts at once. */
  async find(token: string): Promise<CurrentStaff | null> {
    const [staff] = await this.db.$queryRaw<CurrentStaff[]>`
      SELECT u.id, u.email, u.name, u.role::text AS role, s.id AS "sessionId"
      FROM "Session" s JOIN "User" u ON u.id = s."userId"
      WHERE s."tokenHash" = ${sha256(token)} AND s."expiresAt" > now() AND u.active`;
    return staff ?? null;
  }

  async logout(token: string): Promise<void> {
    await this.db.session.deleteMany({ where: { tokenHash: sha256(token) } });
  }
}

/** Ends the user's sessions, except `keep`. */
export async function endSessions(tx: Tx, userId: string, keep?: string): Promise<void> {
  await tx.session.deleteMany({ where: { userId, id: { not: keep } } });
}
