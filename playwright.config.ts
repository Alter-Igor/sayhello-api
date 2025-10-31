import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  retries: 0,
  use: {
    baseURL: 'http://localhost:3035',
    headless: true,
    trace: 'on-first-retry'
  },
  webServer: {
    command: 'node server.js',
    port: 3035,
    env: { PORT: '3035', NODE_ENV: 'test' },
    reuseExistingServer: !process.env.CI,
    stderr: 'pipe',
    stdout: 'pipe'
  }
});

