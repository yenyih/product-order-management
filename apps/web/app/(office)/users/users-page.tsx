'use client';

import Link from 'next/link';
import { ActionArea, useActions } from '@/components/actions';
import { Button } from '@/components/button';
import { type Column, DataTable } from '@/components/data-table';
import { Note, PageHead } from '@/components/panel';
import { Badge, Time } from '@/components/values';
import type { Page } from '@/lib/api';
import { ROLES } from '@/lib/codes';
import { type User, usersPath } from '@/lib/endpoints/users';
import { useCan, useStaff } from '@/lib/permissions';
import { useApi } from '@/lib/use-api';
import { useFilters } from '@/lib/use-filters';
import { AccessDialog, NewUserDialog, PasswordDialog, RoleDialog } from './user-dialogs';

export function UsersPage() {
  if (!useCan('users.edit')) {
    return (
      <>
        <PageHead title="Users" />
        <Note>Only admins see and change the users.</Note>
      </>
    );
  }
  return <UserList />;
}

const COLUMNS: Column<User>[] = [
  { head: 'Name', cell: (user) => <NameCell user={user} /> },
  { head: 'Role', cell: ({ role }) => ROLES[role] },
  {
    head: 'Status',
    cell: ({ active }) => <Badge label={active ? ['Active', 'good'] : ['Disabled', 'neutral']} />,
  },
  { head: 'Added (MYT)', cell: ({ createdAt }) => <Time value={createdAt} bare /> },
  { head: 'Actions', cell: (user) => <Actions user={user} /> },
];

function UserList() {
  const { get } = useFilters();
  const users = useApi<Page<User>>(usersPath({ cursor: get('cursor') }));
  return (
    <ActionArea reload={users.reload}>
      <PageHead title="Users">
        <NewUser />
      </PageHead>
      <DataTable title="Users" columns={COLUMNS} page={users} empty="No users." />
    </ActionArea>
  );
}

function NewUser() {
  const { open } = useActions();
  return (
    <Button look="primary" onClick={() => open(<NewUserDialog />)}>
      New user
    </Button>
  );
}

function NameCell({ user: { id, name, email } }: { user: User }) {
  const isMe = useStaff().id === id;
  return (
    <div className="min-w-40">
      <p className="font-medium wrap-anywhere">
        {name}
        {isMe && <span className="font-normal text-muted"> (you)</span>}
      </p>
      <p className="text-xs text-muted wrap-anywhere">{email}</p>
      <Link href={`/audit?entity=User&entityId=${id}`} className="text-xs">
        Changes to this user
      </Link>
    </div>
  );
}

function Actions({ user }: { user: User }) {
  const { open } = useActions();
  const isMe = useStaff().id === user.id;
  const { name, active } = user;
  return (
    <div className="flex min-w-60 flex-wrap gap-2">
      <Button
        aria-label={`Change the role of ${name}`}
        onClick={() => open(<RoleDialog user={user} isMe={isMe} />)}
      >
        Role
      </Button>
      <Button
        aria-label={`Set a password for ${name}`}
        onClick={() => open(<PasswordDialog user={user} isMe={isMe} />)}
      >
        Password
      </Button>
      <Button
        aria-label={`${active ? 'Disable' : 'Enable'} ${name}`}
        onClick={() => open(<AccessDialog user={user} isMe={isMe} />)}
      >
        {active ? 'Disable' : 'Enable'}
      </Button>
    </div>
  );
}
