import { createHash, randomBytes } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Role } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { hashPassword, isPassword } from './passwords.js';

export const SESSION_SECONDS = 12 * 60 * 60;
/**
 * Failures in the minutes below. Few for one email from one address, so that no one can lock out a
 * colleague from elsewhere. The email alone has a limit against guessing from many addresses.
 */
const MAX_FAILURES = { pair: 10, email: 100, address: 50 };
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

interface Login {
  token: string;
  user: Omit<CurrentStaff, 'sessionId'>;
}

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  /** Checked when there is no such user, so that this takes as long. */
  private readonly noPassword = hashPassword(randomBytes(32).toString('hex'));

  constructor(private readonly db: PrismaService) {}

  /**
   * `email` in lower case, `address` from `clientAddress`. Returns the session's token, which only
   * the browser keeps.
   */
  async login(email: string, password: string, address: string): Promise<Login> {
    try {
      return await this.openSession(email, password, address);
    } catch (error) {
      if (error instanceof ApiError) {
        this.logger.warn({ code: error.body.code, address }, 'Login failed');
      }
      throw error;
    }
  }

  private async openSession(email: string, password: string, address: string): Promise<Login> {
    const emailHash = sha256(email);
    const failureId = await this.countFailure(emailHash, address);
    const user = await this.db.user.findUnique({
      where: { email },
      select: { id: true, name: true, role: true, active: true, passwordHash: true },
    });
    const stored = user?.passwordHash ?? (await this.noPassword);
    const isRight = await isPassword(password, stored).catch(async (error: unknown) => {
      // It wasn't checked, so it is no failure.
      await this.db.loginFailure.deleteMany({ where: { id: failureId } });
      throw error;
    });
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
      await forgetFailures(tx, email);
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
  private countFailure(emailHash: string, address: string): Promise<string> {
    return this.db.runInTransaction(async (tx) => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(key) FROM (
          SELECT hashtextextended(name, 0) AS key
          FROM unnest(${[`login:${emailHash}`, `login:${address}`]}::text[]) name ORDER BY key) keys`;
      const [failures] = await tx.$queryRaw<[Record<keyof typeof MAX_FAILURES, number>]>`
        SELECT count(*) FILTER (WHERE "emailHash" = ${emailHash} AND ip = ${address})::int AS pair,
               count(*) FILTER (WHERE "emailHash" = ${emailHash})::int AS email,
               count(*) FILTER (WHERE ip = ${address})::int AS address
        FROM "LoginFailure"
        WHERE ("emailHash" = ${emailHash} OR ip = ${address})
          AND "createdAt" > now() - make_interval(mins => ${FAILURE_MINUTES})`;
      if (
        failures.pair >= MAX_FAILURES.pair ||
        failures.email >= MAX_FAILURES.email ||
        failures.address >= MAX_FAILURES.address
      ) {
        throw new ApiError(HttpStatus.TOO_MANY_REQUESTS, {
          code: 'TOO_MANY_ATTEMPTS',
          message: `Too many failed logins. Try again in ${FAILURE_MINUTES} minutes`,
        });
      }
      const { id } = await tx.loginFailure.create({
        data: { emailHash, ip: address },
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

/** The failures of this email don't count for it any more, only for the addresses they came from. */
export async function forgetFailures(tx: Tx, email: string): Promise<void> {
  await tx.loginFailure.updateMany({
    where: { emailHash: sha256(email) },
    data: { emailHash: null },
  });
}

/** Ends the user's sessions, except `keep`. */
export async function endSessions(tx: Tx, userId: string, keep?: string): Promise<void> {
  await tx.session.deleteMany({ where: { userId, id: { not: keep } } });
}
