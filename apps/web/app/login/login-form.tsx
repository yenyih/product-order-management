'use client';

import { type FormEvent, useState } from 'react';
import { Button } from '@/components/button';
import { ErrorNote } from '@/components/error-note';
import { TextField } from '@/components/field';
import { fieldErrors } from '@/lib/codes';
import { logIn } from '@/lib/endpoints/auth';
import { useAction } from '@/lib/use-action';

/** `next` is a path of this app, see lib/return-path.ts. */
export function LoginForm({ next }: { next: string }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction(async () => {
    await logIn(email, password);
    window.location.assign(next);
    // The button stays busy until the page is gone.
    await new Promise(() => {});
  });
  const wrong = fieldErrors(error);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run();
  };
  return (
    // Should the script not have loaded yet, a POST at least keeps the password out of the address.
    <form
      method="post"
      onSubmit={submit}
      className="space-y-4 rounded-lg border border-line bg-white p-5"
    >
      {next !== '/' && <p className="text-muted">Log in to go on where you were.</p>}
      <TextField
        label="Email"
        name="email"
        error={wrong.get('email')}
        type="email"
        autoComplete="username"
        required
        value={email}
        onChange={setEmail}
      />
      <TextField
        label="Password"
        name="password"
        error={wrong.get('password')}
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={setPassword}
      />
      {error !== null && <ErrorNote error={error} atFields={['email', 'password']} />}
      <Button type="submit" look="primary" busy={busy}>
        Log in
      </Button>
    </form>
  );
}
