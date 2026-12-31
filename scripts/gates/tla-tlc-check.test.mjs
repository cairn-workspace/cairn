import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildReverseDependencyGraph,
  classifyTlcResult,
  discoverTlaChecks,
  parseArgs,
  parseTlaModuleDependencies,
  selectTlaChecks,
  TLA_TOOLS_SHA256,
  TLA_TOOLS_VERSION,
} from './tla-tlc-check.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

function createRuntimeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tla-tlc-select-'));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  return dir;
}

test('classifyTlcResult enforces baseline exit 0 and genuine Mut invariant violations', () => {
  assert.equal(classifyTlcResult({ isMut: false, status: 0, output: 'No error' }).ok, true);
  assert.equal(classifyTlcResult({ isMut: false, status: 12, output: 'is violated.' }).ok, false);

  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 12,
      output: 'Error: Invariant SafetyInv is violated.',
    }).ok,
    true,
  );
  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 13,
      output: 'Error: Temporal properties were violated.',
    }).ok,
    true,
  );
  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 150,
      output: 'Parsing or semantic analysis failed.',
    }).ok,
    false,
  );
  assert.equal(
    classifyTlcResult({
      isMut: true,
      status: 0,
      output: 'Model checking completed. No error has been found.',
    }).ok,
    false,
  );
});

test('discoverTlaChecks finds all runtime baselines and Mut cfgs with valid pin metadata', () => {
  assert.equal(TLA_TOOLS_VERSION, 'v1.7.4');
  assert.match(TLA_TOOLS_SHA256, /^[0-9a-f]{64}$/);
  const checks = discoverTlaChecks(join(ROOT, 'docs/tla/runtime'));
  const baselines = checks.filter((c) => !c.isMut);
  const muts = checks.filter((c) => c.isMut);
  assert.ok(baselines.length >= 22, `expected >= 22 baselines, got ${baselines.length}`);
  assert.ok(muts.length >= 40, `expected >= 40 Mut cfgs, got ${muts.length}`);
});

test('parseTlaModuleDependencies parses EXTENDS and INSTANCE while ignoring stdlib and comments', () => {
  const spec = [
    '---- MODULE Top ----',
    'EXTENDS Naturals, Sequences, Alpha,',
    '  Beta, FiniteSets',
    '\\* EXTENDS CommentedOut',
    '(* INSTANCE Outer (* nested *) StillCommented *)',
    'LOCAL INSTANCE Gamma',
    'Alias == INSTANCE Delta WITH x <- 1',
    '====',
  ].join('\n');
  assert.deepEqual(parseTlaModuleDependencies(spec), ['Alpha', 'Beta', 'Delta', 'Gamma']);
});

test('buildReverseDependencyGraph finds real MergeGate dependents in docs/tla/merge-gate', () => {
  const graph = buildReverseDependencyGraph(join(ROOT, 'docs/tla/merge-gate'));
  const dependents = [...(graph.get('MergeGate') ?? [])].sort();
  assert.deepEqual(dependents, ['RepeatedVerdict', 'ReviewHeadCausality']);
});

