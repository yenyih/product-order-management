import { existsSync } from 'node:fs';
import type { NextConfig } from 'next';

// For `next dev`, which can't be started with Node's --env-file. Variables that are already set win.
const envFile = '../../.env';
if (existsSync(envFile)) process.loadEnvFile(envFile);

const headers = (source: string, values: Record<string, string>) => ({
  source,
  headers: Object.entries(values).map(([key, value]) => ({ key, value })),
});

/** The content security policy is in proxy.ts, as it differs with every request. */
const config: NextConfig = {
  poweredByHeader: false,
  // Without the tests, which use files of the API.
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  // `next dev` would otherwise write an AGENTS.md here.
  agentRules: false,
  // A check of the provider's catalogue takes long. The browser itself gives up on anything else
  // after 30 seconds, see lib/api.ts.
  experimental: { proxyTimeout: 190_000 },
  headers: () =>
    Promise.resolve([
      headers('/:path*', {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
        'X-Robots-Tag': 'noindex, nofollow',
        'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), payment=()',
      }),
      // Its address is what opens it, so no other site may learn it. The last value counts.
      headers('/order/:path*', { 'Referrer-Policy': 'no-referrer' }),
    ]),
  // The same address must not be in the output of `next dev` either.
  logging: { incomingRequests: { ignore: [/^\/order\//] } },
};

export default config;
