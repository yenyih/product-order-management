function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

function port(): number {
  const value = process.env.PORT ?? '3000';
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > 65535) {
    throw new Error(`Invalid PORT "${value}": use a whole number from 1 to 65535`);
  }
  return number;
}

function positive(name: string, fallback: string): number {
  const value = process.env[name] ?? fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1) {
    throw new Error(`Invalid ${name} "${value}": use a whole number from 1`);
  }
  return number;
}

/** AES-256 needs exactly 32 bytes. The value is a secret, so no error repeats it. */
function tokenEncryptionKey(): Buffer {
  const value = required('TOKEN_ENCRYPTION_KEY');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error('Invalid TOKEN_ENCRYPTION_KEY: use 32 random bytes as base64');
  }
  return Buffer.from(value, 'base64');
}

/** Alone, for the seed, which needs nothing else. */
export function databaseUrl(): string {
  return required('DATABASE_URL');
}

export function loadConfig() {
  return {
    databaseUrl: databaseUrl(),
    valkeyUrl: required('VALKEY_URL'),
    port: port(),
    /** Purchases started per second, over all workers together. */
    providerCreateQps: positive('PROVIDER_CREATE_QPS', '10'),
  };
}

/** What the provider client needs. Only processes that use it have to set these. */
export function providerConfig() {
  return {
    baseUrl: required('PROVIDER_BASE_URL').replace(/\/+$/, ''),
    accountId: required('PROVIDER_ACCOUNT_ID'),
    secret: required('PROVIDER_SECRET'),
    tokenKey: tokenEncryptionKey(),
    timeoutMs: positive('PROVIDER_TIMEOUT_MS', '10000'),
  };
}
