import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // Local test values only. Nothing listens on the address until a test starts the mock.
    env: {
      LOG_LEVEL: process.env.LOG_LEVEL || 'silent',
      SEED_LOCAL_USERS: 'true',
      PROVIDER_BASE_URL: 'http://127.0.0.1:1/openapi',
      PROVIDER_ACCOUNT_ID: 'CHANNEL_001',
      PROVIDER_SECRET: 'test-provider-secret',
      // The mock signs its webhooks with PROVIDER_SECRET.
      PROVIDER_WEBHOOK_SECRET: 'test-provider-secret',
      WEB_ORIGIN: 'http://localhost:3001',
      WEBSITE_API_KEY: 'test-website-key',
      TOKEN_ENCRYPTION_KEY: 'dGVzdC1vbmx5LXRva2VuLWVuY3J5cHRpb24ta2V5ISE=',
      ORDER_PAGE_SECRET: 'test-only-order-page-secret-32-chars',
      ORDER_PAGE_URL: 'http://localhost:3001/order',
      MARKETPLACE_GO_LIVE_AT: '2020-01-01T00:00:00Z',
      SHOPEE_BASE_URL: 'http://127.0.0.1:1/shopee',
      SHOPEE_PARTNER_ID: '2001887',
      SHOPEE_PARTNER_KEY: 'test-shopee-partner-key',
      SHOPEE_SHOP_ID: '14701711',
      SHOPEE_REFRESH_TOKEN: 'test-shopee-refresh-token',
      SHOPEE_PUSH_URL: 'http://127.0.0.1:1/webhooks/shopee',
      LAZADA_BASE_URL: 'http://127.0.0.1:1/lazada/rest',
      LAZADA_AUTH_URL: 'http://127.0.0.1:1/lazada/rest',
      LAZADA_APP_KEY: '123456',
      LAZADA_APP_SECRET: 'test-lazada-app-secret',
      LAZADA_REFRESH_TOKEN: 'test-lazada-refresh-token',
      MAIL_URL: 'http://127.0.0.1:1/mail',
    },
    maxWorkers: 4,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
