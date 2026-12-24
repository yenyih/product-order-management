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

/** Alone, for the seed, which needs nothing else. */
export function databaseUrl(): string {
  return required('DATABASE_URL');
}

export function loadConfig() {
  return {
    databaseUrl: databaseUrl(),
    valkeyUrl: required('VALKEY_URL'),
    port: port(),
  };
}
