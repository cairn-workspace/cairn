import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_LINES,
  evaluatePrSize,
  hasSplitChecklistNote,
  isExcludedPath,
  parseArgs,
  parseLabels,
  parseNumstat,
  runPrSizeSplitGate,
} from './pr-size-split-gate.mjs';

test('excludes lockfiles and binary/generated assets from size counts', () => {
  assert.equal(isExcludedPath('pnpm-lock.yaml'), true);
  assert.equal(isExcludedPath('apps/nsh/native/Cargo.lock'), true);
  assert.equal(isExcludedPath('apps/nsh/assets/sounds/talk-start.wav'), true);
  assert.equal(isExcludedPath('docs/img/screenshot.png'), true);
  assert.equal(isExcludedPath('packages/shared/src/index.ts'), false);
  assert.equal(isExcludedPath('scripts/gates/pr-size-split-gate.mjs'), false);
});

test('parseNumstat ignores lockfiles, media assets, and binary entries while summing additions and deletions', () => {
  const raw = [
    '120\t30\tsrc/a.ts',
    '40\t10\tsrc/b.ts',
    '5000\t2000\tpnpm-lock.yaml',
    '800\t100\tapps/nsh/native/Cargo.lock',
    '-\t-\tapps/nsh/assets/sounds/talk-start.wav',
    '-\t-\tdocs/pic.png',
  ].join('\n');

  const parsed = parseNumstat(raw);
  assert.equal(parsed.files, 2);
  assert.equal(parsed.lines, 200);
  assert.equal(parsed.excludedFiles, 4);
});

test('passes at exact thresholds and warns or fails above thresholds', () => {
  assert.equal(DEFAULT_MAX_FILES, 20);
  assert.equal(DEFAULT_MAX_LINES, 1000);

  const atLimit = evaluatePrSize({ files: 20, lines: 1000, mode: 'enforce' });
  assert.equal(atLimit.status, 'PASS');
  assert.equal(atLimit.ok, true);

  const overFilesWarn = evaluatePrSize({ files: 21, lines: 100, mode: 'warn' });
  assert.equal(overFilesWarn.status, 'WARN');
  assert.equal(overFilesWarn.ok, false);
  assert.match(overFilesWarn.reason, /docs\/ops\/landing\.md/);

  const overLinesEnforce = evaluatePrSize({ files: 3, lines: 1001, mode: 'enforce' });
  assert.equal(overLinesEnforce.status, 'FAIL');
  assert.equal(overLinesEnforce.ok, false);
  assert.match(overLinesEnforce.reason, /docs\/ops\/landing\.md/);
});

test('honors large-pr-approved label and split-checklist notes in PR body', () => {
  assert.deepEqual(parseLabels('["agent:gemini-web","large-pr-approved"]'), [
    'agent:gemini-web',
    'large-pr-approved',
  ]);
  assert.deepEqual(parseLabels('p1, large-pr-approved'), ['p1', 'large-pr-approved']);

  const labeled = evaluatePrSize({
    files: 30,
    lines: 1500,
    labels: ['agent:gemini-web', 'large-pr-approved'],
    mode: 'enforce',
  });
  assert.equal(labeled.status, 'PASS');
  assert.equal(labeled.ok, true);

  assert.equal(hasSplitChecklistNote('## Pull requests, in order\n- [x] PR 1\n- [ ] PR 2'), true);
  assert.equal(hasSplitChecklistNote('Split plan: Refs #7329 (PR 2 of 3)'), true);
  assert.equal(hasSplitChecklistNote('Just a plain PR body without split notes'), false);

  const withChecklist = evaluatePrSize({
    files: 25,
    lines: 1200,
    body: 'Split checklist:\n- [x] PR 1: core\n- [ ] PR 2: ui',
    mode: 'enforce',
  });
  assert.equal(withChecklist.status, 'PASS');
  assert.equal(withChecklist.ok, true);
});

test('parseArgs validates mode and reads env defaults', () => {
  const parsed = parseArgs(['--mode', 'enforce'], {
    PREPUSH_BASE_SHA: 'abc1234',
    PR_BODY: 'body text',
    PR_LABELS: '["large-pr-approved"]',
  });
  assert.equal(parsed.mode, 'enforce');
  assert.equal(parsed.baseRef, 'abc1234');
  assert.equal(parsed.body, 'body text');
  assert.deepEqual(parsed.labels, ['large-pr-approved']);

  assert.throws(() => parseArgs(['--mode', 'invalid'], {}), /Invalid --mode/);
});

test('runPrSizeSplitGate evaluates a real git diff in warn and enforce modes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-pr-size-gate-'));
  try {
    const git = (args) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(dir, 'base.txt'), 'init\n');
    git(['add', 'base.txt']);
    git(['commit', '-m', 'init']);
    const baseSha = git(['rev-parse', 'HEAD']).trim();

    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock\n'.repeat(2000));
    writeFileSync(join(dir, 'image.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    writeFileSync(join(dir, 'feature.ts'), 'export const x = 1;\n'.repeat(1005));
    git(['add', '.']);
    git(['commit', '-m', 'oversized feature']);

    const warnLogs = [];
    const warnOut = [];
    const warnRes = runPrSizeSplitGate({
      rootDir: dir,
      baseRef: baseSha,
      mode: 'warn',
      log: (m) => warnLogs.push(m),
      warn: (m) => warnOut.push(m),
      error: () => {},
    });
    assert.equal(warnRes.code, 0);
    assert.equal(warnRes.files, 1);
    assert.equal(warnRes.lines, 1005);
    assert.ok(warnLogs.includes('[pr-size-split-gate] files=1 lines=1005 status=WARN'));
    assert.ok(warnOut.some((m) => m.includes('::warning') && m.includes('docs/ops/landing.md')));

    const errOut = [];
    const enforceLogs = [];
    const enforceRes = runPrSizeSplitGate({
      rootDir: dir,
      baseRef: baseSha,
      mode: 'enforce',
      log: (m) => enforceLogs.push(m),
      warn: () => {},
      error: (m) => errOut.push(m),
    });
    assert.equal(enforceRes.code, 1);
    assert.ok(enforceLogs.includes('[pr-size-split-gate] files=1 lines=1005 status=FAIL'));
    assert.ok(errOut.some((m) => m.includes('docs/ops/landing.md')));

    const approvedLogs = [];
    const approvedRes = runPrSizeSplitGate({
      rootDir: dir,
      baseRef: baseSha,
      mode: 'enforce',
      labels: ['large-pr-approved'],
      log: (m) => approvedLogs.push(m),
      warn: () => {},
      error: () => {},
    });
    assert.equal(approvedRes.code, 0);
    assert.ok(approvedLogs.includes('[pr-size-split-gate] files=1 lines=1005 status=PASS'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
