import { defineConfig, devices } from '@playwright/test';

/** `pnpm --filter web e2e [name]` builds everything, starts it, runs the tests and stops it. */
export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts',
  // One, as the whole system runs beside it.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 800 },
    // For a host that Playwright has no Chromium for: the path of another one.
    launchOptions: { executablePath: process.env.E2E_CHROMIUM },
    actionTimeout: 15_000,
    baseURL: process.env.E2E_WEB_URL,
    // Traces and pictures would hold QR codes, so there are none.
    trace: 'off',
    screenshot: 'off',
  },
});
