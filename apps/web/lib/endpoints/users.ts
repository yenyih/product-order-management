import { apiPost, withQuery } from '../api.ts';
import type { Role } from './auth.ts';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** Whether they can log in. */
  active: boolean;
  createdAt: string;
}

const USERS = '/admin/users';
export const usersPath = (query: { cursor?: string; limit?: string }) => withQuery(USERS, query);

export const createUser = (input: { email: string; name: string; role: Role; password: string }) =>
  apiPost<User>(USERS, input);

export const userCalls = (id: string) => ({
  changeRole: (role: Role) => apiPost<User>(`${USERS}/${id}/role`, { role }),
  disable: () => apiPost<User>(`${USERS}/${id}/disable`),
  enable: () => apiPost<User>(`${USERS}/${id}/enable`),
  resetPassword: (password: string) => apiPost<User>(`${USERS}/${id}/reset-password`, { password }),
});
