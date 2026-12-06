import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  workers: 1,
  projects: [
    { name: 'unit', testMatch: '**/*.unit.spec.ts' },
    {
      name: 'browser',
      testMatch: '**/*.browser.spec.ts',
      timeout: 90_000,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:3001',
        trace: 'retain-on-failure',
      },
    },
  ],
});
