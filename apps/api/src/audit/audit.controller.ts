import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../auth/session.guard.js';
import { PrismaService } from '../db/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { parseInput } from '../http/api-error.js';
import { id, text, time } from '../http/input.js';
import { encodeCursor, limit, type Page, pageOf, timeCursor } from '../http/paging.js';

const query = z.strictObject({
  entity: text(60).optional(),
  entityId: text(200).optional(),
  actorId: id.optional(),
  from: time.optional(),
  /** Not included. */
  to: time.optional(),
  cursor: timeCursor.optional(),
  limit,
});

interface AuditView {
  id: string;
  createdAt: Date;
  /** Null when the system acted. */
  actor: { id: string; name: string } | null;
  action: string;
  entity: string;
  entityId: string;
  before: unknown;
  after: unknown;
}

@Controller('admin/audit')
export class AuditController {
  constructor(private readonly db: PrismaService) {}

  /** The newest first. */
  @Get()
  @RequirePermission('audit.view')
  async list(@Query() input: unknown): Promise<Page<AuditView>> {
    const { entity, entityId, actorId, from, to, cursor, limit } = parseInput(query, input);
    const conditions = [
      Prisma.sql`true`,
      ...(entity ? [Prisma.sql`a.entity = ${entity}`] : []),
      ...(entityId ? [Prisma.sql`a."entityId" = ${entityId}`] : []),
      ...(actorId ? [Prisma.sql`a."actorId" = ${actorId}::uuid`] : []),
      ...(from ? [Prisma.sql`a."createdAt" >= ${from}::timestamptz`] : []),
      ...(to ? [Prisma.sql`a."createdAt" < ${to}::timestamptz`] : []),
      ...(cursor
        ? [Prisma.sql`(a."createdAt", a.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`]
        : []),
    ];
    const rows = await this.db.$queryRaw<AuditView[]>`
      SELECT a.id, a."createdAt", a.action, a.entity, a."entityId", a.before, a.after,
             CASE WHEN u.id IS NOT NULL THEN json_build_object('id', u.id, 'name', u.name) END AS actor
      FROM "AuditLog" a LEFT JOIN "User" u ON u.id = a."actorId"
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY a."createdAt" DESC, a.id DESC LIMIT ${limit + 1}`;
    return pageOf(rows, limit, (last) => encodeCursor({ at: last.createdAt, id: last.id }));
  }
}
