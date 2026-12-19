import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const configPath = path.join(repoRoot, '.dependency-cruiser.cjs');

function writeFixture(rootDir, relativePath, content) {
  const fullPath = path.join(rootDir, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

test('no-cross-app-test-imports flags cross-app test imports and allows same-app, packages, and integration/test', (t) => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'cairn-depcruise-au10-'));
  t.after(() => {
    rmSync(tempDir, { force: true, recursive: true });
  });

  writeFixture(tempDir, 'apps/server/src/local.ts', 'export const serverLocal = "server";\n');
  writeFixture(tempDir, 'apps/daemon/src/helper.ts', 'export const daemonHelper = "daemon";\n');
  writeFixture(tempDir, 'packages/shared/src/index.ts', 'export const sharedValue = "shared";\n');

  writeFixture(
    tempDir,
    'apps/server/test/bad.test.ts',
    ["import { daemonHelper } from '../../daemon/src/helper.ts';", 'void daemonHelper;', ''].join(
      '\n',
    ),
  );

  writeFixture(
    tempDir,
    'apps/server/test/good.test.ts',
    [
      "import { sharedValue } from '../../../packages/shared/src/index.ts';",
      "import { serverLocal } from '../src/local.ts';",
      'void serverLocal;',
      'void sharedValue;',
      '',
    ].join('\n'),
  );

  writeFixture(
    tempDir,
    'integration/test/cross.test.ts',
    [
      "import { daemonHelper } from '../../apps/daemon/src/helper.ts';",
      "import { serverLocal } from '../../apps/server/src/local.ts';",
      'void serverLocal;',
      'void daemonHelper;',
      '',
    ].join('\n'),
  );

  const localBin = path.join(repoRoot, 'node_modules', '.bin', 'dependency-cruiser');
  const result = spawnSync(
    localBin,
    ['--config', configPath, '--output-type', 'json', 'apps', 'integration', 'packages'],
    {
      cwd: tempDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_PATH: [path.join(repoRoot, 'node_modules'), process.env.NODE_PATH ?? '']
          .filter(Boolean)
          .join(path.delimiter),
      },
    },
  );

  assert.notEqual(
    result.stdout.trim(),
    '',
    `Expected JSON output from dependency-cruiser, stderr: ${result.stderr}`,
  );

  const report = JSON.parse(result.stdout);
  const violations = report.summary?.violations ?? [];

  const crossAppViolations = violations.filter((v) => v.rule?.name === 'no-cross-app-test-imports');
  assert.equal(crossAppViolations.length, 1);
  assert.equal(crossAppViolations[0].from, 'apps/server/test/bad.test.ts');
  assert.equal(crossAppViolations[0].to, 'apps/daemon/src/helper.ts');

  const goodViolations = violations.filter((v) => v.from === 'apps/server/test/good.test.ts');
  assert.deepEqual(goodViolations, []);

  const integrationViolations = violations.filter(
    (v) => v.from === 'integration/test/cross.test.ts',
  );
  assert.deepEqual(integrationViolations, []);
});
