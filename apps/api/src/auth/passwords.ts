import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { busy } from '../http/api-error.js';
import { atMost } from '../http/at-most.js';

const runArgon2 = promisify(argon2);

/** OWASP's advice for argon2id: 19 MiB (in KiB), 2 passes, 1 lane. About 40 ms. */
const COST = { memory: 19_456, passes: 2, parallelism: 1 };
const KEY_BYTES = 32;

/** Each run takes 19 MiB and a thread that files and lookups need too, so a flood of logins waits. */
const MAX_RUNNING = 4;
/** About 200 ms of work. */
const MAX_WAITING = 16;
const limited = atMost(MAX_RUNNING, MAX_WAITING, () => busy('logins', 1));

/** Throws 503 at once if too many are waiting. */
const derive = (...args: Parameters<typeof runArgon2>): Promise<Buffer> =>
  limited(() => runArgon2(...args));

export const MIN_PASSWORD_LENGTH = 12;
export const newPassword = z.string().min(MIN_PASSWORD_LENGTH).max(200);

/** The same password can be typed as different characters, depending on the system. */
const messageOf = (password: string) => password.normalize('NFKC');

/** In the usual format of argon2 hashes, which names the costs it was made with. */
export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const key = await derive('argon2id', {
    ...COST,
    message: messageOf(password),
    nonce,
    tagLength: KEY_BYTES,
  });
  const { memory, passes, parallelism } = COST;
  return ['', 'argon2id', 'v=19', `m=${memory},t=${passes},p=${parallelism}`, plain(nonce), plain(key)].join('$');
}

const plain = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
const STORED = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/;

/** False too if `stored` is no hash of ours. */
export async function isPassword(password: string, stored: string): Promise<boolean> {
  const [, memory, passes, parallelism, nonce, key] = STORED.exec(stored) ?? [];
  if (!key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await derive('argon2id', {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    message: messageOf(password),
    nonce: Buffer.from(nonce!, 'base64'),
    tagLength: expected.length,
  });
  return timingSafeEqual(actual, expected);
}
