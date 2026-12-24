import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Tx } from '../db/transaction.js';
import type { Prisma, Role, User } from '../generated/prisma/client.js';
import { ApiError } from '../http/api-error.js';
import { type Page, pageOf } from '../http/paging.js';
import { hashPassword } from './passwords.js';
import { forbidden } from './session.guard.js';
import { type CurrentStaff, endSessions, forgetFailures } from './session.service.js';

const VIEW = {
  id: true,
  email: true,
  name: true,
  role: true,
  active: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type UserView = Pick<User, keyof typeof VIEW>;

type Actor = Pick<CurrentStaff, 'id' | 'sessionId'>;

/** What a change does to the user it is about, and how it is audited. */
interface Change {
  action: string;
  data: Prisma.UserUpdateInput;
  before: object | null;
  after: object | null;
  /** Failed logins so far don't keep the user out any more. */
  forgetsFailures?: boolean;
  /** The actor's own session goes on, if it is their own account. */
  keepsOwnSession?: boolean;
}

/** Staff accounts. Each change ends the sessions of the account it is about. */
@Injectable()
export class UsersService {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The newest first. */
  async list({ cursor, limit }: { cursor?: string; limit: number }): Promise<Page<UserView>> {
    const rows = await this.db.user.findMany({
      where: { id: { lt: cursor } },
      orderBy: { id: 'desc' },
      take: limit + 1,
      select: VIEW,
    });
    return pageOf(rows, limit, (last) => last.id);
  }

  async create(
    actor: Actor,
    { password, ...input }: { email: string; name: string; role: Role; password: string },
  ): Promise<UserView> {
    const passwordHash = await hashPassword(password);
    return this.db.runInTransaction(async (tx) => {
      await lockWithAdmins(tx, actor.id);
      const [user] = await tx.user.createManyAndReturn({
        data: [{ ...input, passwordHash }],
        skipDuplicates: true,
        select: VIEW,
      });
      if (!user) {
        throw new ApiError(HttpStatus.CONFLICT, {
          code: 'EMAIL_TAKEN',
          message: 'There is already a user with this email',
        });
      }
      await this.audit.record(tx, [
        {
          actorId: actor.id,
          action: 'user.create',
          entity: 'User',
          entityId: user.id,
          before: null,
          after: { name: user.name, role: user.role },
        },
      ]);
      return user;
    });
  }

  changeRole(actor: Actor, userId: string, role: Role): Promise<UserView> {
    return this.change(actor, userId, (user) =>
      user.role === role
        ? null
        : { action: 'user.change_role', data: { role }, before: { role: user.role }, after: { role } },
    );
  }

  disable(actor: Actor, userId: string): Promise<UserView> {
    return this.setActive(actor, userId, false);
  }

  /** The password is the one from before. */
  enable(actor: Actor, userId: string): Promise<UserView> {
    return this.setActive(actor, userId, true);
  }

  private setActive(actor: Actor, userId: string, active: boolean): Promise<UserView> {
    return this.change(actor, userId, (user) =>
      user.active === active
        ? null
        : {
            action: active ? 'user.enable' : 'user.disable',
            data: { active },
            before: { active: user.active },
            after: { active },
          },
    );
  }

  async resetPassword(actor: Actor, userId: string, password: string): Promise<UserView> {
    const passwordHash = await hashPassword(password);
    return this.change(actor, userId, () => ({
      action: 'user.reset_password',
      data: { passwordHash },
      before: null,
      after: null,
      forgetsFailures: true,
      keepsOwnSession: true,
    }));
  }

  /** Does nothing if `decide` returns null: the user is already as asked for. */
  private change(
    actor: Actor,
    userId: string,
    decide: (user: UserView) => Change | null,
  ): Promise<UserView> {
    return this.db.runInTransaction(async (tx) => {
      const { user, isLastAdmin } = await lockWithAdmins(tx, actor.id, userId);
      const change = decide(user);
      if (!change) return user;
      const { action, data, before, after, forgetsFailures, keepsOwnSession } = change;
      const updated = await tx.user.update({ where: { id: userId }, data, select: VIEW });
      if (isLastAdmin && !(updated.active && updated.role === 'ADMIN')) {
        throw new ApiError(HttpStatus.CONFLICT, {
          code: 'LAST_ADMIN',
          message: 'This is the last active admin. Make someone else an admin first',
        });
      }
      if (forgetsFailures) await forgetFailures(tx, updated.email);
      const isOwn = actor.id === userId;
      await endSessions(tx, userId, isOwn && keepsOwnSession ? actor.sessionId : undefined);
      await this.audit.record(tx, [
        { actorId: actor.id, action, entity: 'User', entityId: userId, before, after },
      ]);
      return updated;
    });
  }
}

/**
 * Locks the user together with every active admin, so that of two changes at once the second sees
 * what the first has left. Throws if the actor is no active admin any more: the guard asked before
 * the lock.
 */
async function lockWithAdmins(tx: Tx, actorId: string, userId = actorId) {
  const locked = await tx.$queryRaw<{ id: string; isAdmin: boolean }[]>`
    SELECT id, role = 'ADMIN' AND active AS "isAdmin" FROM "User"
    WHERE id = ${userId}::uuid OR (role = 'ADMIN' AND active) ORDER BY id FOR UPDATE`;
  const admins = locked.filter(({ isAdmin }) => isAdmin);
  if (!admins.some(({ id }) => id === actorId)) throw forbidden();
  if (!locked.some(({ id }) => id === userId)) {
    throw new ApiError(HttpStatus.NOT_FOUND, { code: 'USER_NOT_FOUND', message: 'No such user' });
  }
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: VIEW });
  return { user, isLastAdmin: admins.length === 1 && admins[0]!.id === userId };
}
