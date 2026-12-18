import { defineConfig } from 'vitest/config';
import { assertLocalTestRunAllowed, testRunWorkers } from '../../scripts/test-admission.mjs';

assertLocalTestRunAllowed('vitest');
const workers = await testRunWorkers();

export default defineConfig({
  oxc: { tsconfig: false },
  test: { include: ['test/**/*.test.ts'], fsModuleCache: true, maxWorkers: workers },
});
