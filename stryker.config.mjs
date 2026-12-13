/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'pnpm',
  testRunner: 'vitest',
  incremental: true,
  incrementalFile: '.cache/stryker-incremental.json',
  reporters: ['clear-text', 'json'],
  jsonReporter: {
    fileName: '.cache/stryker-report.json',
  },
  thresholds: {
    high: 80,
    low: 60,
    break: 60,
  },
  mutate: [
    'apps/server/src/**/*.ts',
    'apps/daemon/src/**/*.ts',
    'packages/shared/src/**/*.ts',
    '!**/*.test.ts',
    '!**/*.d.ts',
  ],
};
