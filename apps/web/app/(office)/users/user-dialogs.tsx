'use client';

import { useState } from 'react';
import { ActionDialog } from '@/components/actions';
import { SelectField, TextField } from '@/components/field';
import { Note } from '@/components/panel';
import { ROLES } from '@/lib/codes';
import type { Role } from '@/lib/endpoints/auth';
import { createUser, type User, userCalls } from '@/lib/endpoints/users';

const ROLE_OPTIONS = Object.entries(ROLES);

/** What each role is for, as apps/api/src/auth/permissions.ts has it. */
const ROLE_HINTS: Record<Role, string> = {
  ADMIN: 'Everything, also refunds, settings and users.',
  OPERATIONS: 'Orders, listings and prices. No costs, and no decisions about refunds.',
  FINANCE: 'Looks at everything, sees costs and profit, and records payments and credits.',
};

function RoleField({ role, onChange }: { role: Role; onChange: (role: Role) => void }) {
  return (
    <SelectField
      label="Role"
      name="role"
      hint={ROLE_HINTS[role]}
      value={role}
      onChange={(value) => onChange(value as Role)}
      options={ROLE_OPTIONS}
    />
  );
}

/** Shown while it is typed, as it has to be told to someone else. */
function PasswordField({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  return (
    <TextField
      label="Password"
      name="password"
      hint="At least 12 characters. We don’t send it: tell it to them yourself."
      autoComplete="off"
      spellCheck={false}
      required
      minLength={12}
      maxLength={200}
      value={value}
      onChange={onChange}
    />
  );
}

export function NewUserDialog() {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('OPERATIONS');
  const [password, setPassword] = useState('');
  return (
    <ActionDialog
      title="New user"
      submit="Add user"
      onSubmit={async () => {
        await createUser({ email, name, role, password });
        return `${name} can log in now.`;
      }}
    >
      <TextField
        label="Name"
        name="name"
        autoComplete="off"
        required
        maxLength={100}
        value={name}
        onChange={setName}
      />
      <TextField
        label="Email"
        name="email"
        type="email"
        autoComplete="off"
        required
        value={email}
        onChange={setEmail}
      />
      <RoleField role={role} onChange={setRole} />
      <PasswordField value={password} onChange={setPassword} />
    </ActionDialog>
  );
}

interface Props {
  user: User;
  /** It is the account of whoever is looking. */
  isMe: boolean;
}

const LoggedOut = ({ isMe, who }: { isMe: boolean; who: string }) => (
  <Note look={isMe ? 'warning' : 'info'}>
    {isMe
      ? 'This is your own account: you are logged out at once.'
      : `${who} is logged out at once, wherever they are.`}
  </Note>
);

export function RoleDialog({ user: { id, name, role: before }, isMe }: Props) {
  const [role, setRole] = useState(before);
  return (
    <ActionDialog
      title={`Change the role of ${name}`}
      submit="Change role"
      isDisabled={role === before}
      onSubmit={async () => {
        await userCalls(id).changeRole(role);
        return `${name} has the role ${ROLES[role]} now.`;
      }}
    >
      <RoleField role={role} onChange={setRole} />
      <LoggedOut isMe={isMe} who={name} />
    </ActionDialog>
  );
}

export function PasswordDialog({ user: { id, name, active }, isMe }: Props) {
  const [password, setPassword] = useState('');
  return (
    <ActionDialog
      title={`Set a new password for ${name}`}
      submit="Set password"
      onSubmit={async () => {
        await userCalls(id).resetPassword(password);
        return `${name} has a new password.`;
      }}
    >
      <PasswordField value={password} onChange={setPassword} />
      {isMe ? (
        <Note>You stay logged in here, and are logged out everywhere else.</Note>
      ) : (
        <LoggedOut isMe={false} who={name} />
      )}
      {!active && <p>The account stays disabled.</p>}
    </ActionDialog>
  );
}

/** Disabling an account, or enabling it again. */
export function AccessDialog({ user: { id, name, active }, isMe }: Props) {
  return active ? (
    <ActionDialog
      title={`Disable ${name}?`}
      submit="Disable"
      isDangerous
      onSubmit={async () => {
        await userCalls(id).disable();
        return `${name} can no longer log in.`;
      }}
    >
      <LoggedOut isMe={isMe} who={name} />
      <p>What they did stays in the audit log. You can enable the account again.</p>
    </ActionDialog>
  ) : (
    <ActionDialog
      title={`Enable ${name} again?`}
      submit="Enable"
      onSubmit={async () => {
        await userCalls(id).enable();
        return `${name} can log in again.`;
      }}
    >
      <p>They log in with the same password as before.</p>
    </ActionDialog>
  );
}
