import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaneTask } from './harness/types.js';
import type { ScanCandidate, VerifyResult } from './harvest-git.js';
import type { CodeCase } from './self-use/code-task.js';
import {
  assignSplit,
  buildUserStyleRequest,
  candidateSlug,
  enforceRollingCap,
  isProductionRegressionCommit,
  parseHarvestArgs,
  pruneObsoleteCases,
  readHarvestHistory,
  runWeeklyHarvest,
  TARGET_MAX_CASES,
  TARGET_MIN_CASES,
  testCommandForFiles,
} from './weekly-code-exam-harvest.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function makeHex(seed: number): string {
  return seed.toString(16).padStart(40, '0');
}

function makeCase(overrides: Partial<CodeCase> & { id: string }): CodeCase {
  const idx = overrides.id.length + 1;
  return {
    id: overrides.id,
    split: overrides.split ?? 'dev',
    request: overrides.request ?? `Fix issue for ${overrides.id}`,
    parentCommit: overrides.parentCommit ?? makeHex(idx * 2),
    fixCommit: overrides.fixCommit ?? makeHex(idx * 2 + 1),
    hiddenTests: overrides.hiddenTests ?? [`apps/server/src/${overrides.id}.test.ts`],
    command:
      overrides.command ??
      `pnpm exec vitest run --maxWorkers=1 "apps/server/src/${overrides.id}.test.ts"`,
    productionLines: overrides.productionLines ?? 24,
    admission:
      overrides.admission === undefined
        ? {
            admittedAt: '2026-12-10T00:00:00Z',
            parentFails: true,
            fixPasses: true,
          }
        : overrides.admission,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('weekly-code-exam-harvest', () => {
  it('parses CLI defaults within the 80-100 rolling band and honors overrides', () => {
    const defaults = parseHarvestArgs([]);
    expect(defaults.minCases).toBe(TARGET_MIN_CASES);
    expect(defaults.maxCases).toBe(TARGET_MAX_CASES);
    expect(defaults.targetCases).toBeGreaterThanOrEqual(80);
    expect(defaults.targetCases).toBeLessThanOrEqual(100);
    expect(defaults.dryRun).toBe(false);

    const custom = parseHarvestArgs([
      '--ref',
      'origin/main',
      '--min',
      '82',
      '--max',
      '98',
      '--target',
      '92',
      '--max-add',
      '12',
      '--dry-run',
      '--json',
    ]);
    expect(custom.ref).toBe('origin/main');
    expect(custom.minCases).toBe(82);
    expect(custom.maxCases).toBe(98);
    expect(custom.targetCases).toBe(92);
    expect(custom.maxAdd).toBe(12);
    expect(custom.dryRun).toBe(true);
    expect(custom.json).toBe(true);
  });

  it('names no file or path in a request, so the symptom is all the worker is told', () => {
    const req = buildUserStyleRequest(
      'Poll runner-latest.json in release watcher; fix apps/server/src/foo.ts',
      [],
    );
    expect(req).not.toMatch(/\.(ts|tsx|mjs|json)\b|apps\/|packages\/|scripts\//);
    expect(req).toMatch(/Poll runner-latest in release watcher/);
  });

  it('builds a clean user-style request and test command without leaking internal metadata', () => {
    const req = buildUserStyleRequest(
      'fix(coordinator): close stopTurn follow-up race in coordinator.test.ts (s278)',
      ['apps/server/src/services/coordinator/index.ts'],
    );
    expect(req).not.toContain('fix(');
    expect(req).not.toContain('s278');
    expect(req).not.toContain('.test.ts');
    expect(req).toMatch(/close stopTurn follow-up race/i);

    expect(testCommandForFiles(['scripts/ops/foo.test.mjs'])).toBe(
      'node --test "scripts/ops/foo.test.mjs"',
    );
    expect(testCommandForFiles(['apps/server/src/foo.test.ts'])).toBe(
      'pnpm exec vitest run --maxWorkers=1 "apps/server/src/foo.test.ts"',
    );
  });

  it('detects production failure and regression fix commits for priority harvesting', () => {
    expect(
      isProductionRegressionCommit('fix(scorecard): handle auto:failure dedup regression'),
    ).toBe(true);
    expect(isProductionRegressionCommit('fix(server): resolve prod crash on #412')).toBe(true);
    expect(isProductionRegressionCommit('fix(web): align button padding')).toBe(false);
  });

  it('prunes missing commits, deleted hidden tests, and superseded dev cases while locking holdout', () => {
    const aliveA = makeCase({
      id: 'alive-a',
      split: 'dev',
      parentCommit: makeHex(10),
      fixCommit: makeHex(11),
      hiddenTests: ['apps/server/src/a.test.ts'],
      admission: { admittedAt: '2026-12-01T00:00:00Z', parentFails: true, fixPasses: true },
    });
    const supersededA = makeCase({
      id: 'newer-a',
      split: 'dev',
      parentCommit: makeHex(12),
      fixCommit: makeHex(13),
      hiddenTests: ['apps/server/src/a.test.ts'],
      admission: { admittedAt: '2026-12-12T00:00:00Z', parentFails: true, fixPasses: true },
    });
    const missingCommitCase = makeCase({
      id: 'missing-commit',
      split: 'dev',
      parentCommit: makeHex(900),
      fixCommit: makeHex(901),
      hiddenTests: ['apps/server/src/b.test.ts'],
    });
    const deletedTestCase = makeCase({
      id: 'deleted-test',
      split: 'holdout',
      parentCommit: makeHex(20),
      fixCommit: makeHex(21),
      hiddenTests: ['apps/server/src/deleted.test.ts'],
    });
    const lockedHoldout = makeCase({
      id: 'locked-holdout',
      split: 'holdout',
      parentCommit: makeHex(30),
      fixCommit: makeHex(31),
      hiddenTests: ['apps/server/src/h.test.ts'],
    });

    const result = pruneObsoleteCases(
      [aliveA, supersededA, missingCommitCase, deletedTestCase, lockedHoldout],
      {
        commitExists: (sha) => sha !== makeHex(900) && sha !== makeHex(901),
        pathExistsAtRef: (path) => path !== 'apps/server/src/deleted.test.ts',
      },
    );

    expect(result.kept.map((c) => c.id)).toEqual(['newer-a', 'locked-holdout']);
    expect(result.pruned).toEqual([
      { id: 'missing-commit', reason: 'missing-commit' },
      { id: 'deleted-test', reason: 'deleted-hidden-test' },
      { id: 'alive-a', reason: 'superseded-by:newer-a' },
    ]);
  });

  it('keeps locked holdout split fresh around 30% and enforces rolling max cap by pruning oldest dev first', () => {
    expect(assignSplit(7, 2, 0.3)).toBe('holdout');
    expect(assignSplit(6, 4, 0.3)).toBe('dev');

    const devCases = Array.from({ length: 80 }, (_, i) =>
      makeCase({
        id: `dev-${String(i).padStart(3, '0')}`,
        split: 'dev',
        parentCommit: makeHex(100 + i * 2),
        fixCommit: makeHex(101 + i * 2),
        hiddenTests: [`apps/server/src/dev-${i}.test.ts`],
        admission: {
          admittedAt: new Date(Date.UTC(2026, 10, 1) + i * 3600_000).toISOString(),
          parentFails: true,
          fixPasses: true,
        },
      }),
    );
    const holdoutCases = Array.from({ length: 28 }, (_, i) =>
      makeCase({
        id: `holdout-${String(i).padStart(3, '0')}`,
        split: 'holdout',
        parentCommit: makeHex(500 + i * 2),
        fixCommit: makeHex(501 + i * 2),
        hiddenTests: [`apps/server/src/holdout-${i}.test.ts`],
        admission: {
          admittedAt: new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString(),
          parentFails: true,
          fixPasses: true,
        },
      }),
    );

    const capped = enforceRollingCap([...devCases, ...holdoutCases], 100, 0.3);
    expect(capped.kept.length).toBe(100);
    expect(capped.kept.filter((c) => c.split === 'holdout').length).toBe(28);
    expect(capped.pruned.length).toBe(8);
    expect(capped.pruned.every((p) => p.id.startsWith('dev-') && p.reason === 'rolling-cap')).toBe(
      true,
    );
  });

  it('harvests verified candidates via harvest-git hooks, updates cases.json, and records rolling history', () => {
    const dir = makeTempDir('weekly-harvest-');
    const seedPath = join(dir, 'seed-cases.json');
    const casesPath = join(dir, 'state-cases.json');
    const historyPath = join(dir, 'code-exam-history.json');

    const initialCases = [
      makeCase({
        id: 'existing-dev',
        split: 'dev',
        parentCommit: makeHex(10),
        fixCommit: makeHex(11),
        hiddenTests: ['apps/server/src/existing.test.ts'],
      }),
      makeCase({
        id: 'existing-holdout',
        split: 'holdout',
        parentCommit: makeHex(12),
        fixCommit: makeHex(13),
        hiddenTests: ['apps/server/src/holdout.test.ts'],
      }),
    ];
    writeFileSync(
      seedPath,
      JSON.stringify({ schema: 'self-use-code-cases/1', cases: initialCases }, null, 2),
    );

    const flakyCand: ScanCandidate = {
      fixCommit: makeHex(41),
      parentCommit: makeHex(40),
      date: '2026-12-14',
      subject: 'fix(daemon): flaky candidate',
      testFiles: ['apps/daemon/src/flaky.test.ts'],
      srcFiles: ['apps/daemon/src/flaky.ts'],
    };
    const regularCand: ScanCandidate = {
      fixCommit: makeHex(21),
      parentCommit: makeHex(20),
      date: '2026-12-14',
      subject: 'fix(web): tweak label spacing',
      testFiles: ['apps/web/src/label.test.tsx'],
      srcFiles: ['apps/web/src/label.tsx'],
    };
    const prodCand: ScanCandidate = {
      fixCommit: makeHex(31),
      parentCommit: makeHex(30),
      date: '2026-12-15',
      subject: 'fix(server): resolve prod auto:failure crash in worker dispatch (s280)',
      testFiles: ['apps/server/src/dispatch.test.ts'],
      srcFiles: ['apps/server/src/dispatch.ts'],
    };

    const verifiedOrder: string[] = [];
    const scanFn = vi.fn(() => [flakyCand, regularCand, prodCand]);
    const verifyFn = vi.fn((task: LaneTask): VerifyResult => {
      verifiedOrder.push(task.id);
      if (task.source.fixCommit === flakyCand.fixCommit) {
        return {
          id: task.id,
          ok: false,
          baselineMs: 100,
          nopMs: 100,
          oracleMs: 0,
          reason: 'nop-passed-unexpectedly',
        };
      }
      return {
        id: task.id,
        ok: true,
        baselineMs: 100,
        nopMs: 120,
        oracleMs: 130,
      };
    });

    const summary = runWeeklyHarvest(
      {
        repoRoot: dir,
        ref: 'HEAD',
        casesPath,
        seedCasesPath: seedPath,
        historyPath,
        limit: 50,
        minCases: 3,
        maxCases: 4,
        targetCases: 4,
        maxAdd: 10,
        maxCandidates: 20,
        holdoutRatio: 0.3,
        commandTimeoutMs: 5000,
        dryRun: false,
        json: true,
        progress: false,
      },
      {
        scanFixCandidates: scanFn,
        verifyLaneTask: verifyFn,
        commitExists: () => true,
        pathExistsAtRef: () => true,
        countProductionLines: () => 19,
        resolveHeadCommit: () => makeHex(999),
        now: () => '2026-12-15T13:00:00Z',
      },
    );

    const expectedProdId = candidateSlug(prodCand);
    const expectedRegularId = candidateSlug(regularCand);
    expect(scanFn).toHaveBeenCalledTimes(1);
    expect(verifyFn).toHaveBeenCalledTimes(3);
    expect(verifiedOrder[0]).toBe(expectedProdId);
    expect(summary.activeCases).toBe(4);
    expect(summary.addedIds).toEqual([expectedProdId, expectedRegularId]);
    expect(summary.candidatesRejected).toBe(1);
    expect(existsSync(casesPath)).toBe(true);

    const persistedCases = JSON.parse(readFileSync(casesPath, 'utf8'));
    expect(persistedCases.cases).toHaveLength(4);
    expect(persistedCases.cases.find((c: CodeCase) => c.id === 'existing-holdout')?.split).toBe(
      'holdout',
    );

    const history = readHarvestHistory(historyPath);
    expect(history).toHaveLength(1);
    expect(history[0]?.activeCases).toBe(4);
    expect(history[0]?.addedIds).toEqual([expectedProdId, expectedRegularId]);
  });

  it('never lets an older candidate supersede a newer commit admitted in the same harvest run', () => {
    const dir = makeTempDir('weekly-harvest-order-');
    const seedPath = join(dir, 'seed-cases.json');
    const casesPath = join(dir, 'state-cases.json');
    const historyPath = join(dir, 'code-exam-history.json');

    writeFileSync(
      seedPath,
      JSON.stringify({ schema: 'self-use-code-cases/1', cases: [] }, null, 2),
    );

    const newerCand: ScanCandidate = {
      fixCommit: makeHex(201),
      parentCommit: makeHex(200),
      date: '2026-12-15',
      subject: 'fix(ops): newer fix touching same test (s225)',
      testFiles: ['scripts/ops/shared.test.mjs'],
      srcFiles: ['scripts/ops/shared.mjs'],
    };
    const olderCand: ScanCandidate = {
      fixCommit: makeHex(101),
      parentCommit: makeHex(100),
      date: '2026-12-14',
      subject: 'fix(ops): older fix touching same test (s224)',
      testFiles: ['scripts/ops/shared.test.mjs'],
      srcFiles: ['scripts/ops/shared.mjs'],
    };

    const verifyFn = vi.fn(
      (task: LaneTask): VerifyResult => ({
        id: task.id,
        ok: true,
        baselineMs: 10,
        nopMs: 10,
        oracleMs: 10,
      }),
    );

    const summary = runWeeklyHarvest(
      {
        repoRoot: dir,
        ref: 'HEAD',
        casesPath,
        seedCasesPath: seedPath,
        historyPath,
        limit: 50,
        minCases: 1,
        maxCases: 10,
        targetCases: 5,
        maxAdd: 10,
        maxCandidates: 10,
        holdoutRatio: 0.3,
        commandTimeoutMs: 5000,
        dryRun: false,
        json: true,
        progress: false,
      },
      {
        scanFixCandidates: () => [newerCand, olderCand],
        verifyLaneTask: verifyFn,
        commitExists: () => true,
        isAncestor: () => false,
        pathExistsAtRef: () => true,
        countProductionLines: () => 12,
        resolveHeadCommit: () => makeHex(999),
        now: () => '2026-12-15T13:00:00Z',
      },
    );

    expect(verifyFn).toHaveBeenCalledTimes(1);
    expect(summary.addedIds).toEqual([candidateSlug(newerCand)]);
    expect(summary.prunedIds).toEqual([]);
  });

  it('auto-expands scan window and backfill caps when active cases are below minCases', () => {
    const dir = makeTempDir('weekly-harvest-expand-');
    const seedPath = join(dir, 'seed-cases.json');
    const casesPath = join(dir, 'state-cases.json');
    const historyPath = join(dir, 'code-exam-history.json');

    const seedCases = Array.from({ length: 25 }, (_, i) =>
      makeCase({
        id: `seed-${String(i).padStart(3, '0')}`,
        split: i % 3 === 0 ? 'holdout' : 'dev',
        parentCommit: makeHex(10 + i * 2),
        fixCommit: makeHex(11 + i * 2),
        hiddenTests: [`apps/server/src/seed-${i}.test.ts`],
      }),
    );
    writeFileSync(
      seedPath,
      JSON.stringify({ schema: 'self-use-code-cases/1', cases: seedCases }, null, 2),
    );

    const pool: ScanCandidate[] = Array.from({ length: 180 }, (_, i) => ({
      fixCommit: makeHex(1001 + i * 2),
      parentCommit: makeHex(1000 + i * 2),
      date: '2026-12-15',
      subject: `fix(server): resolve regression case ${i}`,
      testFiles: [`apps/server/src/cand-${i}.test.ts`],
      srcFiles: [`apps/server/src/cand-${i}.ts`],
    }));

    const seenLimits: number[] = [];
    const scanFn = vi.fn((_repo: string, opts?: { ref?: string; limit?: number }) => {
      const lim = opts?.limit ?? 40;
      seenLimits.push(lim);
      return pool.slice(0, lim);
    });
    const verifyFn = vi.fn((task: LaneTask): VerifyResult => {
      const idx = pool.findIndex((c) => c.fixCommit === task.source.fixCommit);
      const ok = idx % 2 === 0;
      return {
        id: task.id,
        ok,
        baselineMs: 10,
        nopMs: 10,
        oracleMs: 10,
        ...(ok ? {} : { reason: 'nop-passed-unexpectedly' }),
      };
    });

    const summary = runWeeklyHarvest(
      {
        repoRoot: dir,
        ref: 'HEAD',
        casesPath,
        seedCasesPath: seedPath,
        historyPath,
        limit: 40,
        minCases: 80,
        maxCases: 100,
        targetCases: 90,
        maxAdd: 50,
        maxCandidates: 120,
        holdoutRatio: 0.3,
        commandTimeoutMs: 5000,
        dryRun: false,
        json: true,
        progress: false,
      },
      {
        scanFixCandidates: scanFn,
        verifyLaneTask: verifyFn,
        commitExists: () => true,
        isAncestor: () => false,
        pathExistsAtRef: () => true,
        countProductionLines: () => 15,
        resolveHeadCommit: () => makeHex(9999),
        now: () => '2026-12-15T18:00:00Z',
      },
    );

    expect(seenLimits.length).toBeGreaterThan(1);
    expect(seenLimits[seenLimits.length - 1]).toBeGreaterThan(40);
    expect(summary.activeCases).toBeGreaterThanOrEqual(80);
    expect(summary.activeCases).toBeLessThanOrEqual(100);
    expect(summary.addedIds.length).toBeGreaterThan(50);
  });

  it('respects explicit CLI caps even when active cases remain below minCases', () => {
    const dir = makeTempDir('weekly-harvest-explicit-caps-');
    const seedPath = join(dir, 'seed-cases.json');
    const casesPath = join(dir, 'state-cases.json');
    const historyPath = join(dir, 'code-exam-history.json');
    writeFileSync(
      seedPath,
      JSON.stringify({ schema: 'self-use-code-cases/1', cases: [] }, null, 2),
    );

    const pool: ScanCandidate[] = Array.from({ length: 20 }, (_, i) => ({
      fixCommit: makeHex(2001 + i * 2),
      parentCommit: makeHex(2000 + i * 2),
      date: '2026-12-15',
      subject: `fix(server): capped case ${i}`,
      testFiles: [`apps/server/src/cap-${i}.test.ts`],
      srcFiles: [`apps/server/src/cap-${i}.ts`],
    }));

    const parsed = parseHarvestArgs([
      '--repo',
      dir,
      '--seed-cases',
      seedPath,
      '--cases',
      casesPath,
      '--history',
      historyPath,
      '--limit',
      '10',
      '--max-add',
      '3',
      '--max-candidates',
      '4',
    ]);
    const scanFn = vi.fn((_repo: string, opts?: { limit?: number }) =>
      pool.slice(0, opts?.limit ?? 10),
    );
    const verifyFn = vi.fn(
      (task: LaneTask): VerifyResult => ({
        id: task.id,
        ok: true,
        baselineMs: 5,
        nopMs: 5,
        oracleMs: 5,
      }),
    );

    const summary = runWeeklyHarvest(parsed, {
      scanFixCandidates: scanFn,
      verifyLaneTask: verifyFn,
      commitExists: () => true,
      isAncestor: () => false,
      pathExistsAtRef: () => true,
      countProductionLines: () => 10,
      resolveHeadCommit: () => makeHex(8888),
      now: () => '2026-12-15T18:01:00Z',
    });

    expect(scanFn).toHaveBeenCalledTimes(1);
    expect(verifyFn).toHaveBeenCalledTimes(3);
    expect(summary.activeCases).toBe(3);
  });
});
