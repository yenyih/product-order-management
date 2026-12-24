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
      PROVIDER_BASE_URL: 'http://127.0.0.1:1/openapi',
      PROVIDER_ACCOUNT_ID: 'CHANNEL_001',
      PROVIDER_SECRET: 'test-provider-secret',
      // The mock signs its webhooks with PROVIDER_SECRET.
      PROVIDER_WEBHOOK_SECRET: 'test-provider-secret',
      WEBSITE_API_KEY: 'test-website-key',
      TOKEN_ENCRYPTION_KEY: 'dGVzdC1vbmx5LXRva2VuLWVuY3J5cHRpb24ta2V5ISE=',
      ORDER_PAGE_SECRET: 'test-only-order-page-secret-32-chars',
      ORDER_PAGE_URL: 'http://localhost:3001/order',
      MAIL_URL: 'http://127.0.0.1:1/mail',
    },
    maxWorkers: 4,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
