import type { Role } from '../generated/prisma/client.js';

export type Permission =
  | 'listings.view'
  | 'listings.edit'
  | 'prices.edit'
  | 'orders.view'
  /** Everything that settles an order, except buying again. */
  | 'orders.manage'
  | 'purchases.retry'
  | 'refunds.approve'
  | 'refunds.confirm_unit'
  | 'refunds.record_credit'
  /** Also what an eSIM costs us. */
  | 'profit.view'
  | 'settings.edit'
  | 'users.edit'
  | 'audit.view';

const ALL: Role[] = ['ADMIN', 'OPERATIONS', 'FINANCE'];

const ALLOWED: Record<Permission, Role[]> = {
  'listings.view': ALL,
  'listings.edit': ['ADMIN', 'OPERATIONS'],
  'prices.edit': ['ADMIN', 'OPERATIONS'],
  'orders.view': ALL,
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

export const can = (role: Role, permission: Permission): boolean =>
  ALLOWED[permission].includes(role);

export const permissionsOf = (role: Role): Permission[] =>
  (Object.keys(ALLOWED) as Permission[]).filter((permission) => can(role, permission));
