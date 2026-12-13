import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectLiveOwnedPaths,
  parseActiveBoardIds,
  scanOrphanDirectories,
} from './orphan-dir-inventory.mjs';

const testDir = dirname(fileURLToPath(import.meta.url));
const cliScriptPath = resolve(testDir, 'orphan-dir-inventory.mjs');

describe('parseActiveBoardIds', () => {
  it('extracts active/kept slice IDs while skipping headers, separators, and completed rows', () => {
    const markdown = [
      '# Backend Lead Board',
      '',
      '| ID | 状态 | 说明 |',
      '| --- | --- | --- |',
      '| `s178-real-use-metric-and-disk` | 进行中 12-13 15:12Z | orphan dir inventory |',
      '| s179-code-task-exam-size | 卡住 | blocked |',
      '| `g0-disk` | 他人负责 | other owner |',
      '| s177-main-path-probe-daily | 等待连续 7 天每日探测通过 | waiting window |',
      '| s175-merged | 已完成 | previously 卡住, now done |',
      '| s173-next | 未开始 | not started |',
    ].join('\n');

    const ids = parseActiveBoardIds(markdown);
    assert.deepEqual([...ids].sort(), [
      'g0-disk',
      's177-main-path-probe-daily',
      's178-real-use-metric-and-disk',
      's179-code-task-exam-size',
    ]);
  });
});

describe('collectLiveOwnedPaths', () => {
  it('reads numeric PID cwd and fd symlinks while ignoring pseudo-fds and deleted targets', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'orphan-proc-test-'));
    try {
      const fakeProc = join(sandbox, 'proc');
      const ownedWorktree = join(sandbox, 'worktree-a');
      const ownedFile = join(ownedWorktree, 'open.log');
      mkdirSync(ownedWorktree, { recursive: true });
      writeFileSync(ownedFile, 'hello');

      mkdirSync(join(fakeProc, '4242', 'fd'), { recursive: true });
      symlinkSync(ownedWorktree, join(fakeProc, '4242', 'cwd'));
      symlinkSync(ownedFile, join(fakeProc, '4242', 'fd', '3'));
      symlinkSync('socket:[99123]', join(fakeProc, '4242', 'fd', '5'));
      symlinkSync('/tmp/gone-dir (deleted)', join(fakeProc, '4242', 'fd', '6'));

      const live = collectLiveOwnedPaths(fakeProc);
      assert.deepEqual(live, [
        { pid: 4242, path: ownedWorktree },
        { pid: 4242, path: ownedFile },
      ]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe('scanOrphanDirectories & CLI', () => {
  it('keeps active board worktrees, allowlisted dirs, and live-PID dirs while flagging orphans', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'orphan-scan-test-'));
    try {
      const homeDir = join(sandbox, 'home');
      const repoRoot = join(sandbox, 'repo');
      const boardDir = join(homeDir, 'cairn-board');
      const boardPath = join(boardDir, 'BACKEND-LEAD.md');
      const cacheCtlDir = join(homeDir, '.cache', 'ctl');
      const worktreesDir = join(repoRoot, '.claude', 'worktrees');

      mkdirSync(boardDir, { recursive: true });
      mkdirSync(cacheCtlDir, { recursive: true });
      mkdirSync(worktreesDir, { recursive: true });

      writeFileSync(
        boardPath,
        [
          '| ID | Status | Notes |',
          '| --- | --- | --- |',
          '| s178-active-board | 进行中 | active |',
        ].join('\n'),
      );

      const now = 1_760_000_000_000;
      const oldDate = new Date(now - 45 * 60_000);

      // Allowlisted cache dir (kept)
      mkdirSync(join(cacheCtlDir, 'pnpm'), { recursive: true });
      utimesSync(join(cacheCtlDir, 'pnpm'), oldDate, oldDate);

      // Orphan hot-update dir in .cache/ctl (flagged)
      const orphanHotUpdate = join(cacheCtlDir, 'cairn-hot-update-MMdPh6');
      mkdirSync(orphanHotUpdate, { recursive: true });
      writeFileSync(join(orphanHotUpdate, 'bundle.js'), '12345678');

      // Live-PID temp dir in .cache/ctl (kept)
      const liveTemp = join(cacheCtlDir, 'cairn-run-live');
      mkdirSync(liveTemp, { recursive: true });

      // Active board worktree (kept) and orphan worktree (flagged)
      mkdirSync(join(worktreesDir, 's178-active-board'), { recursive: true });
      const orphanWt = join(worktreesDir, 's120-stale-finished');
      mkdirSync(orphanWt, { recursive: true });
      writeFileSync(join(orphanWt, 'file.txt'), 'abcd');

      // Allowlisted home cairn-handoff (kept) vs unowned cairn-drr-fix (flagged)
      mkdirSync(join(homeDir, 'cairn-handoff'), { recursive: true });
      const orphanHome = join(homeDir, 'cairn-drr-fix');
      mkdirSync(orphanHome, { recursive: true });
      writeFileSync(join(orphanHome, 'old.txt'), '123456');

      const report = scanOrphanDirectories({
        homeDir,
        repoRoot,
        boardPath,
        now,
        liveOwnedPaths: [{ pid: 1001, path: join(liveTemp, 'child.txt') }],
      });

      assert.equal(report.schema, 'orphan-dir-inventory/1');
      assert.deepEqual(
        report.orphans.map((o) => ({ category: o.category, name: o.name })),
        [
          { category: 'cache-ctl', name: 'cairn-hot-update-MMdPh6' },
          { category: 'worktree', name: 's120-stale-finished' },
          { category: 'home-scratch', name: 'cairn-drr-fix' },
        ],
      );
      assert.equal(report.totalOrphanBytes, 18);

      // CLI --json --fail-on-orphan exits 1 when orphans exist
      const cliFail = spawnSync(
        process.execPath,
        [
          cliScriptPath,
          '--home',
          homeDir,
          '--repo',
          repoRoot,
          '--board',
          boardPath,
          '--json',
          '--fail-on-orphan',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(cliFail.status, 1);
      const parsed = JSON.parse(cliFail.stdout);
      assert.ok(parsed.orphans.some((o) => o.name === 'cairn-drr-fix'));

      // Remove orphans -> CLI exits 0
      rmSync(orphanHotUpdate, { recursive: true, force: true });
      rmSync(orphanWt, { recursive: true, force: true });
      rmSync(orphanHome, { recursive: true, force: true });
      rmSync(liveTemp, { recursive: true, force: true });

      const cliOk = spawnSync(
        process.execPath,
        [
          cliScriptPath,
          '--home',
          homeDir,
          '--repo',
          repoRoot,
          '--board',
          boardPath,
          '--fail-on-orphan',
        ],
        { encoding: 'utf8' },
      );
      assert.equal(cliOk.status, 0);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
