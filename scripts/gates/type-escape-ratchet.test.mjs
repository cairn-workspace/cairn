import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'type-escape-ratchet.mjs');
const tempDirs = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-type-escape-ratchet-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Cairn Test']);
  git(dir, ['config', 'user.email', 'test@cairn.local']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function writeRepoFile(repoDir, relPath, content) {
  const fullPath = join(repoDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe('type-escape-ratchet', () => {
  it('fails scope self-check with exit code 2 when scanned files < minFiles', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 1;\n');
    writeRepoFile(repo, 'apps/server/src/b.ts', 'export const b = 2;\n');
    git(repo, ['add', '.']);

    const res = runCli(['--root', repo, '--min-files', '5']);
    assert.equal(res.status, 2);
    assert.match(res.stdout, /scanned 2 source files \(min 5\)/);
    assert.match(res.stderr, /FAIL: only scanned 2 files \(expected >= 5\)/);
  });

  it('writes exact baseline counts with --update-baseline and passes subsequent check', () => {
    const repo = createTempRepo();
    writeRepoFile(
      repo,
      'apps/server/src/one.ts',
      [
        'const x = value as unknown as string;',
        'const y = other as any;',
        '// biome-ignore lint/suspicious/noExplicitAny: legacy',
      ].join('\n'),
    );
    writeRepoFile(repo, 'packages/oar/src/two.tsx', 'export const ok = true;\n');
    writeRepoFile(repo, 'dist/bundle.js', 'const built = a as any; // biome-ignore\n');
    git(repo, ['add', '.']);

    const updateRes = runCli(['--root', repo, '--min-files', '2', '--update-baseline']);
    assert.equal(updateRes.status, 0);
    assert.match(
      updateRes.stdout,
      /scanned 2 source files \(min 2\): asUnknownAs=1, asAny=1, biomeIgnore=1/,
    );

    const baselineJson = JSON.parse(
      readFileSync(join(repo, 'scripts/gates/type-escape-baseline.json'), 'utf8'),
    );
    assert.deepEqual(baselineJson, {
      asAny: 1,
      asUnknownAs: 1,
      biomeIgnore: 1,
    });

    const checkRes = runCli(['--root', repo, '--min-files', '2']);
    assert.equal(checkRes.status, 0);
  });

  it('fails with exit code 1 when adding a new as unknown as, as any, or biome-ignore', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'apps/server/src/base.ts', 'export const base = 1;\n');
    writeRepoFile(repo, 'apps/server/src/target.ts', 'export const val = 1;\n');
    git(repo, ['add', '.']);

    const initRes = runCli(['--root', repo, '--min-files', '2', '--update-baseline']);
    assert.equal(initRes.status, 0);

    const cases = [
      {
        expectedKey: 'asUnknownAs',
        snippet: 'export const val = 1 as unknown as number;\n',
      },
      {
        expectedKey: 'asAny',
        snippet: 'export const val = 1 as any;\n',
      },
      {
        expectedKey: 'asUnknownAs',
        snippet: 'export const val = 1 as (unknown) as number;\n',
      },
      {
        expectedKey: 'asAny',
        snippet: 'export const val = 1 as (any);\n',
      },
      {
        expectedKey: 'asAny',
        snippet: 'export const val = <any>1;\n',
      },
      {
        expectedKey: 'asUnknownAs',
        snippet: 'export const input = 1;\nexport const val = <unknown>input as number;\n',
      },
      {
        expectedKey: 'asUnknownAs',
        snippet: 'export const input = 1;\nexport const val = <number>(input as unknown);\n',
      },
      {
        expectedKey: 'asUnknownAs',
        snippet: 'export const input = 1;\nexport const val = <number>(<unknown>input);\n',
      },
      {
        expectedKey: 'biomeIgnore',
        snippet: '// biome-ignore lint/suspicious/noExplicitAny: test\nexport const val = 1;\n',
      },
    ];

    for (const testCase of cases) {
      writeRepoFile(repo, 'apps/server/src/target.ts', testCase.snippet);
      const res = runCli(['--root', repo, '--min-files', '2']);
      assert.equal(res.status, 1);
      assert.match(res.stderr, new RegExp(`${testCase.expectedKey}: 1 > baseline 0`));
      assert.match(res.stderr, /apps\/server\/src\/target\.ts \(1\)/);
    }
  });

  it('does not count type-shaped text inside strings as an escape', () => {
    const repo = createTempRepo();
    writeRepoFile(
      repo,
      'apps/server/src/copy.ts',
      'export const copy = "use as any here and as unknown as there";\n',
    );
    writeRepoFile(repo, 'apps/server/src/clean.ts', 'export const clean = 1;\n');
    git(repo, ['add', '.']);

    const initRes = runCli(['--root', repo, '--min-files', '2', '--update-baseline']);
    assert.equal(initRes.status, 0, initRes.stderr);
    assert.match(initRes.stdout, /asUnknownAs=0, asAny=0, biomeIgnore=0/);
  });

  it('does not exclude similarly prefixed ratchet files', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'apps/server/src/base.ts', 'export const base = 1;\n');
    writeRepoFile(repo, 'scripts/type-escape-ratchet-evil.mjs', 'export const evil = 1;\n');
    git(repo, ['add', '.']);

    const initRes = runCli(['--root', repo, '--min-files', '2', '--update-baseline']);
    assert.equal(initRes.status, 0);

    writeRepoFile(
      repo,
      'scripts/type-escape-ratchet-evil.mjs',
      '// biome-ignore lint/suspicious/noExplicitAny: smuggled\nexport const evil = 1;\n',
    );
    const res = runCli(['--root', repo, '--min-files', '2']);
    assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.match(res.stderr, /scripts\/type-escape-ratchet-evil\.mjs/);
  });

  it('passes with exit code 0 when an escape is removed below baseline', () => {
    const repo = createTempRepo();
    writeRepoFile(
      repo,
      'apps/server/src/legacy.ts',
      'export const a = 1 as any;\nexport const b = 2 as unknown as string;\n',
    );
    writeRepoFile(repo, 'apps/server/src/clean.ts', 'export const c = 3;\n');
    git(repo, ['add', '.']);

    const initRes = runCli(['--root', repo, '--min-files', '2', '--update-baseline']);
    assert.equal(initRes.status, 0);

    writeRepoFile(repo, 'apps/server/src/legacy.ts', 'export const a = 1;\n');
    const checkRes = runCli(['--root', repo, '--min-files', '2']);
    assert.equal(checkRes.status, 0);
    assert.match(checkRes.stdout, /asUnknownAs=0, asAny=0, biomeIgnore=0/);
  });

  it('rejects net-new escapes vs --base-ref even when total stays below global baseline', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'apps/server/src/legacy.ts', 'export const a = 1 as unknown as string;\n');
    writeRepoFile(repo, 'apps/server/src/clean.ts', 'export const c = 3;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'base']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    // Global baseline has headroom (5 > current 1), mimicking main below cap.
    writeRepoFile(
      repo,
      'scripts/gates/type-escape-baseline.json',
      `${JSON.stringify({ asAny: 5, asUnknownAs: 5, biomeIgnore: 5 }, null, 2)}\n`,
    );
    git(repo, ['add', 'scripts/gates/type-escape-baseline.json']);

    // PR introduces +1 new as unknown as; total is 2 <= 5, but net delta vs baseSha is +1.
    writeRepoFile(repo, 'apps/server/src/clean.ts', 'export const c = 3 as unknown as number;\n');
    const failRes = runCli(['--root', repo, '--min-files', '2', '--base-ref', baseSha]);
    assert.equal(failRes.status, 1, `stdout=${failRes.stdout}\nstderr=${failRes.stderr}`);
    assert.match(failRes.stderr, /net-new type escapes vs/);
    assert.match(failRes.stderr, /asUnknownAs: \+1 net new/);
    assert.match(failRes.stderr, /apps\/server\/src\/clean\.ts \(\+1\)/);

    // Removing one legacy escape in the same PR yields net delta 0 -> passes.
    writeRepoFile(repo, 'apps/server/src/legacy.ts', 'export const a = "clean";\n');
    const passRes = runCli(['--root', repo, '--min-files', '2', '--base-ref', baseSha]);
    assert.equal(passRes.status, 0, `stdout=${passRes.stdout}\nstderr=${passRes.stderr}`);
  });
});
