import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'tests/e2e', fullyParallel: true, workers: 5, timeout: 45_000, expect: { timeout: 10_000 }, reporter: 'list',
  globalSetup: './tests/e2e/setup.ts',
  use: { baseURL: process.env.E2E_URL ?? 'http://127.0.0.1:18300', viewport: { width: 1366, height: 820 }, trace: 'retain-on-failure',
    // On Windows, headless Chromium sometimes never sends a new tab's first request (seen on the wire: no connection
    // is opened). Fail such a load quickly and retry in a new browser; Playwright then reports the test as flaky.
    // A deployed site is downloaded over a real connection by several new browsers at once, so allow longer there.
    navigationTimeout: process.env.E2E_URL ? 30_000 : 8000,
  },
  retries: 2,
  projects: [
    { name: 'features', testIgnore: /performance/ },
    // Measured alone, so other tests do not distort the numbers.
    { name: 'performance', testMatch: /performance/, dependencies: ['features'] },
  ],
});
