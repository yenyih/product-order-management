import { apiPost } from '../api.ts';

export type Role = 'ADMIN' | 'OPERATIONS' | 'FINANCE';

/** As in apps/api/src/auth/permissions.ts. */
export type Permission =
  | 'listings.view'
  | 'listings.edit'
  | 'prices.edit'
  | 'orders.view'
  | 'orders.manage'
  | 'purchases.retry'
  | 'refunds.approve'
  | 'refunds.confirm_unit'
  | 'refunds.record_credit'
  | 'profit.view'
  | 'settings.edit'
  | 'users.edit'
  | 'audit.view';

export interface Staff {
  id: string;
  email: string;
  name: string;
  role: Role;
  permissions: Permission[];
}

export const ME = '/admin/auth/me';

export const logIn = (email: string, password: string) =>
  apiPost<Staff>('/admin/auth/login', { email, password });
export const logOut = () => apiPost('/admin/auth/logout');
