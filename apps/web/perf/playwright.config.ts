import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.PERF_PORT ?? 8498);

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.perf\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 720_000,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 732 },
    colorScheme: 'dark',
    locale: 'zh-CN',
  },
  webServer: {
    command: 'node perf/serve.mjs',
    cwd: '..',
    url: `http://127.0.0.1:${PORT}/app`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
