import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildIsolationPaths,
  buildRemoteRecordScript,
  buildRemoteScreenshotScript,
  createSourceArchive,
  DEFAULT_LOCK_DIR,
  DEFAULT_RECORD_DURATION_SEC,
  DISCONNECTED_SHELL_MARKER,
  inspectCapturedLog,
  isLocalMacMiniHost,
  parseArgs,
  parsePngDimensions,
  RECORD_COMPILE_TIMEOUT_SECONDS,
  RECORD_WINDOW_DETECT_TIMEOUT_SECONDS,
  validateDuration,
  validateGitRef,
  validateHost,
  validatePngFile,
  validateTestRelpath,
} from './macmini-nsh-verify.mjs';

function makePngBuffer(width, height, totalBytes = 6144) {
  const buf = Buffer.alloc(Math.max(24, totalBytes), 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('parseArgs handles screenshot, record, help, and defaults', () => {
  assert.deepEqual(parseArgs([]), { help: true });
  assert.deepEqual(parseArgs(['--help']), { help: true });

  const shot = parseArgs(
    ['screenshot', 'ShortcutsAndTooltips.test.tsx', '--ref', 'origin/main', '--json'],
    {},
    '/tmp/ws',
  );
  assert.equal(shot.help, false);
  assert.equal(shot.mode, 'screenshot');
  assert.equal(shot.testRelpath, 'ShortcutsAndTooltips.test.tsx');
  assert.equal(shot.ref, 'origin/main');
  assert.equal(shot.host, 'macmini');
  assert.equal(shot.json, true);
  assert.equal(
    shot.outDir,
    '/tmp/ws/.claude/verify-evidence/macmini-screenshot-ShortcutsAndTooltips',
  );

  const rec = parseArgs(
    ['record', 'feature-map/TaskPages.test.tsx', '--duration', '15', '--out', 'custom-out'],
    { CAIRN_MACMINI_HOST: 'qa-mini' },
    '/tmp/ws',
  );
  assert.equal(rec.mode, 'record');
  assert.equal(rec.durationSec, 15);
  assert.equal(rec.host, 'qa-mini');
  assert.equal(rec.outDir, '/tmp/ws/custom-out');

  assert.equal(
    parseArgs(['record', 'App.test.tsx'], {}, '/tmp/ws').durationSec,
    DEFAULT_RECORD_DURATION_SEC,
  );
  assert.throws(() => parseArgs(['screenshot', 'App.test.tsx', '--duration', '5']), /only valid/);
  assert.throws(() => parseArgs(['badmode', 'App.test.tsx']), /Unknown subcommand/);
  assert.throws(() => parseArgs(['screenshot']), /Missing <nsh-test-relpath>/);
});

test('validators reject traversal, shell metacharacters, unsafe refs, hosts, and bad durations', () => {
  assert.equal(
    validateTestRelpath('feature-map/TaskPages.test.tsx'),
    'feature-map/TaskPages.test.tsx',
  );
  assert.throws(() => validateTestRelpath('/abs/App.test.tsx'));
  assert.throws(() => validateTestRelpath('apps/nsh/App.test.tsx'));
  assert.throws(() => validateTestRelpath('../App.test.tsx'));
  assert.throws(() => validateTestRelpath('a/../App.test.tsx'));
  assert.throws(() => validateTestRelpath('App.test.tsx;rm -rf /'));
  assert.throws(() => validateTestRelpath('App.test.js'));

  assert.equal(validateGitRef('origin/main'), 'origin/main');
  assert.equal(validateGitRef('HEAD~1'), 'HEAD~1');
  assert.throws(() => validateGitRef('--upload-pack=evil'));
  assert.throws(() => validateGitRef('a..b'));
  assert.throws(() => validateGitRef('main;id'));

  assert.equal(validateHost('macmini'), 'macmini');
  assert.throws(() => validateHost('-oProxyCommand=id'));
  assert.throws(() => validateHost('host;whoami'));

  assert.equal(validateDuration('2'), 2);
  assert.equal(validateDuration('120'), 120);
  assert.throws(() => validateDuration('1'));
  assert.throws(() => validateDuration('121'));
  assert.throws(() => validateDuration('12.5'));
});

test('parsePngDimensions and validatePngFile enforce size, header, and non-legacy dimensions', () => {
  const validBuf = makePngBuffer(1280, 800, 6144);
  assert.deepEqual(parsePngDimensions(validBuf), { width: 1280, height: 800 });
  assert.throws(() => parsePngDimensions(Buffer.from('not a png file at all!!!!!!!')), /signature/);

  const dir = mkdtempSync(join(tmpdir(), 'cairn-verify-png-test-'));
  try {
    const goodPath = join(dir, 'good.png');
    writeFileSync(goodPath, validBuf);
    const ok = validatePngFile(goodPath);
    assert.equal(ok.width, 1280);
    assert.equal(ok.height, 800);

    const tinyPath = join(dir, 'tiny.png');
    writeFileSync(tinyPath, makePngBuffer(800, 600, 1024));
    assert.throws(() => validatePngFile(tinyPath), /Corrupt or blank PNG/);

    const legacyPath = join(dir, 'legacy.png');
    writeFileSync(legacyPath, makePngBuffer(1440, 900, 6144));
    assert.throws(() => validatePngFile(legacyPath), /legacy 1440x900/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectCapturedLog blocks disconnected cairn.test shells', () => {
  assert.deepEqual(inspectCapturedLog('All tests passed'), { ok: true });
  assert.throws(
    () => inspectCapturedLog(`ERROR: ${DISCONNECTED_SHELL_MARKER} timeout`),
    /Disconnected shell guard/,
  );
});

test('isolation paths and generated scripts enforce mutex lock, detached /tmp worktree, and clean exit trap', () => {
  const paths = buildIsolationPaths('shot-1');
  assert.equal(paths.lockDir, DEFAULT_LOCK_DIR);
  assert.match(paths.worktreeDir, /^\$HOME\/\.cache\/cairn-worktrees\/cairn-nsh-slot-\d+$/);
  assert.match(paths.shotDir, /^\/tmp\/cairn-qa-nsh-verify-shots-/);

  const shotScript = buildRemoteScreenshotScript({
    tag: 'unit-1',
    testRelpath: 'ShortcutsAndTooltips.test.tsx',
  });
  assert.match(shotScript, /LOCK_DIR='\/tmp\/cairn-qa-macmini-nsh\.lock'/);
  assert.match(shotScript, /git -C "\$REPO_DIR" worktree add --detach "\$WORKTREE" HEAD --quiet/);
  assert.match(shotScript, /trap cleanup EXIT INT TERM/);
  assert.match(
    shotScript,
    /CARGO_TARGET_DIR="\$\{CARGO_TARGET_DIR:-\$HOME\/\.cache\/cairn-cargo-target\}"/,
  );
  assert.match(
    shotScript,
    /WORKTREE_ROOT="\$\{CAIRN_WORKTREE_ROOT:-\$HOME\/\.cache\/cairn-worktrees\}"/,
  );
  assert.match(shotScript, /git -C "\$REPO_DIR" worktree prune/);
  assert.match(shotScript, /CAIRN_NSH_NATIVE=1/);
  assert.match(shotScript, /ensure_disk_headroom/);
  assert.match(shotScript, /MIN_AUTO_GC_FREE_KB=10485760/);
  assert.match(shotScript, /MIN_HARD_FREE_KB=4194304/);
  assert.match(shotScript, /nsh test --target macos "\$TEST_REL"/);
  assert.match(shotScript, /ensure_pinned_nsh/);
  assert.match(shotScript, /cairn-nsh-cli/);
  assert.doesNotMatch(shotScript, /\.local\/bin\/nsh/);
  assert.doesNotMatch(shotScript, /--foreground/);
  assert.match(
    shotScript,
    /pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --silent/,
  );

  const recScript = buildRemoteRecordScript({
    tag: 'unit-2',
    testRelpath: 'DialogUnifyAndScroll.test.tsx',
    durationSec: 10,
  });
  assert.match(recScript, /CAIRN_NSH_NATIVE=1/);
  assert.match(
    recScript,
    /CARGO_TARGET_DIR="\$\{CARGO_TARGET_DIR:-\$HOME\/\.cache\/cairn-cargo-target\}"/,
  );
  assert.match(recScript, /git -C "\$REPO_DIR" worktree prune/);
  assert.match(recScript, /ensure_disk_headroom/);
  assert.match(recScript, /insufficient disk space on host/);
  assert.match(recScript, /nsh test --target macos --display 1 --foreground "\$TEST_REL"/);
  assert.match(recScript, /ensure_pinned_nsh/);
  assert.match(recScript, /cairn-nsh-cli/);
  assert.doesNotMatch(recScript, /\.local\/bin\/nsh/);
  assert.match(recScript, /nsh run --target macos --display 1 "\$TEST_REL"/);
  assert.doesNotMatch(recScript, /nsh run[^\n]*--foreground/);
  assert.match(recScript, /import ScreenCaptureKit/);
  assert.match(recScript, /SCContentFilter\(display: display, including: matchingApps/);
  assert.match(recScript, /AVAssetWriter/);
  assert.doesNotMatch(recScript, /\/usr\/sbin\/screencapture -v/);
  assert.doesNotMatch(recScript, /\/usr\/bin\/avconvert/);
  assert.match(recScript, /UNIQUE_HASHES=/);
  assert.match(recScript, /CAIRN_CAPTURE_HANDSHAKE_DIR/);
  assert.match(recScript, /window-ready\.json/);
  assert.match(recScript, /recording-started/);
  assert.match(recScript, /test-done\.json/);
  assert.match(recScript, /recording-stopped/);
  assert.match(recScript, /flicker-probe\.raw/);
  assert.match(recScript, /minX\s*=\s*min\(/);

  const cmp = parseArgs(
    [
      'compare',
      'conversation/FeedbackSheet.test.tsx',
      '--base',
      'origin/main',
      '--duration',
      '18',
      '--step-hold-ms',
      '900',
      '--allow-zero-diff',
      '--json',
    ],
    {},
    '/tmp/ws',
  );
  assert.equal(cmp.mode, 'compare');
  assert.equal(cmp.baseRef, 'origin/main');
  assert.equal(cmp.durationSec, 18);
  assert.equal(cmp.stepHoldMs, 900);
  assert.equal(cmp.allowZeroDiff, true);
  assert.equal(cmp.newSurface, false);
  assert.equal(cmp.allowFlicker, false);
  assert.equal(cmp.json, true);
  assert.throws(
    () => parseArgs(['screenshot', 'App.test.tsx', '--base', 'origin/main']),
    /only valid/,
  );

  assert.equal(isLocalMacMiniHost({ CAIRN_MACMINI_LOCAL: '1' }, 'devbox'), true);
  assert.equal(isLocalMacMiniHost({ CAIRN_MACMINI_LOCAL: '0' }, 'qa-mac-mini.local'), false);
  assert.equal(isLocalMacMiniHost({}, 'qa-mac-mini-01.local'), true);
  assert.equal(isLocalMacMiniHost({}, 'dev-laptop.local'), false);
});

test('remote scripts refresh origin/main, run fresh dev-disk-gc from archive, and separate compile timeout from window detection', () => {
  assert.equal(RECORD_COMPILE_TIMEOUT_SECONDS, 900);
  assert.equal(RECORD_WINDOW_DETECT_TIMEOUT_SECONDS, 45);

  const paths = buildIsolationPaths('gc-timeout-1');
  assert.match(paths.gcScriptPath, /^\/tmp\/cairn-qa-nsh-verify-gc-/);

  const shotScript = buildRemoteScreenshotScript({
    tag: 'gc-timeout-shot',
    testRelpath: 'ShortcutsAndTooltips.test.tsx',
  });
  const recScript = buildRemoteRecordScript({
    tag: 'gc-timeout-rec',
    testRelpath: 'DialogUnifyAndScroll.test.tsx',
    durationSec: 10,
  });

  for (const script of [shotScript, recScript]) {
    assert.match(script, /git -C "\$REPO_DIR" fetch origin main --quiet/);
    assert.match(script, /tar -xOf "\$SRC_TAR" scripts\/ops\/landing\/dev-disk-gc\.mjs/);
    assert.match(script, /tar -xOf "\$SRC_TAR" \.\/scripts\/ops\/landing\/dev-disk-gc\.mjs/);
    assert.match(script, /GC_SCRIPT=/);
    assert.match(script, /node "\$gc_bin" --apply --cargo-only --repo-root "\$REPO_DIR"/);
    assert.match(
      script,
      /node "\$gc_bin" --apply --cargo-only --build-dir "\$HOME\/\.cargo\/cairn-nsh-build" --repo-root "\$REPO_DIR"/,
    );
    assert.match(script, /"\$\{GC_SCRIPT:-\}"/);
  }

  assert.match(recScript, /HOST_BUILT_AT > 0 && NOW_TS - HOST_BUILT_AT >= 45/);
  assert.match(recScript, /HOST_BUILT_AT == 0 && NOW_TS - POLL_START >= 900/);
  assert.doesNotMatch(recScript, /NOW_TS - POLL_START >= 300/);
});

test('fixed verify slot paths are reused across runs with sccache size and cargo target cap (#8624)', () => {
  const pathsA = buildIsolationPaths('pr-100-shot');
  const pathsB = buildIsolationPaths('pr-200-shot');
  assert.equal(pathsA.worktreeDir, '$HOME/.cache/cairn-worktrees/cairn-nsh-slot-1');
  assert.equal(pathsB.worktreeDir, '$HOME/.cache/cairn-worktrees/cairn-nsh-slot-1');
  assert.equal(pathsA.slotLockDir, '$HOME/.cache/cairn-worktrees/cairn-nsh-slot-1.lock');

  const slot2 = buildIsolationPaths('pr-200-shot', { slotIndex: 2 });
  assert.equal(slot2.worktreeDir, '$HOME/.cache/cairn-worktrees/cairn-nsh-slot-2');
  assert.equal(slot2.slotLockDir, '$HOME/.cache/cairn-worktrees/cairn-nsh-slot-2.lock');

  const shotScript = buildRemoteScreenshotScript({
    tag: 'slot-shot',
    testRelpath: 'ShortcutsAndTooltips.test.tsx',
  });
  const recScript = buildRemoteRecordScript({
    tag: 'slot-rec',
    testRelpath: 'DialogUnifyAndScroll.test.tsx',
    durationSec: 10,
  });

  for (const script of [shotScript, recScript]) {
    assert.match(script, /SLOT_PREFIX="\$WORKTREE_ROOT\/cairn-nsh-slot-"/);
    assert.match(script, /acquire_slot/);
    assert.match(script, /SLOT_LOCK_DIR/);
    assert.match(script, /SCCACHE_CACHE_SIZE="\$\{SCCACHE_CACHE_SIZE:-10G\}"/);
    assert.match(script, /RUSTC_WRAPPER="\$\{RUSTC_WRAPPER:-\$\(command -v sccache\)\}"/);
    assert.match(script, /--max-cargo-bytes/);
  }
});

test('createSourceArchive writes gzip-compressed tar.gz archives and remote scripts unpack with tar -xzf', () => {
  const paths = buildIsolationPaths('gzip-check');
  assert.match(paths.tarPath, /\.tar\.gz$/);

  const shotScript = buildRemoteScreenshotScript({
    tag: 'gzip-check',
    testRelpath: 'ShortcutsAndTooltips.test.tsx',
  });
  const recScript = buildRemoteRecordScript({
    tag: 'gzip-check',
    testRelpath: 'DialogUnifyAndScroll.test.tsx',
    durationSec: 10,
  });
  for (const script of [shotScript, recScript]) {
    assert.match(script, /tar -xzf "\$SRC_TAR" -C "\$WORKTREE"/);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'cairn-gzip-test-'));
  try {
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'base.txt'), 'hello-base\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    writeFileSync(join(repo, 'overlay.txt'), 'hello-overlay\n');

    const refOut = join(tmp, 'ref.tar.gz');
    createSourceArchive(repo, 'HEAD', refOut);
    const refMagic = readFileSync(refOut).subarray(0, 2);
    assert.deepEqual([...refMagic], [0x1f, 0x8b]);

    const overlayOut = join(tmp, 'overlay.tar.gz');
    createSourceArchive(repo, 'HEAD', overlayOut, ['overlay.txt']);
    const overlayMagic = readFileSync(overlayOut).subarray(0, 2);
    assert.deepEqual([...overlayMagic], [0x1f, 0x8b]);
    const unpackOverlay = join(tmp, 'unpack-overlay');
    mkdirSync(unpackOverlay, { recursive: true });
    execFileSync('tar', ['-xzf', overlayOut, '-C', unpackOverlay]);
    assert.equal(readFileSync(join(unpackOverlay, 'base.txt'), 'utf8'), 'hello-base\n');
    assert.equal(readFileSync(join(unpackOverlay, 'overlay.txt'), 'utf8'), 'hello-overlay\n');

    const workOut = join(tmp, 'work.tar.gz');
    createSourceArchive(repo, null, workOut);
    const workMagic = readFileSync(workOut).subarray(0, 2);
    assert.deepEqual([...workMagic], [0x1f, 0x8b]);
    const unpackWork = join(tmp, 'unpack-work');
    mkdirSync(unpackWork, { recursive: true });
    execFileSync('tar', ['-xzf', workOut, '-C', unpackWork]);
    assert.equal(readFileSync(join(unpackWork, 'overlay.txt'), 'utf8'), 'hello-overlay\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
