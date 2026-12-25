'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { SWRConfig } from 'swr';
import { ROLES } from '@/lib/codes';
import { logOut, ME, type Staff } from '@/lib/endpoints/auth';
import { StaffContext, useStaff } from '@/lib/permissions';
import { useAction } from '@/lib/use-action';
import { useApi } from '@/lib/use-api';
import { Button } from './button';
import { ErrorNote } from './error-note';
import { Loaded } from './loaded';
import { NAVIGATION } from './navigation';
import { askBeforeLeaving } from './unsaved-changes';

/** Around every page of the back office. Without a session, reading who it is leads to the login. */
export function Shell({ children }: { children: ReactNode }) {
  return (
    // A cache of its own, so that nothing outlives the login.
    <SWRConfig value={{ provider: () => new Map() }}>
      <SignedIn>{children}</SignedIn>
    </SWRConfig>
  );
}

function SignedIn({ children }: { children: ReactNode }) {
  const request = useApi<Staff>(ME);
  if (!request.data) {
    return (
      <main className="mx-auto max-w-md p-6">
        <Loaded request={request}>{() => null}</Loaded>
      </main>
    );
  }
  return (
    <StaffContext value={request.data}>
      <div className="md:flex">
        <SideBar />
        <main className="min-w-0 flex-1 p-4 md:p-6">{children}</main>
      </div>
    </StaffContext>
  );
}

function SideBar() {
  const staff = useStaff();
  const pathname = usePathname();
  // Only for small screens: beside a wide page it is always open.
  const [isOpen, setIsOpen] = useState(false);
  const { busy, error, run } = useAction(async () => {
    await logOut();
    // A whole new page, so that nothing of this session stays in memory.
    window.location.assign('/login');
    await new Promise(() => {});
  });
  return (
    <header className="border-b border-line bg-white md:sticky md:top-0 md:flex md:h-dvh md:w-52 md:shrink-0 md:flex-col md:border-r md:border-b-0">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="font-semibold">eSIM back office</span>
        <span className="md:hidden">
          <Button aria-expanded={isOpen} aria-controls="menu" onClick={() => setIsOpen(!isOpen)}>
            Menu
          </Button>
        </span>
      </div>
      <div id="menu" className={`flex-1 flex-col px-2 pb-3 md:flex ${isOpen ? 'flex' : 'hidden'}`}>
        <nav aria-label="Main" className="flex-1">
          <ul className="space-y-0.5">
            {NAVIGATION.filter(({ permission }) => staff.permissions.includes(permission)).map(
              ({ href, text }) => {
                const isHere = pathname === href || (href !== '/' && pathname.startsWith(`${href}/`));
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      aria-current={isHere ? 'page' : undefined}
                      onClick={() => setIsOpen(false)}
                      className={`block rounded-md px-3 py-2 font-medium hover:no-underline ${
                        isHere ? 'bg-accent-soft text-accent' : 'text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      {text}
                    </Link>
                  </li>
                );
              },
            )}
          </ul>
        </nav>
        <div className="mt-3 space-y-2 border-t border-line px-3 pt-3">
          <p className="wrap-anywhere">
            {staff.name}
            {staff.name !== ROLES[staff.role] && (
              <span className="text-muted"> · {ROLES[staff.role]}</span>
            )}
          </p>
          <Button busy={busy} onClick={() => askBeforeLeaving(run)}>
            Log out
          </Button>
          {error !== null && <ErrorNote error={error} />}
          <p className="text-xs text-muted">All times are Malaysian time (MYT).</p>
        </div>
      </div>
    </header>
  );
}
