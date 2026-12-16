import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { splitProductAndTestFiles, summarizeBugCatchResults } from './bug-catch-rate.mjs';
import { deriveCodeInventory, evaluateFeatureInventory } from './feature-inventory-gate.mjs';
import {
  buildStrykerArgs,
  evaluateMutationReport,
  generateMutantsForRanges,
  parseChangedLineRanges,
  runMutationGateCli,
} from './mutation-gate.mjs';
import { runSimGate, shouldRunSimGate } from './sim-gate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('s175-tests-that-find-real-bugs gates', () => {
  it('sim-gate triggers on stream/task/ship/runner changes and skips docs', () => {
    const hit = shouldRunSimGate(['apps/server/src/services/task-ship.ts', 'docs/readme.md']);
    assert.equal(hit.shouldRun, true);
    assert.deepEqual(hit.matchedFiles, ['apps/server/src/services/task-ship.ts']);

    const skip = shouldRunSimGate(['docs/notes.md', 'README.md']);
    assert.equal(skip.shouldRun, false);
    assert.deepEqual(skip.matchedFiles, []);
  });

  it('sim-gate prints exact failing seed and reproduction command on seeded failure', () => {
    const errors = [];
    const result = runSimGate({
      seeds: [17500, 17501, 17502],
      simulateFn: ({ seed }) => ({
        ok: seed !== 17501,
        seed,
        findings: seed === 17501 ? ['seeded invariant breach: duplicate active worker'] : [],
      }),
      logger: {
        log() {},
        error(msg) {
          errors.push(msg);
        },
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].seed, 17501);
    assert.equal(result.reproCommands[0], 'node scripts/ops/sim-gate.mjs --seed 17501');
    assert.ok(errors.some((line) => line.includes('seed=17501')));
    assert.ok(errors.some((line) => line.includes('--seed 17501')));
  });

  it('sim-gate passes 100 real seeds on coverage-fuzz-sim in under 1 minute', () => {
    const result = runSimGate({ seedCount: 100, baseSeed: 17500, silent: true });
    assert.equal(result.ok, true);
    assert.equal(result.seedsRun, 100);
    assert.ok(result.durationMs < 60_000);
  });

  it('feature-inventory-gate fails on seeded unmapped route, orphan row, and uncovered touched feature', () => {
    const baseMap = {
      features: [
        {
          id: 'threads',
          name: 'Threads',
          webRoutes: ['/app'],
          checks: { e2e: ['e2e/threads.spec.ts'], eval: [], journeys: [], vp: [], unit: [] },
        },
        {
          id: 'ghost-removed-feature',
          name: 'Removed Feature',
          webRoutes: ['/app/ghost'],
          checks: { e2e: ['e2e/ghost.spec.ts'], eval: [], journeys: [], vp: [], unit: [] },
        },
        {
          id: 'uncovered-feature',
          name: 'Uncovered Feature',
          webRoutes: ['/app/uncovered'],
          checks: { e2e: [], eval: [], journeys: [], vp: [], unit: [] },
        },
      ],
    };
    const inventory = {
      webRoutes: ['/app', '/app/uncovered', '/app/brand-new-unmapped'],
      settingsSections: [],
      coordinatorTools: [],
      desktopItems: [],
      runtimes: [],
      connectors: [],
      sources: {
        webRoutes: {
          '/app': ['apps/web/src/router.tsx'],
          '/app/uncovered': ['apps/web/src/uncovered.tsx'],
          '/app/brand-new-unmapped': ['apps/web/src/new-page.tsx'],
        },
      },
    };

    const res = evaluateFeatureInventory({
      featureMap: baseMap,
      inventory,
      changedFiles: ['apps/web/src/uncovered.tsx'],
    });
    assert.equal(res.ok, false);
    assert.ok(res.unmappedItems.some((i) => i.value === '/app/brand-new-unmapped'));
    assert.ok(res.orphanRows.some((r) => r.id === 'ghost-removed-feature'));
    assert.ok(res.uncoveredTouchedFeatures.some((r) => r.id === 'uncovered-feature'));
  });

  it('checked-in feature-map.json covers 47/47 features with zero uncovered rows', () => {
    const mapPath = path.join(REPO_ROOT, '.agents/skills/verify-cairn/feature-map.json');
    const featureMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    assert.ok(featureMap.features.length >= 47);
    assert.deepEqual(featureMap.uncovered, []);
    assert.equal(featureMap.stats.uncovered, 0);
    assert.equal(featureMap.stats.covered, featureMap.stats.features);
  });

  it('mutation-gate parses changed TS diff lines and evaluates surviving mutants', () => {
    const diff = [
      '+++ b/apps/server/src/services/task-ship.ts',
      '@@ -10,0 +11,4 @@',
      '+++ b/apps/web/src/pages/home.tsx',
      '@@ -1,1 +1,2 @@',
    ].join('\n');
    const ranges = parseChangedLineRanges(diff);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].spec, 'apps/server/src/services/task-ship.ts:11-14');
    assert.deepEqual(buildStrykerArgs(ranges), [
      'stryker',
      'run',
      '--mutate',
      'apps/server/src/services/task-ship.ts:11-14',
      '--incremental',
    ]);

    const evalRes = evaluateMutationReport(
      {
        files: {
          'apps/server/src/services/task-ship.ts': {
            mutants: [
              { status: 'Killed', mutatorName: 'ConditionalExpression' },
              { status: 'Killed', mutatorName: 'BooleanLiteral' },
              {
                status: 'Survived',
                mutatorName: 'EqualityOperator',
                location: { start: { line: 12 } },
                replacement: '!==',
              },
            ],
          },
        },
      },
      { minScore: 60 },
    );
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.score, 66.7);
    assert.equal(evalRes.survivingMutants.length, 1);
    assert.equal(evalRes.survivingMutants[0].line, 12);
  });

  it('bug-catch-rate splits product vs test files and summarizes catch rate', () => {
    const split = splitProductAndTestFiles([
      'apps/server/src/services/task-ship.ts',
      'apps/server/test/s176-auto-merge.test.ts',
      'docs/README.md',
    ]);
    assert.deepEqual(split.productFiles, ['apps/server/src/services/task-ship.ts']);
    assert.deepEqual(split.testFiles, [
      'apps/server/test/s176-auto-merge.test.ts',
      'docs/README.md',
    ]);

    const summary = summarizeBugCatchResults([
      { sha: 'a', caught: true },
      { sha: 'b', caught: false, escapedKind: 'web-ui' },
    ]);
    assert.equal(summary.total, 2);
    assert.equal(summary.caught, 1);
    assert.equal(summary.catchRatePct, 50);
    assert.deepEqual(summary.escapedByKind, { 'web-ui': 1 });
  });

  it('feature-inventory-gate passes on live repo (47/47 features, 0 unmapped, 0 orphan, no fixture path false positives)', () => {
    const mapPath = path.join(REPO_ROOT, '.agents/skills/verify-cairn/feature-map.json');
    const featureMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const inventory = deriveCodeInventory(REPO_ROOT);
    const res = evaluateFeatureInventory({
      repoRoot: REPO_ROOT,
      featureMap,
      inventory,
      changedFiles: [],
    });
    assert.equal(res.ok, true);
    assert.equal(res.unmappedItems.length, 0);
    assert.equal(res.orphanRows.length, 0);
    assert.equal(
      inventory.webRoutes.some((r) => r.includes('/Users/')),
      false,
    );
  });

  it('mutation-gate handles >1 MiB non-mutatable diffs without git ENOBUFS', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-mutation-enobufs-'));
    try {
      const git = (args) => execFileSync('git', args, { cwd: tmpDir, stdio: 'pipe' });
      git(['init', '-q']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      fs.mkdirSync(path.join(tmpDir, 'apps/server/src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'apps/server/src/sample.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), 'base\n');
      git(['add', '.']);
      git(['commit', '-q', '-m', 'base']);

      fs.writeFileSync(
        path.join(tmpDir, 'apps/server/src/sample.ts'),
        'export const a = 1;\nexport const ok = (x: number) => x === 1;\n',
      );
      fs.writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), `${'x'.repeat(120)}\n`.repeat(12000));
      git(['add', '.']);
      git(['commit', '-q', '-m', 'large-lockfile-change']);

      const logs = [];
      const code = runMutationGateCli(['--base', 'HEAD~1', '--dry-run', '--json'], {
        cwd: tmpDir,
        logger: {
          log: (line) => logs.push(String(line)),
          error: (line) => logs.push(String(line)),
        },
      });
      assert.equal(code, 0);
      const payload = JSON.parse(logs.join('\n'));
      assert.equal(payload.ok, true);
      assert.equal(payload.ranges.length, 1);
      assert.equal(payload.ranges[0].file, 'apps/server/src/sample.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('mutation-gate skips multi-line TypeScript type alias and interface blocks while mutating runtime code', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-mutation-types-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'apps/server/src'), { recursive: true });
      const rel = 'apps/server/src/type-block.ts';
      fs.writeFileSync(
        path.join(tmpDir, rel),
        [
          'type SwitchEligibilityResult =',
          '  | { readonly ok: true }',
          "  | { readonly ok: false; readonly reason: 'non-subscription' };",
          '',
          'export interface ToggleConfig {',
          '  readonly enabled: true;',
          '  readonly fallback: false;',
          '}',
          '',
          'export function check(x: boolean): SwitchEligibilityResult {',
          "  if (x === true) return { ok: false, reason: 'non-subscription' };",
          '  return { ok: true };',
          '}',
          '',
        ].join('\n'),
      );

      const mutants = generateMutantsForRanges(tmpDir, [{ file: rel, start: 1, end: 13 }], {
        maxMutants: 20,
      });
      const lines = mutants.map((m) => m.line);
      assert.deepEqual(
        lines.filter((line) => line <= 8),
        [],
        `expected zero mutants in type/interface declarations, got lines ${JSON.stringify(lines)}`,
      );
      assert.deepEqual(lines, [11, 12]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
