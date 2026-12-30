import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  evaluateRatchet,
  scanApiRouteLiterals,
  scanRepoApiRoutes,
} from './api-route-ssot-ratchet.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('scanApiRouteLiterals counts single, double, and template /api/ strings while ignoring comments', () => {
  const source = [
    "const a = '/api/projects';",
    'const b = "/api/teams/default/runs";',
    'const c = `/api/teams/' + '$' + '{teamId}/tasks`;',
    "const ignored = 'https://example.com/api/other';",
    "// const commented = '/api/ignored';",
    "/* const block = '/api/ignored-block'; */",
  ].join('\n');

  assert.deepEqual(scanApiRouteLiterals(source), [
    '/api/projects',
    '/api/teams/default/runs',
    '/api/teams/' + '$' + '{teamId}/tasks',
  ]);
});

test('evaluateRatchet allows equal or reduced counts and reports shrink candidates', () => {
  const result = evaluateRatchet(
    {
      'apps/nsh/src/api/http.ts': 2,
      'apps/nsh/src/api/web-search.ts': 1,
    },
    {
      'apps/nsh/src/api/http.ts': 3,
      'apps/nsh/src/api/web-search.ts': 1,
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.shrunk, [{ file: 'apps/nsh/src/api/http.ts', count: 2, ceiling: 3 }]);
});

test('evaluateRatchet fails on net-new hardcoded /api/ strings in existing or new files', () => {
  const result = evaluateRatchet(
    {
      'apps/nsh/src/api/http.ts': 4,
      'apps/nsh/src/api/new-feature.ts': 1,
    },
    {
      'apps/nsh/src/api/http.ts': 3,
    },
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, [
    { file: 'apps/nsh/src/api/http.ts', count: 4, ceiling: 3 },
    { file: 'apps/nsh/src/api/new-feature.ts', count: 1, ceiling: 0 },
  ]);
});

test('api-route-ssot-ratchet CLI passes against committed baseline and task-cli has zero raw /api/ literals', () => {
  const counts = scanRepoApiRoutes(ROOT);
  assert.equal(Object.keys(counts).length, 0);
  const taskCliFiles = Object.keys(counts).filter((file) =>
    file.startsWith('packages/shared/src/node/task-cli/'),
  );
  assert.deepEqual(taskCliFiles, []);
  const output = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts/gates/api-route-ssot-ratchet.mjs')],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.match(output, /\[api-route-ssot-ratchet\] scanned \d+ files/);
});
