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

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

/** Alone, because logging starts before the rest of the config is read. */
export function logLevel(): string {
  const value = process.env.LOG_LEVEL || 'info';
  if (!LOG_LEVELS.includes(value)) {
    const known = `${LOG_LEVELS.slice(0, -1).join(', ')} or ${LOG_LEVELS.at(-1)}`;
    throw new Error(`Invalid LOG_LEVEL "${value}": use ${known}`);
  }
  return value;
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

/** What the website's endpoints need. Only the API has to set these. */
export function websiteConfig() {
  return {
    apiKey: required('WEBSITE_API_KEY'),
    /** Each unit spends real money, so a bug or a stolen key must not buy thousands. */
    maxUnitsPerOrder: positive('MAX_UNITS_PER_ORDER', '50'),
  };
}

/** What links to the order page are made of. Only processes that send them have to set these. */
export function orderPageConfig() {
  const secret = required('ORDER_PAGE_SECRET');
  // It is a secret, so the error doesn't repeat it.
  if (secret.length < 32) {
    throw new Error('Invalid ORDER_PAGE_SECRET: use at least 32 characters');
  }
  return { secret, url: required('ORDER_PAGE_URL').replace(/\/+$/, '') };
}

/** Where emails are posted to. Only processes that send them have to set it. */
export function mailUrl(): string {
  return required('MAIL_URL');
}

/** What the provider signs its webhooks with. Only the API has to set it. */
export function webhookSecret(): string {
  return required('PROVIDER_WEBHOOK_SECRET');
}

/** What every call to a marketplace needs. Its tokens are stored under `tokenKey`. */
export function marketplaceConfig() {
  return {
    tokenKey: tokenEncryptionKey(),
    timeoutMs: positive('MARKETPLACE_TIMEOUT_MS', '10000'),
  };
}

/** Orders placed on a marketplace before this were served without us. Only the worker needs it. */
export function marketplaceGoLiveAt(): Date {
  const value = required('MARKETPLACE_GO_LIVE_AT');
  const time = new Date(value);
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(value) || Number.isNaN(time.getTime())) {
    throw new Error(
      `Invalid MARKETPLACE_GO_LIVE_AT "${value}": use a time such as 2026-12-24T09:00:00+08:00`,
    );
  }
  return time;
}

export function shopeeConfig() {
  return {
    baseUrl: required('SHOPEE_BASE_URL').replace(/\/+$/, ''),
    partnerId: required('SHOPEE_PARTNER_ID'),
    partnerKey: required('SHOPEE_PARTNER_KEY'),
    shopId: required('SHOPEE_SHOP_ID'),
    /** From the seller's authorisation. Used once, when no tokens are stored yet. */
    refreshToken: required('SHOPEE_REFRESH_TOKEN'),
    /** Exactly as registered with Shopee, because pushes are signed with it. */
    pushUrl: required('SHOPEE_PUSH_URL'),
  };
}

export function lazadaConfig() {
  return {
    baseUrl: required('LAZADA_BASE_URL').replace(/\/+$/, ''),
    /** Tokens are renewed at an address of their own. */
    authUrl: required('LAZADA_AUTH_URL').replace(/\/+$/, ''),
    appKey: required('LAZADA_APP_KEY'),
    appSecret: required('LAZADA_APP_SECRET'),
    /** From the seller's authorisation. Used once, when no tokens are stored yet. */
    refreshToken: required('LAZADA_REFRESH_TOKEN'),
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
