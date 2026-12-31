import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CARGO_TARGET_DIR,
  DEFAULT_EPHEMERAL_WORKTREE_ROOT,
  DEFAULT_INCREMENTAL_MAX_AGE_MS,
  DEFAULT_KEEP_PER_CRATE,
  DEFAULT_PREVIEW_MAX_AGE_MS,
  DEFAULT_STALE_PROCESS_MAX_AGE_MS,
  DEFAULT_TEMP_DIR_MAX_AGE_MS,
  isManagedTempDirName,
  loadPrStatesByBranch,
  pruneCargoBuildDir,
  prunePreviewDir,
  pruneStaleTempDirs,
  reclaimMergedWorktrees,
  renderSystemdGcUnits,
  selectReclaimableWorktrees,
  selectStaleDevProcesses,
} from './dev-disk-gc.mjs';

function makeDirWithFile(dir, bytes, mtimeMs) {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'artifact.bin');
  writeFileSync(filePath, Buffer.alloc(bytes, 1));
  const at = new Date(mtimeMs);
  utimesSync(filePath, at, at);
  utimesSync(dir, at, at);
}

test('pruneCargoBuildDir keeps newest keepPerCrate hashes per crate across direct and nested profiles and keeps CACHEDIR.TAG', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-'));
  try {
    const base = Date.UTC(2026, 11, 24, 12, 0, 0);
    writeFileSync(join(root, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');

    const crateDir = join(root, 'debug', 'build', 'cairn-native');
    makeDirWithFile(join(crateDir, 'hash-old-1'), 1000, base - 30_000);
    makeDirWithFile(join(crateDir, 'hash-old-2'), 2000, base - 20_000);
    makeDirWithFile(join(crateDir, 'hash-mid'), 3000, base - 10_000);
    makeDirWithFile(join(crateDir, 'hash-new'), 4000, base - 1_000);

    const nestedCrate = join(root, 'x86_64-pc-windows-msvc', 'debug', 'build', 'nsh-core');
    makeDirWithFile(join(nestedCrate, 'win-old'), 500, base - 30_000);
    makeDirWithFile(join(nestedCrate, 'win-mid'), 600, base - 10_000);
    makeDirWithFile(join(nestedCrate, 'win-new'), 700, base - 1_000);

    assert.equal(DEFAULT_KEEP_PER_CRATE, 2);
    const result = pruneCargoBuildDir(root, { dryRun: false, nowMs: base });

    assert.equal(result.freedBytes, 3500);
    assert.equal(result.removedCount, 3);
    assert.equal(existsSync(join(root, 'CACHEDIR.TAG')), true);
    assert.equal(existsSync(join(crateDir, 'hash-old-1')), false);
    assert.equal(existsSync(join(crateDir, 'hash-old-2')), false);
    assert.equal(existsSync(join(crateDir, 'hash-mid')), true);
    assert.equal(existsSync(join(crateDir, 'hash-new')), true);
    assert.equal(existsSync(join(nestedCrate, 'win-old')), false);
    assert.equal(existsSync(join(nestedCrate, 'win-mid')), true);
    assert.equal(existsSync(join(nestedCrate, 'win-new')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir removes aged incremental entries and keeps fresh ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-inc-'));
  try {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const incDir = join(root, 'debug', 'incremental');
    makeDirWithFile(
      join(incDir, 'old-crate-a'),
      1200,
      nowMs - DEFAULT_INCREMENTAL_MAX_AGE_MS - 5000,
    );
    makeDirWithFile(join(incDir, 'fresh-crate-b'), 800, nowMs - 1000);

    const result = pruneCargoBuildDir(root, { dryRun: false, nowMs });

    assert.equal(result.freedBytes, 1200);
    assert.equal(result.removedCount, 1);
    assert.equal(existsSync(join(incDir, 'old-crate-a')), false);
    assert.equal(existsSync(join(incDir, 'fresh-crate-b')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir respects dryRun and skips symlinks without deleting external targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-safe-'));
  const outside = mkdtempSync(join(tmpdir(), 'cairn-gc-ext-'));
  try {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const extFile = join(outside, 'keep.txt');
    writeFileSync(extFile, 'do-not-delete');

    const crateDir = join(root, 'debug', 'build', 'demo');
    makeDirWithFile(join(crateDir, 'hash-1'), 100, nowMs - 50_000);
    makeDirWithFile(join(crateDir, 'hash-2'), 200, nowMs - 10_000);
    makeDirWithFile(join(crateDir, 'hash-3'), 300, nowMs - 1_000);
    symlinkSync(outside, join(crateDir, 'hash-symlink'));

    const dry = pruneCargoBuildDir(root, { dryRun: true, nowMs });
    assert.equal(dry.freedBytes, 100);
    assert.equal(dry.removedCount, 1);
    assert.equal(existsSync(join(crateDir, 'hash-1')), true);
    assert.equal(existsSync(extFile), true);

    const live = pruneCargoBuildDir(root, { dryRun: false, nowMs });
    assert.equal(live.freedBytes, 100);
    assert.equal(live.removedCount, 1);
    assert.equal(existsSync(join(crateDir, 'hash-1')), false);
    assert.equal(existsSync(extFile), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir returns zero for missing dir and rejects relative traversal', () => {
  const missing = pruneCargoBuildDir('/nonexistent-cairn-gc-dir-xyz', { dryRun: false });
  assert.equal(missing.freedBytes, 0);
  assert.equal(missing.removedCount, 0);

  assert.throws(() => pruneCargoBuildDir('relative/../path'), /absolute/i);
});

test('selectReclaimableWorktrees selects only clean idle merged, closed, or ancestor worktrees', () => {
  const selected = selectReclaimableWorktrees([
    { name: 'merged-clean', dirty: 0, active: false, prState: 'MERGED', isAncestor: false },
    { name: 'closed-clean', dirty: 0, active: false, prState: 'CLOSED', isAncestor: false },
    { name: 'ancestor-clean', dirty: 0, active: false, prState: null, isAncestor: true },
    { name: 'open-pr', dirty: 0, active: false, prState: 'OPEN', isAncestor: false },
    { name: 'dirty-merged', dirty: 2, active: false, prState: 'MERGED', isAncestor: true },
    { name: 'active-merged', dirty: 0, active: true, prState: 'MERGED', isAncestor: true },
    { name: 'no-pr-unmerged', dirty: 0, active: false, prState: null, isAncestor: false },
  ]);

  assert.deepEqual(
    selected.reclaimable.map((w) => w.name),
    ['merged-clean', 'closed-clean', 'ancestor-clean'],
  );
  assert.deepEqual(
    selected.kept.map((w) => [w.name, w.reason]),
    [
      ['open-pr', 'open-pr'],
      ['dirty-merged', 'dirty'],
      ['active-merged', 'active-process'],
      ['no-pr-unmerged', 'unmerged-no-pr'],
    ],
  );
});

test('selectStaleDevProcesses selects aged or orphaned dev processes and protects active hosts and shared previews', () => {
  assert.equal(DEFAULT_STALE_PROCESS_MAX_AGE_MS, 48 * 60 * 60 * 1000);
  const existingPaths = new Set([
    '/tmp/live-preview',
    '/Users/dev/.cairn/previews',
    '/Users/dev/Code/cairn-worktrees/active-wt',
  ]);
  const exists = (p) => existingPaths.has(p);
  const stale = selectStaleDevProcesses(
    [
      {
        pid: 101,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 60_000,
        command: 'python3 -m http.server 8978 --directory /tmp/live-preview',
      },
      {
        pid: 102,
        ppid: 1,
        ageMs: 60_000,
        command: 'python3 -m http.server 8979 --directory /tmp/deleted-dir',
      },
      {
        pid: 103,
        ppid: 1,
        ageMs: 60_000,
        command:
          'node /repo/packages/oar-runtime/bin/cairn-oar-mcp-bridge.mjs mcp-bridge --socket /tmp/gone.sock',
      },
      {
        pid: 104,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'node /repo/node_modules/vitest/dist/workers/forks.js',
      },
      {
        pid: 105,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'node mini-relay.mjs 5199 100.1.2.3 5173',
      },
      {
        pid: 106,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'node node_modules/vite/bin/vite.js --port 52826',
      },
      {
        pid: 107,
        ppid: 1,
        ageMs: 60_000,
        command:
          'node /Users/dev/.cairn/workspaces/gone-ws/apps/server/tsx/dist/cli.mjs src/index.ts',
      },
      {
        pid: 201,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'python3 -m http.server 49170 --directory /Users/dev/.cairn/previews',
      },
      {
        pid: 202,
        ppid: 1,
        ageMs: 60_000,
        command: 'python3 -m http.server 18932 --directory /tmp/live-preview',
      },
      {
        pid: 203,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command:
          'nsh run /Users/dev/Code/cairn-worktrees/active-wt/apps --port 8790 --name Cairn Dev',
      },
      {
        pid: 204,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'claude',
      },
      {
        pid: 205,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'node /tmp/browsermcp/daemon.js',
      },
      {
        pid: 206,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'python3 /usr/local/sbin/mac-oom-guard.py',
      },
      {
        pid: 207,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'codex app-server --listen unix://',
      },
      {
        pid: 208,
        ppid: 1,
        ageMs: DEFAULT_STALE_PROCESS_MAX_AGE_MS + 10_000,
        command: 'node /Users/dev/.cairn-runner/bin/cli.mjs start',
      },
    ],
    {
      selfPid: 999,
      sharedPreviewDir: '/Users/dev/.cairn/previews',
      pathExists: exists,
    },
  );

  assert.deepEqual(
    stale.map((item) => item.pid),
    [101, 102, 103, 104, 105, 106, 107],
  );
  assert.equal(stale.find((item) => item.pid === 101)?.reason, 'older-than-max-age');
  assert.equal(stale.find((item) => item.pid === 102)?.reason, 'missing-target-path');
  assert.equal(stale.find((item) => item.pid === 103)?.reason, 'missing-target-path');
});

test('prunePreviewDir expires subdirectories older than 48h, respects dryRun, skips symlinks, and rejects relative paths', () => {
  assert.equal(DEFAULT_PREVIEW_MAX_AGE_MS, 48 * 60 * 60 * 1000);
  const root = mkdtempSync(join(tmpdir(), 'cairn-prev-'));
  const outside = mkdtempSync(join(tmpdir(), 'cairn-prev-ext-'));
  try {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const extFile = join(outside, 'keep.html');
    writeFileSync(extFile, '<h1>keep</h1>');
    makeDirWithFile(join(root, 'old-report'), 1000, nowMs - DEFAULT_PREVIEW_MAX_AGE_MS - 5_000);
    makeDirWithFile(join(root, 'fresh-report'), 500, nowMs - 10_000);
    symlinkSync(outside, join(root, 'linked-report'));

    const dry = prunePreviewDir(root, { dryRun: true, nowMs });
    assert.equal(dry.removedCount, 1);
    assert.equal(dry.freedBytes, 1000);
    assert.equal(existsSync(join(root, 'old-report')), true);

    const live = prunePreviewDir(root, { dryRun: false, nowMs });
    assert.equal(live.removedCount, 1);
    assert.equal(live.freedBytes, 1000);
    assert.equal(existsSync(join(root, 'old-report')), false);
    assert.equal(existsSync(join(root, 'fresh-report')), true);
    assert.equal(existsSync(extFile), true);

    assert.throws(() => prunePreviewDir('relative/../previews'), /absolute/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('reclaimMergedWorktrees honors skipPaths and never deletes caller cwd', () => {
  const removed = [];
  const res = reclaimMergedWorktrees({
    repoRoot: '/repo',
    worktreesDir: '/repo-wts',
    skipPaths: ['/repo-wts/self-wt'],
    dryRun: false,
    candidates: [
      {
        name: 'self-wt',
        path: '/repo-wts/self-wt',
        branch: 'fix/self',
        dirty: 0,
        active: false,
        prState: 'MERGED',
        isAncestor: true,
      },
      {
        name: 'old-merged',
        path: '/repo-wts/old-merged',
        branch: 'fix/old',
        dirty: 0,
        active: false,
        prState: 'MERGED',
        isAncestor: false,
      },
      {
        name: 'open-wt',
        path: '/repo-wts/open-wt',
        branch: 'feat/open',
        dirty: 0,
        active: false,
        prState: 'OPEN',
        isAncestor: false,
      },
    ],
    removeFn: (wt) => removed.push(wt.name),
  });

  assert.deepEqual(removed, ['old-merged']);
  assert.deepEqual(
    res.reclaimed.map((w) => w.name),
    ['old-merged'],
  );
  assert.equal(
    res.kept.some((w) => w.name === 'self-wt' && w.reason === 'skipped-caller'),
    true,
  );
});

test('pruneStaleTempDirs removes only aged idle directories, skips symlinks and openPaths, and rejects relative roots', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-tmp-gc-'));
  const outside = mkdtempSync(join(tmpdir(), 'cairn-tmp-ext-'));
  try {
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const maxAgeMs = 24 * 60 * 60 * 1000;
    const extFile = join(outside, 'keep.txt');
    writeFileSync(extFile, 'keep');

    makeDirWithFile(join(root, 'cairn-qa-nsh-verify-old'), 1500, nowMs - maxAgeMs - 5_000);
    makeDirWithFile(join(root, 'cairn-qa-nsh-verify-open'), 1200, nowMs - maxAgeMs - 5_000);
    makeDirWithFile(join(root, 'cairn-qa-nsh-verify-fresh'), 900, nowMs - 10_000);
    symlinkSync(outside, join(root, 'cairn-qa-nsh-verify-link'));
    makeDirWithFile(join(root, 'unrelated-dir'), 800, nowMs - maxAgeMs - 5_000);

    const openPaths = new Set([join(root, 'cairn-qa-nsh-verify-open')]);
    const matcher = (name) => name.startsWith('cairn-qa-nsh-verify-');

    const dry = pruneStaleTempDirs([{ path: root, match: matcher }], {
      maxAgeMs,
      dryRun: true,
      nowMs,
      openPaths,
    });
    assert.equal(dry.removedCount, 1);
    assert.equal(dry.freedBytes, 1500);
    assert.equal(existsSync(join(root, 'cairn-qa-nsh-verify-old')), true);

    const live = pruneStaleTempDirs([{ path: root, match: matcher }], {
      maxAgeMs,
      dryRun: false,
      nowMs,
      openPaths,
    });
    assert.equal(live.removedCount, 1);
    assert.equal(live.freedBytes, 1500);
    assert.equal(existsSync(join(root, 'cairn-qa-nsh-verify-old')), false);
    assert.equal(existsSync(join(root, 'cairn-qa-nsh-verify-open')), true);
    assert.equal(existsSync(join(root, 'cairn-qa-nsh-verify-fresh')), true);
    assert.equal(existsSync(join(root, 'unrelated-dir')), true);
    assert.equal(existsSync(extFile), true);

    assert.throws(
      () => pruneStaleTempDirs([{ path: 'relative/tmp' }], { dryRun: true }),
      /absolute/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('loadPrStatesByBranch falls back gracefully on gh HTTP 401 and reclaimMergedWorktrees refreshes origin/main for ancestor-only cleanup', () => {
  const warnings = [];
  const byBranch = loadPrStatesByBranch('cairn-workspace/cairn', {
    execFileSyncFn: () => {
      throw new Error('HTTP 401: Requires authentication');
    },
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(byBranch.size, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ancestor-only/);
  assert.match(warnings[0], /HTTP 401/);

  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-fallback-'));
  const repoDir = join(root, 'repo');
  const worktreesDir = join(root, 'wts');
  const wtDir = join(worktreesDir, 'merged-wt');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(worktreesDir, { recursive: true });
  const spawned = [];
  const removed = [];
  try {
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    writeFileSync(join(repoDir, 'a.txt'), 'hello\n');
    execFileSync('git', ['-C', repoDir, 'add', 'a.txt']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'update-ref', 'refs/remotes/origin/main', 'HEAD']);
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'fix/old', wtDir, 'HEAD'], {
      stdio: 'ignore',
    });

    const res = reclaimMergedWorktrees({
      repoRoot: repoDir,
      worktreesDir,
      dryRun: false,
      loadPrStatesFn: () => new Map(),
      spawnSyncFn: (cmd, args) => {
        spawned.push([cmd, ...args].join(' '));
        return { status: 0 };
      },
      removeFn: (wt) => removed.push(wt.name),
    });
    assert.equal(
      spawned.some((line) => line.includes('fetch origin main --quiet')),
      true,
    );
    assert.deepEqual(removed, ['merged-wt']);
    assert.deepEqual(
      res.reclaimed.map((wt) => wt.name),
      ['merged-wt'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir enforces maxBytes cap by evicting oldest incremental and deps entries while preserving CACHEDIR.TAG (#8624)', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-cap-'));
  try {
    const now = Date.now();
    const debugDir = join(root, 'debug');
    const incOld = join(debugDir, 'incremental', 'old-inc');
    const incNew = join(debugDir, 'incremental', 'new-inc');
    const depsDir = join(debugDir, 'deps');
    mkdirSync(incOld, { recursive: true });
    mkdirSync(incNew, { recursive: true });
    mkdirSync(depsDir, { recursive: true });

    writeFileSync(join(root, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    const payload = Buffer.alloc(4096, 65);
    writeFileSync(join(incOld, 'data.bin'), payload);
    writeFileSync(join(incNew, 'data.bin'), payload);
    writeFileSync(join(depsDir, 'libold.rlib'), payload);
    writeFileSync(join(depsDir, 'libnew.rlib'), payload);

    const setAge = (p, secAgo) => {
      const t = new Date(now - secAgo * 1000);
      utimesSync(p, t, t);
    };
    setAge(join(incOld, 'data.bin'), 600);
    setAge(incOld, 600);
    setAge(join(incNew, 'data.bin'), 100);
    setAge(incNew, 100);
    setAge(join(depsDir, 'libold.rlib'), 500);
    setAge(join(depsDir, 'libnew.rlib'), 50);

    const dry = pruneCargoBuildDir(root, {
      dryRun: true,
      nowMs: now,
      maxBytes: 6000,
    });
    assert.ok(dry.removedCount >= 2);
    assert.ok(dry.remainingBytes <= 6000);
    assert.equal(existsSync(incOld), true);

    const applied = pruneCargoBuildDir(root, {
      dryRun: false,
      nowMs: now,
      maxBytes: 6000,
    });
    assert.ok(applied.removedCount >= 2);
    assert.ok(applied.remainingBytes <= 6000);
    assert.equal(existsSync(incOld), false);
    assert.equal(existsSync(join(depsDir, 'libnew.rlib')), true);
    assert.equal(existsSync(join(root, 'CACHEDIR.TAG')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('off-tmpfs defaults, 60m temp-dir GC matching, and 30m systemd timer unit generation (#8988)', () => {
  assert.equal(DEFAULT_TEMP_DIR_MAX_AGE_MS, 60 * 60 * 1000);
  assert.equal(DEFAULT_CARGO_TARGET_DIR.startsWith('/tmp'), false);
  assert.equal(DEFAULT_EPHEMERAL_WORKTREE_ROOT.startsWith('/tmp'), false);
  assert.equal(isManagedTempDirName('qa-8988'), true);
  assert.equal(isManagedTempDirName('cairn-nsh-slot-1'), true);
  assert.equal(isManagedTempDirName('cairn-native-target'), true);
  assert.equal(isManagedTempDirName('cairn-qa-macmini-nsh.lock'), false);
  assert.equal(isManagedTempDirName('systemd-private-xyz'), false);

  const units = renderSystemdGcUnits({ repoRoot: '/srv/cairn', nodePath: '/usr/bin/node' });
  assert.match(
    units.service,
    /ExecStart=\/usr\/bin\/node \/srv\/cairn\/scripts\/ops\/landing\/dev-disk-gc\.mjs --apply --repo-root \/srv\/cairn/,
  );
  assert.match(units.timer, /OnUnitActiveSec=30min/);
  assert.match(units.timer, /Unit=cairn-dev-disk-gc\.service/);
});
