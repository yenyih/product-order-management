import { withQuery } from '../api.ts';
import type { Person } from './orders.ts';

export interface AuditEntry {
  id: string;
  createdAt: string;
  /** Null when the system acted. */
  actor: Person | null;
  action: string;
  entity: string;
  entityId: string;
  /** What people call it, such as an order's number. Null if it has no name. */
  about: string | null;
  before: unknown;
  after: unknown;
}

export const auditPath = (query: {
  entity?: string;
  entityId?: string;
  actorId?: string;
  from?: string;
  /** Not included. */
  to?: string;
  cursor?: string;
}) => withQuery('/admin/audit', query);
