import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';
import { ApiError } from '../http/api-error.js';

const runArgon2 = promisify(argon2);

/** OWASP's advice for argon2id: 19 MiB (in KiB), 2 passes, 1 lane. About 40 ms. */
const COST = { memory: 19_456, passes: 2, parallelism: 1 };
const KEY_BYTES = 32;

/** Each run takes 19 MiB and a thread that files and lookups need too, so a flood of logins waits. */
const MAX_RUNNING = 4;
/** About 200 ms of work. */
const MAX_WAITING = 16;
let running = 0;
const waiting: (() => void)[] = [];

/** Throws 503 at once if too many are waiting. */
async function derive(...args: Parameters<typeof runArgon2>): Promise<Buffer> {
  if (running < MAX_RUNNING) running += 1;
  else if (waiting.length < MAX_WAITING) {
    // Whoever ends hands its place over, so `running` stays the same.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    throw new ApiError(
      HttpStatus.SERVICE_UNAVAILABLE,
      { code: 'BUSY', message: 'Too many logins at once. Try again in a moment' },
      { 'Retry-After': '1' },
    );
  }
  try {
    return await runArgon2(...args);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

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
