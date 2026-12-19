import { defineConfig } from '@playwright/test';
import { slotPortReport, slotResources, slotWorkerBudget } from '../../scripts/testing/heavy-slots.mjs';
import { admitTestRun, assertLocalTestRunAllowed } from '../../scripts/testing/test-admission.mjs';

assertLocalTestRunAllowed('playwright');
const lease = await admitTestRun();
const workers = slotWorkerBudget(lease) ?? undefined;
const resources = lease === null ? null : slotResources(lease.slot, { ...process.env, E2E_PORT: process.env.E2E_PORT ?? '8399' });
const PORT = resources?.port ?? Number(process.env.E2E_PORT ?? 8399);
const distArg = resources ? `--distDir ${JSON.stringify(resources.distDir)}` : '';
if (resources && lease) {
  process.env.E2E_DIST_DIR = resources.distDir;
  if (process.env.TEST_WORKER_INDEX === undefined) {
    const conflict = slotPortReport({ slot: lease.slot, env: { ...process.env, E2E_PORT: process.env.E2E_PORT ?? '8399' } });
    if (conflict !== null) throw new Error(conflict);
    console.log(`[e2e] slot ${lease.slot}: E2E_PORT=${PORT}, build output ${resources.distDir}`);
  }
}

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/port-holder-guard.ts',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  workers,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 732 },
    colorScheme: 'dark',
    locale: 'zh-CN',
    video: process.env.CAIRN_E2E_VIDEO ? 'on' : 'off',
  },
  webServer: {
    command: `node ../../scripts/testing/e2e-web-server.mjs --port ${PORT} ${distArg}`,
    url: `http://127.0.0.1:${PORT}/app`,
    reuseExistingServer: lease === null,
    timeout: 120_000,
  },
});
