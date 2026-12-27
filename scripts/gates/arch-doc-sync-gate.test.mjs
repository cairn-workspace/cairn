import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  checkArchitectureDocIndex,
  evaluatePriorArtCheck,
  hasPriorArtSection,
} from './arch-doc-sync-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const GATE_SCRIPT = resolve(import.meta.dirname, 'arch-doc-sync-gate.mjs');

const PR_7650_TITLE =
  'fix(daemon,oar-runtime): bound probe concurrency and retry only incomplete runtimes';
const PR_7650_FILES = [
  'apps/daemon/src/runtime/oar/presence-capabilities.ts',
  'apps/daemon/src/runtime/oar/provider-refresh-schedule.ts',
  'apps/daemon/test/presence-incomplete-probe-retry.test.ts',
  'packages/oar-runtime/src/managed-install.ts',
  'packages/oar-runtime/test/probe-all-concurrency.test.ts',
];
const PR_7650_BODY = `Closes #7646

## Summary

Fixes the \`cairn-runner\` startup and incomplete-probe retry CPU storm (376-519% CPU measured in an isolated \`Cairn.app 0.1.9848\` run) by bounding concurrent probes and retrying only incomplete runtimes instead of re-probing everything globally.

### Before / After

| Scenario | Before | After |
| --- | --- | --- |
| Startup \`probeAllManagedRuntimes\` | Unbounded \`Promise.all\` spawns all 25 managed runtimes concurrently | \`runWithConcurrency\` caps peak concurrency at \`2\` |
| \`scheduleIncompleteRetry\` | Called \`startProbe(true)\` globally | Calls \`discovery.retryRuntimes\` for only the incomplete runtime(s) |

## Verification

- \`packages/oar-runtime/test/probe-all-concurrency.test.ts\`: 1 passed
- \`apps/daemon/test/presence-incomplete-probe-retry.test.ts\`: 6 passed
`;

function withTempRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'arch-doc-sync-test-'));
  try {
    mkdirSync(join(dir, 'docs', 'architecture'), { recursive: true });
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('arch-doc-sync-gate', () => {
  it('passes architecture doc index check on the current repository', () => {
    const result = checkArchitectureDocIndex(REPO_ROOT);
    assert.equal(result.ok, true, result.errors.join('\n'));
    assert.ok(result.diskCount >= 16);
  });

  it('fails when an unindexed docs/architecture/99-test.md exists', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'docs', 'architecture', '01-overview.md'), '# Overview\n');
      writeFileSync(join(dir, 'docs', 'architecture', '99-test.md'), '# Test\n');
      writeFileSync(
        join(dir, 'ARCHITECTURE.md'),
        '1. [01. Overview](./docs/architecture/01-overview.md)\n',
      );
      writeFileSync(join(dir, 'docs', 'README.md'), '- `architecture/01-overview.md` — overview\n');

      const result = checkArchitectureDocIndex(dir);
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some((e) => e.includes('99-test.md') && e.includes('ARCHITECTURE.md')),
      );
      assert.ok(
        result.errors.some((e) => e.includes('99-test.md') && e.includes('docs/README.md')),
      );
    });
  });

  it('fails when ARCHITECTURE.md or docs/README.md links to a missing architecture doc', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'docs', 'architecture', '01-overview.md'), '# Overview\n');
      writeFileSync(
        join(dir, 'ARCHITECTURE.md'),
        '1. [01. Overview](./docs/architecture/01-overview.md)\n2. [99. Ghost](./docs/architecture/99-ghost.md)\n',
      );
      writeFileSync(
        join(dir, 'docs', 'README.md'),
        '- `architecture/01-overview.md` — overview\n- `architecture/98-missing.md` — missing\n',
      );

      const result = checkArchitectureDocIndex(dir);
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some((e) => e.includes('99-ghost.md') && e.includes('ARCHITECTURE.md')),
      );
      assert.ok(
        result.errors.some((e) => e.includes('98-missing.md') && e.includes('docs/README.md')),
      );
    });
  });

  it('fails on real PR #7650 body (touches apps/daemon/src/runtime/ with no Prior Art section)', () => {
    const result = evaluatePriorArtCheck({
      title: PR_7650_TITLE,
      body: PR_7650_BODY,
      changedFiles: PR_7650_FILES,
    });
    assert.equal(result.ok, false);
    assert.equal(result.required, true);
    assert.ok(result.coreFiles.includes('apps/daemon/src/runtime/oar/presence-capabilities.ts'));
    assert.ok(result.coreFiles.includes('packages/oar-runtime/src/managed-install.ts'));
  });

  it('passes PR #7650 once a Prior art line or ## Prior Art section is present', () => {
    const withInline = evaluatePriorArtCheck({
      title: PR_7650_TITLE,
      body: `${PR_7650_BODY}\nPrior art: N/A (pure bug fix bounding existing probe concurrency)\n`,
      changedFiles: PR_7650_FILES,
    });
    assert.equal(withInline.ok, true);

    const withHeading = evaluatePriorArtCheck({
      title: PR_7650_TITLE,
      body: `${PR_7650_BODY}\n## Prior Art\n\n- Bounded worker pool pattern already used in runner helpers.\n`,
      changedFiles: PR_7650_FILES,
    });
    assert.equal(withHeading.ok, true);
  });

  it('rejects bare Prior art: N/A without a reason', () => {
    assert.equal(hasPriorArtSection('Prior art: N/A'), false);
    assert.equal(hasPriorArtSection('## Prior Art\n\nN/A\n'), false);
    assert.equal(hasPriorArtSection('Prior art: N/A (copy change only)'), true);
  });

  it('allows pure bug, docs, and test-only PRs outside core arch dirs without Prior Art', () => {
    assert.equal(
      evaluatePriorArtCheck({
        title: 'fix(nsh): align button padding',
        body: 'Small spacing fix.',
        changedFiles: ['apps/nsh/src/components/button.tsx'],
      }).ok,
      true,
    );
    assert.equal(
      evaluatePriorArtCheck({
        title: 'docs: clarify installation steps',
        body: 'Copy edit.',
        changedFiles: ['docs/getting-started.md'],
      }).ok,
      true,
    );
    assert.equal(
      evaluatePriorArtCheck({
        title: 'test(server): add regression test',
        body: 'Adds test coverage.',
        changedFiles: ['apps/server/test/example.test.ts'],
      }).ok,
      true,
    );
  });

  it('requires Prior Art for feat/refactor PRs even outside core architecture dirs', () => {
    const missing = evaluatePriorArtCheck({
      title: 'feat(nsh): add saved filters panel',
      body: 'Adds a new panel.',
      changedFiles: ['apps/nsh/src/features/filters.tsx'],
    });
    assert.equal(missing.ok, false);

    const present = evaluatePriorArtCheck({
      title: 'refactor(shared): simplify token parser',
      body: '## Prior Art\n\n- Mirrors existing parser in packages/shared.\n',
      changedFiles: ['packages/shared/src/parser.ts'],
    });
    assert.equal(present.ok, true);
  });

  it('CLI exits 1 on PR #7650 body and 0 once Prior art section is added', () => {
    withTempRepo((dir) => {
      const failBodyPath = join(dir, 'pr-7650-fail.md');
      const passBodyPath = join(dir, 'pr-7650-pass.md');
      writeFileSync(failBodyPath, PR_7650_BODY);
      writeFileSync(
        passBodyPath,
        `${PR_7650_BODY}\nPrior art: N/A (pure bug fix bounding probe concurrency)\n`,
      );

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              GATE_SCRIPT,
              '--root',
              REPO_ROOT,
              '--pr-body-file',
              failBodyPath,
              '--changed-files',
              PR_7650_FILES.join(','),
            ],
            { encoding: 'utf8', stdio: 'pipe' },
          ),
        (err) => err.status === 1 && String(err.stderr).includes('Prior art check failed'),
      );

      const passOut = execFileSync(
        process.execPath,
        [
          GATE_SCRIPT,
          '--root',
          REPO_ROOT,
          '--pr-body-file',
          passBodyPath,
          '--changed-files',
          PR_7650_FILES.join(','),
        ],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      assert.match(passOut, /prior-art PASS/);
    });
  });
});
