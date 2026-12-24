import type { Metadata } from 'next';
import { returnPath } from '@/lib/return-path';
import { LoginForm } from './login-form';

export const metadata: Metadata = { title: 'Log in' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { next } = await searchParams;
  return (
    <main className="mx-auto mt-[12vh] max-w-sm px-4">
      <h1 className="mb-4 text-xl font-semibold">eSIM back office</h1>
      <LoginForm next={returnPath(typeof next === 'string' ? next : null)} />
    </main>
  );
}