test('selectTlaChecks computes transitive closure and preserves Mut negative controls', () => {
  const dir = createRuntimeFixture({
    'Base.tla': '---- MODULE Base ----\nEXTENDS Naturals\n====\n',
    'Base.cfg': 'SPECIFICATION Spec\n',
    'Base.bad.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "bad"\n',
    'Mid.tla': '---- MODULE Mid ----\nEXTENDS Base\n====\n',
    'Mid.cfg': 'SPECIFICATION Spec\n',
    'Top.tla': '---- MODULE Top ----\nAlias == INSTANCE Mid\n====\n',
    'Top.cfg': 'SPECIFICATION Spec\n',
    'Other.tla': '---- MODULE Other ----\nEXTENDS Naturals\n====\n',
    'Other.cfg': 'SPECIFICATION Spec\n',
    'Other.mut.cfg': 'SPECIFICATION Spec\nCONSTANT Mut = "m"\n',
  });
  try {
    const allChecks = discoverTlaChecks(dir);

    const fromBase = selectTlaChecks({
      runtimeDir: dir,
      allChecks,
      changedFiles: ['docs/tla/runtime/Base.tla'],
    });
    assert.equal(fromBase.mode, 'incremental');
    assert.deepEqual(fromBase.closureSpecs, ['Base', 'Mid', 'Top']);
    assert.deepEqual(
      fromBase.checks.map((c) => c.cfg),
      ['Base.bad.cfg', 'Base.cfg', 'Mid.cfg', 'Top.cfg'],
    );

    const fromBaseCfg = selectTlaChecks({
      runtimeDir: dir,
      allChecks,
      changedFiles: ['docs/tla/runtime/Base.bad.cfg'],
    });
    assert.equal(fromBaseCfg.mode, 'incremental');
    assert.deepEqual(fromBaseCfg.closureSpecs, ['Base', 'Mid', 'Top']);

    const fromOther = selectTlaChecks({
      runtimeDir: dir,
      allChecks,
      changedFiles: [
        'docs/tla/runtime/Other.tla',
        'apps/server/src/index.ts',
        'docs/tla/README.md',
      ],
    });
    assert.equal(fromOther.mode, 'incremental');
    assert.deepEqual(fromOther.closureSpecs, ['Other']);
    assert.deepEqual(
      fromOther.checks.map((c) => c.cfg),
      ['Other.cfg', 'Other.mut.cfg'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selectTlaChecks fails closed to full mode on risky, missing, or non-runtime changes', () => {
  const dir = createRuntimeFixture({
    'Alpha.tla': '---- MODULE Alpha ----\nEXTENDS Naturals\n====\n',
    'Alpha.cfg': 'SPECIFICATION Spec\n',
    'Beta.tla': '---- MODULE Beta ----\nEXTENDS Naturals\n====\n',
    'Beta.cfg': 'SPECIFICATION Spec\n',
  });
  try {
    const allChecks = discoverTlaChecks(dir);
    const cases = [
      {
        label: 'explicit full',
        args: { full: true, changedFiles: ['docs/tla/runtime/Alpha.tla'] },
      },
      { label: 'empty changedFiles', args: { changedFiles: [] } },
      {
        label: 'harness script changed',
        args: { changedFiles: ['docs/tla/runtime/Alpha.tla', 'scripts/gates/tla-tlc-check.mjs'] },
      },
      {
        label: 'ci workflow changed',
        args: { changedFiles: ['docs/tla/runtime/Alpha.tla', '.github/workflows/ci.yml'] },
      },
      {
        label: 'deleted spec',
        args: { changedFiles: ['docs/tla/runtime/Gone.tla'] },
      },
      {
        label: 'non-runtime TLA file only',
        args: { changedFiles: ['docs/tla/merge-gate/MergeGate.tla'] },
      },
      {
        label: 'non-spec file under runtime dir',
        args: { changedFiles: ['docs/tla/runtime/helper.sh'] },
      },
    ];
    for (const tc of cases) {
      const result = selectTlaChecks({ runtimeDir: dir, allChecks, ...tc.args });
      assert.equal(result.mode, 'full', tc.label);
      assert.equal(result.checks.length, allChecks.length, tc.label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverTlaChecks throws on orphan cfg and parseArgs supports incremental flags', () => {
  const dir = createRuntimeFixture({
    'Alpha.tla': '---- MODULE Alpha ----\n====\n',
    'Alpha.cfg': 'SPECIFICATION Spec\n',
    'Orphan.cfg': 'SPECIFICATION Spec\n',
  });
  try {
    assert.throws(() => discoverTlaChecks(dir), /Orphan cfg/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const parsed = parseArgs(['--base-sha', 'abc123', '--changed-env', 'FILES', '--full']);
  assert.equal(parsed.baseSha, 'abc123');
  assert.equal(parsed.changedEnv, 'FILES');
  assert.equal(parsed.full, true);
});
