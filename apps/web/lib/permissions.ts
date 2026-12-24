'use client';

import { createContext, useContext } from 'react';
import type { Permission, Staff } from './endpoints/auth.ts';

export const StaffContext = createContext<Staff | null>(null);

/** Who is logged in. Only under app/(office), whose layout provides it. */
export function useStaff(): Staff {
  const staff = useContext(StaffContext);
  if (!staff) throw new Error('useStaff is only for pages of the back office');
  return staff;
}

/** For hiding what the API would refuse. It is a courtesy: the API decides. */
export const useCan = (permission: Permission): boolean =>
  useStaff().permissions.includes(permission);
