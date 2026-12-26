import { expect, it } from 'vitest';
import { hashPassword, isPassword } from './passwords.js';

it('checks the password it was made from, and no other', async () => {
  const stored = await hashPassword('correct horse battery');
  expect(await isPassword('correct horse battery', stored)).toBe(true);
  expect(await isPassword('wrong horse battery', stored)).toBe(false);
});

it('lets 4 run and 16 wait, and refuses more until those are done', async () => {
  const results = await Promise.allSettled(
    Array.from({ length: 25 }, (_, index) => hashPassword(`password ${index}`)),
  );
  const refused = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  expect(refused).toHaveLength(5);
  expect(refused[0]).toMatchObject({
    status: 503,
    body: { code: 'BUSY' },
    headers: { 'Retry-After': '1' },
  });
  await expect(hashPassword('after them')).resolves.toMatch(/^\$argon2id\$/);
});
