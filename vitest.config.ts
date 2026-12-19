import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineConfig, type TestProjectConfiguration } from 'vitest/config';
import { scrubGitEnv } from './scripts/testing/scrub-git-env.mjs';
import { assertLocalTestRunAllowed, testRunWorkers } from './scripts/testing/test-admission.mjs';

assertLocalTestRunAllowed('vitest');
const workers = await testRunWorkers();

scrubGitEnv();

const ISOLATED_TEST_PATTERN =
  /\bvi\.(?:mock|doMock|unmock|resetModules|stubGlobal|stubEnv|useFakeTimers)\s*\(|\bglobalThis\.fetch\s*=|\bprocess\.env\./;

function collectServerTestFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectServerTestFiles(full));
    else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

function serverProjects(): TestProjectConfiguration[] {
  const serverDir = join(import.meta.dirname, 'apps', 'server');
  const testDir = join(serverDir, 'test');
  if (!existsSync(join(serverDir, 'vitest.config.ts')) || !existsSync(testDir)) {
    return ['apps/server'];
  }
  const isolated = collectServerTestFiles(testDir)
    .filter((file) => ISOLATED_TEST_PATTERN.test(readFileSync(file, 'utf8')))
    .map((file) => relative(serverDir, file).split(sep).join('/'))
    .sort();
  return [
    {
      test: {
        name: '@xiechimon/cairn',
        root: './apps/server',
        fsModuleCache: true,
        maxWorkers: workers,
        isolate: false,
        setupFiles: ['./test/tmpdir-cleanup-setup.ts'],
        testTimeout: 20_000,
        exclude: ['**/node_modules/**', '**/dist/**', ...isolated],
      },
    },
    ...(isolated.length > 0
      ? [
          {
            test: {
              name: '@xiechimon/cairn-isolated',
              root: './apps/server',
              fsModuleCache: true,
              maxWorkers: workers,
              isolate: true,
              setupFiles: ['./test/tmpdir-cleanup-setup.ts'],
              testTimeout: 20_000,
              include: isolated,
            },
          },
        ]
      : []),
  ];
}

const ALL_PROJECTS: TestProjectConfiguration[] = [
  'packages/*',
  ...serverProjects(),
  'apps/web',
  'apps/daemon',
  'infra/workers/*',
  'integration',
  'eval',
];
const HEAVY_PROJECTS = ['integration'];
const projectSet = process.env.VITEST_PROJECT_SET;
const projects =
  projectSet === 'integration'
    ? HEAVY_PROJECTS
    : projectSet === 'light'
      ? ALL_PROJECTS.filter((p) => typeof p !== 'string' || !HEAVY_PROJECTS.includes(p))
      : ALL_PROJECTS;

export default defineConfig({
  test: {
    fsModuleCache: true,
    maxWorkers: workers,
    projects,
  },
});
