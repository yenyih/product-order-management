function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

export function loadConfig() {
  return {
    databaseUrl: required('DATABASE_URL'),
    valkeyUrl: required('VALKEY_URL'),
    port: Number(process.env.PORT ?? 3000),
  };
}
