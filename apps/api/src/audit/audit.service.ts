import { Injectable } from '@nestjs/common';
import type { Tx } from '../db/transaction.js';
import { Prisma } from '../generated/prisma/client.js';
import { maskText } from '../logging/redaction.js';

export interface AuditEntry {
  /** Null when the system acted. */
  actorId: string | null;
  /** Such as `user.disable`. */
  action: string;
  /** The model's name. What is done to a part of an order is found under the order. */
  entity: string;
  entityId: string;
  before: object | null;
  after: object | null;
}

/** Fields with one of these in their name are left out, such as `buyerEmail` and `tokenHash`. */
const DENIED = /qr_?code|iccid|password|token|secret|email/i;

/**
 * Without secrets and addresses, at any depth. Texts are masked too, but that is a safety net: to
 * record that an address changed, name the field, as in `{ changed: ['buyerEmail'] }`.
 */
function safe(value: object | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (value === null) return Prisma.DbNull;
  return JSON.parse(JSON.stringify(value), (key, item: unknown) => {
    if (DENIED.test(key)) return undefined;
    return typeof item === 'string' ? maskText(item) : item;
  }) as Prisma.InputJsonValue;
}

@Injectable()
export class AuditService {
  /** Pass the transaction that makes the change, so both are saved or neither is. */
  async record(tx: Tx, entries: AuditEntry[]): Promise<void> {
    await tx.auditLog.createMany({
      data: entries.map(({ before, after, ...entry }) => ({
        ...entry,
        before: safe(before),
        after: safe(after),
      })),
    });
  }
}
