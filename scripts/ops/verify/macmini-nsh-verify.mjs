#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildCompareStitchShellScript,
  buildSwiftFlickerProbeScript,
  buildSwiftSckRecorderSource,
  buildSwiftUnionWindowDetectorSource,
  evaluateCompareResult,
  runFlickerProbeAnalysis,
} from './macmini-compare.mjs';

export const DEFAULT_SSH_HOST = 'macmini';
export const DEFAULT_REMOTE_REPO_DIR = '$HOME/Code/cairn';
export const DEFAULT_LOCK_DIR = '/tmp/cairn-qa-macmini-nsh.lock';
export const DEFAULT_WORKTREE_ROOT = '$HOME/.cache/cairn-worktrees';
export const DEFAULT_CARGO_TARGET_DIR = '$HOME/.cache/cairn-cargo-target';
export const DEFAULT_SLOT_PREFIX = `${DEFAULT_WORKTREE_ROOT}/cairn-nsh-slot-`;
export const DEFAULT_SLOT_COUNT = 2;
export const DEFAULT_SCCACHE_CACHE_SIZE = '10G';
export const DEFAULT_CARGO_TARGET_MAX_BYTES = 16 * 1024 * 1024 * 1024;
export const LOCK_STALE_SECONDS = 900;
export const MIN_AUTO_GC_FREE_KB = 10 * 1024 * 1024;
export const MIN_HARD_FREE_KB = 4 * 1024 * 1024;
export const DEFAULT_RECORD_DURATION_SEC = 12;
export const RECORD_COMPILE_TIMEOUT_SECONDS = 900;
export const RECORD_WINDOW_DETECT_TIMEOUT_SECONDS = 45;
export const DEFAULT_COMPARE_BASE_REF = 'origin/main';
export const DEFAULT_STEP_HOLD_MS = 900;
export const MIN_RECORD_DURATION_SEC = 2;
export const MAX_RECORD_DURATION_SEC = 120;
export const MIN_PNG_BYTES = 5120;
export const DISALLOWED_LEGACY_DIM = Object.freeze({ width: 1440, height: 900 });
export const DISCONNECTED_SHELL_MARKER = '连不上 cairn.test';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_TEST_RELPATH_RE = /^[A-Za-z0-9._/-]+\.(?:tsx|ts)$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^~:-]+$/;
const SAFE_HOST_RE = /^[A-Za-z0-9._@:-]+$/;
const SAFE_TAG_SEGMENT_RE = /[^A-Za-z0-9._-]+/g;

export function usage() {
  return [
    'Usage:',
    '  node scripts/ops/verify/macmini-nsh-verify.mjs screenshot <nsh-test-relpath> [--ref <git-ref>] [--out <dir>] [--host <ssh-host>] [--json]',
    '  node scripts/ops/verify/macmini-nsh-verify.mjs record <nsh-test-relpath> [--duration <sec>] [--step-hold-ms <ms>] [--ref <git-ref>] [--out <dir>] [--host <ssh-host>] [--json]',
    '  node scripts/ops/verify/macmini-nsh-verify.mjs compare <nsh-test-relpath> [--base <git-ref>] [--ref <git-ref>] [--duration <sec>] [--step-hold-ms <ms>] [--allow-zero-diff] [--new-surface] [--allow-flicker] [--out <dir>] [--host <ssh-host>] [--json]',
    '',
    'Runs native apps/nsh verification on the dedicated Mac mini test host inside an isolated',
    'detached worktree under /tmp guarded by /tmp/cairn-qa-macmini-nsh.lock. Never touches',
    '~/.cairn, prod/dev bundle IDs, ~/Code/cairn, or ports 8785/8790.',
    '',
    'When --ref is omitted, the current working tree (including uncommitted edits) is archived',
    'and verified without requiring a GitHub PR.',
  ].join('\n');
}

export function validateTestRelpath(raw) {
  if (typeof raw !== 'string') {
    throw new Error('nsh-test-relpath must be a non-empty string');
  }
  const value = raw.trim().replaceAll('\\', '/');
  if (value === '') {
    throw new Error('nsh-test-relpath must not be empty');
  }
  if (value.startsWith('/') || value.startsWith('apps/nsh/')) {
    throw new Error(
      `nsh-test-relpath must be relative to apps/nsh (without leading '/' or 'apps/nsh/'), got: ${raw}`,
    );
  }
  if (value.split('/').some((part) => part === '..' || part === '' || part === '.')) {
    throw new Error(`nsh-test-relpath must be a clean relative path without '..', got: ${raw}`);
  }
  if (!SAFE_TEST_RELPATH_RE.test(value)) {
    throw new Error(
      `nsh-test-relpath must contain only safe path characters and end in .ts/.tsx, got: ${raw}`,
    );
  }
  return value;
}

export function validateGitRef(raw) {
  if (typeof raw !== 'string') {
    throw new Error('git ref must be a non-empty string');
  }
  const value = raw.trim();
  if (
    value === '' ||
    value.startsWith('-') ||
    value.includes('..') ||
    !SAFE_GIT_REF_RE.test(value)
  ) {
    throw new Error(`invalid or unsafe git ref: ${raw}`);
  }
  return value;
}

export function validateDuration(raw) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < MIN_RECORD_DURATION_SEC || num > MAX_RECORD_DURATION_SEC) {
    throw new Error(
      `--duration must be an integer between ${MIN_RECORD_DURATION_SEC} and ${MAX_RECORD_DURATION_SEC}, got: ${raw}`,
    );
  }
  return num;
}

export function validateHost(raw) {
  if (typeof raw !== 'string') {
    throw new Error('SSH host must be a non-empty string');
  }
  const value = raw.trim();
  if (value === '' || value.startsWith('-') || !SAFE_HOST_RE.test(value)) {
    throw new Error(`invalid or unsafe SSH host: ${raw}`);
  }
  return value;
}

export function slugify(raw) {
  return (
    String(raw ?? 'verify')
      .replaceAll(SAFE_TAG_SEGMENT_RE, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'verify'
  );
}

export function defaultOutDir(cwd, mode, testRelpath) {
  const base = basename(testRelpath).replace(/(?:\.(?:test|spec))?\.(?:tsx|ts)$/i, '');
  return resolve(cwd, '.claude', 'verify-evidence', `macmini-${mode}-${slugify(base)}`);
}

export function isLocalMacMiniHost(env = process.env, localHostname = hostname()) {
  if (env.CAIRN_MACMINI_LOCAL === '1') return true;
  if (env.CAIRN_MACMINI_LOCAL === '0') return false;
  return /mac-?mini/i.test(String(localHostname ?? ''));
}

export function parseArgs(argv, env = process.env, cwd = process.cwd()) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    return { help: true };
  }
  const mode = argv[0];
  if (mode !== 'screenshot' && mode !== 'record' && mode !== 'compare') {
    throw new Error(`Unknown subcommand "${mode}". Expected "screenshot", "record", or "compare".`);
  }
  let testRelpath = '';
  let ref = null;
  let baseRef = DEFAULT_COMPARE_BASE_REF;
  let outDir = null;
  let host = env.CAIRN_MACMINI_HOST?.trim() || DEFAULT_SSH_HOST;
  let durationSec = DEFAULT_RECORD_DURATION_SEC;
  let stepHoldMs = DEFAULT_STEP_HOLD_MS;
  let json = false;
  let allowStaticVideo = env.ALLOW_STATIC_VIDEO === '1';
  let allowShortVideo = env.ALLOW_SHORT_VIDEO === '1';
  let allowZeroDiff = false;
  let newSurface = false;
  let allowFlicker = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ref') {
      if (i + 1 >= argv.length) throw new Error('--ref requires a git ref value');
      ref = validateGitRef(argv[i + 1]);
      i += 1;
    } else if (arg === '--base') {
      if (mode !== 'compare') {
        throw new Error('--base is only valid for the "compare" subcommand');
      }
      if (i + 1 >= argv.length) throw new Error('--base requires a git ref value');
      baseRef = validateGitRef(argv[i + 1]);
      i += 1;
    } else if (arg === '--out') {
      if (i + 1 >= argv.length) throw new Error('--out requires a directory path');
      outDir = resolve(cwd, argv[i + 1]);
      i += 1;
    } else if (arg === '--host') {
      if (i + 1 >= argv.length) throw new Error('--host requires an SSH host alias');
      host = validateHost(argv[i + 1]);
      i += 1;
    } else if (arg === '--duration') {
      if (mode !== 'record' && mode !== 'compare') {
        throw new Error('--duration is only valid for "record" or "compare" subcommands');
      }
      if (i + 1 >= argv.length) throw new Error('--duration requires an integer value in seconds');
      durationSec = validateDuration(argv[i + 1]);
      i += 1;
    } else if (arg === '--step-hold-ms') {
      if (mode !== 'record' && mode !== 'compare') {
        throw new Error('--step-hold-ms is only valid for "record" or "compare" subcommands');
      }
      if (i + 1 >= argv.length) throw new Error('--step-hold-ms requires an integer value');
      const parsedHold = Number(argv[i + 1]);
      if (!Number.isInteger(parsedHold) || parsedHold < 0 || parsedHold > 10_000) {
        throw new Error(
          `--step-hold-ms must be an integer between 0 and 10000, got: ${argv[i + 1]}`,
        );
      }
      stepHoldMs = parsedHold;
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--allow-static-video') {
      allowStaticVideo = true;
    } else if (arg === '--allow-short-video') {
      allowShortVideo = true;
    } else if (arg === '--allow-zero-diff') {
      allowZeroDiff = true;
    } else if (arg === '--new-surface') {
      newSurface = true;
    } else if (arg === '--allow-flicker') {
      allowFlicker = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (testRelpath === '') {
      testRelpath = validateTestRelpath(arg);
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  if (testRelpath === '') {
    throw new Error(`Missing <nsh-test-relpath> argument for "${mode}".`);
  }

  host = validateHost(host);
  return {
    help: false,
    mode,
    testRelpath,
    ref,
    baseRef,
    outDir: outDir ?? defaultOutDir(cwd, mode, testRelpath),
    host,
    durationSec,
    stepHoldMs,
    json,
    allowStaticVideo,
    allowShortVideo,
    allowZeroDiff,
    newSurface,
    allowFlicker,
  };
}

export function parsePngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) {
    throw new Error('Invalid PNG buffer: file is smaller than 24 bytes');
  }
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  const chunkType = buffer.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new Error(`Invalid PNG header chunk: expected IHDR, got ${chunkType}`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  return { width, height };
}

export function validatePngFile(filePath, { minBytes = MIN_PNG_BYTES } = {}) {
  const bytes = readFileSync(filePath);
  if (bytes.length < minBytes) {
    throw new Error(
      `Corrupt or blank PNG (<${minBytes} bytes): ${basename(filePath)} (${bytes.length} bytes)`,
    );
  }
  const { width, height } = parsePngDimensions(bytes);
  if (width === DISALLOWED_LEGACY_DIM.width && height === DISALLOWED_LEGACY_DIM.height) {
    throw new Error(
      `Disallowed legacy ${DISALLOWED_LEGACY_DIM.width}x${DISALLOWED_LEGACY_DIM.height} web screenshot detected: ${basename(filePath)}`,
    );
  }
  return { filePath, sizeBytes: bytes.length, width, height };
}

export function inspectCapturedLog(logText) {
  if (typeof logText === 'string' && logText.includes(DISCONNECTED_SHELL_MARKER)) {
    throw new Error(
      `Disconnected shell guard triggered ("${DISCONNECTED_SHELL_MARKER}" found in nsh log). Mock /api/bootstrap and navigate to the changed view.`,
    );
  }
  return { ok: true };
}

export function buildIsolationPaths(tag, options = {}) {
  const safeTag = slugify(tag);
  const slotIndex =
    Number.isInteger(options.slotIndex) && options.slotIndex >= 1 ? options.slotIndex : 1;
  const worktreeDir = `${DEFAULT_SLOT_PREFIX}${slotIndex}`;
  return {
    lockDir: DEFAULT_LOCK_DIR,
    slotLockDir: `${worktreeDir}.lock`,
    worktreeDir,
    tarPath: `/tmp/cairn-qa-nsh-verify-src-${safeTag}.tar.gz`,
    shotDir: `/tmp/cairn-qa-nsh-verify-shots-${safeTag}`,
    logPath: `/tmp/cairn-qa-nsh-verify-log-${safeTag}.txt`,
    gcScriptPath: `/tmp/cairn-qa-nsh-verify-gc-${safeTag}.mjs`,
    movPath: `/tmp/cairn-qa-nsh-verify-rec-${safeTag}.mov`,
    mp4Path: `/tmp/cairn-qa-nsh-verify-rec-${safeTag}.mp4`,
    trimMp4Path: `/tmp/cairn-qa-nsh-verify-rec-${safeTag}-trim.mp4`,
    framesDir: `/tmp/cairn-qa-nsh-verify-frames-${safeTag}`,
    handshakeDir: `/tmp/cairn-qa-nsh-verify-hs-${safeTag}`,
    probePngPath: `/tmp/cairn-qa-nsh-verify-probe-${safeTag}.png`,
  };
}

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function buildLockAndWorktreePrelude({ paths, repoDirExpr }) {
  return `
REPO_DIR=${repoDirExpr}
LOCK_DIR=${shQuote(paths.lockDir)}
WORKTREE_ROOT="\${CAIRN_WORKTREE_ROOT:-$HOME/.cache/cairn-worktrees}"
mkdir -p "$WORKTREE_ROOT"
SLOT_PREFIX="$WORKTREE_ROOT/cairn-nsh-slot-"
SLOT_COUNT=${DEFAULT_SLOT_COUNT}
SLOT_LOCK_DIR="$WORKTREE_ROOT/cairn-nsh-slot-1.lock"
WORKTREE="$WORKTREE_ROOT/cairn-nsh-slot-1"
CARGO_TARGET_MAX_BYTES=${DEFAULT_CARGO_TARGET_MAX_BYTES}
SRC_TAR=${shQuote(paths.tarPath)}
GC_SCRIPT=${shQuote(paths.gcScriptPath)}
STALE_SECS=${LOCK_STALE_SECONDS}
MIN_AUTO_GC_FREE_KB=${MIN_AUTO_GC_FREE_KB}
MIN_HARD_FREE_KB=${MIN_HARD_FREE_KB}

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
command -v fnm >/dev/null 2>&1 && eval "$(fnm env --shell bash)"

free_kb_for_tmp() {
  local probe_dir="$WORKTREE_ROOT"
  [[ -d "$probe_dir" ]] || probe_dir="/tmp"
  df -k "$probe_dir" 2>/dev/null | awk 'NR==2 {print $4}'
}

ensure_disk_headroom() {
  local avail_kb
  avail_kb=$(free_kb_for_tmp || echo 0)
  [[ -z "$avail_kb" ]] && avail_kb=0
  if (( avail_kb < MIN_AUTO_GC_FREE_KB )); then
    echo "[macmini-nsh-verify] Low disk space (\${avail_kb} KB free < \${MIN_AUTO_GC_FREE_KB} KB); running auto GC" >&2
    for p in /tmp/cairn-qa-nsh-verify-*; do
      [[ -e "$p" ]] || continue
      if [[ "$p" == "$LOCK_DIR" || "$p" == "$WORKTREE" || "$p" == "$SRC_TAR" || "$p" == "$NSH_LOG" || "$p" == "\${GC_SCRIPT:-}" ]]; then
        continue
      fi
      if [[ -n "\${SHOT_DIR:-}" && "$p" == "$SHOT_DIR" ]]; then continue; fi
      if [[ -n "\${REMOTE_MP4:-}" && "$p" == "$REMOTE_MP4" ]]; then continue; fi
      if [[ -n "\${REMOTE_MOV:-}" && "$p" == "$REMOTE_MOV" ]]; then continue; fi
      if [[ -n "\${REMOTE_FRAMES:-}" && "$p" == "$REMOTE_FRAMES" ]]; then continue; fi
      if [[ -n "\${PROBE_PNG:-}" && "$p" == "$PROBE_PNG" ]]; then continue; fi
      if [[ -n "$(find "$p" -maxdepth 0 -mmin +30 2>/dev/null)" ]]; then
        if [[ -d "$p" ]]; then
          git -C "$REPO_DIR" worktree remove --force "$p" >/dev/null 2>&1 || true
        fi
        rm -rf "$p"
      fi
    done
    git -C "$REPO_DIR" worktree prune >/dev/null 2>&1 || true
    git -C "$REPO_DIR" fetch origin main --quiet >/dev/null 2>&1 || true
    local gc_bin=""
    if [[ -s "$SRC_TAR" ]] && (tar -xOf "$SRC_TAR" scripts/ops/landing/dev-disk-gc.mjs > "$GC_SCRIPT" 2>/dev/null || tar -xOf "$SRC_TAR" ./scripts/ops/landing/dev-disk-gc.mjs > "$GC_SCRIPT" 2>/dev/null) && [[ -s "$GC_SCRIPT" ]]; then
      gc_bin="$GC_SCRIPT"
    elif [[ -f "$REPO_DIR/scripts/ops/landing/dev-disk-gc.mjs" ]]; then
      gc_bin="$REPO_DIR/scripts/ops/landing/dev-disk-gc.mjs"
    else
      rm -f "$GC_SCRIPT"
    fi
    if [[ -n "$gc_bin" ]]; then
      node "$gc_bin" --apply --cargo-only --repo-root "$REPO_DIR" --max-cargo-bytes "$CARGO_TARGET_MAX_BYTES" >&2 || true
      if [[ -d "$HOME/.cargo/cairn-nsh-build" ]]; then
        node "$gc_bin" --apply --cargo-only --build-dir "$HOME/.cargo/cairn-nsh-build" --repo-root "$REPO_DIR" --max-cargo-bytes "$CARGO_TARGET_MAX_BYTES" >&2 || true
      fi
      avail_kb=$(free_kb_for_tmp || echo 0)
      [[ -z "$avail_kb" ]] && avail_kb=0
      if (( avail_kb < MIN_AUTO_GC_FREE_KB )); then
        node "$gc_bin" --apply --repo-root "$REPO_DIR" --max-cargo-bytes "$CARGO_TARGET_MAX_BYTES" >&2 || true
      fi
    fi
    rm -f "$GC_SCRIPT"
    avail_kb=$(free_kb_for_tmp || echo 0)
    [[ -z "$avail_kb" ]] && avail_kb=0
  fi
  if (( avail_kb < MIN_HARD_FREE_KB )); then
    echo "[macmini-nsh-verify] ERROR: insufficient disk space on host (\${avail_kb} KB available, require >= \${MIN_HARD_FREE_KB} KB)" >&2
    exit 28
  fi
}

configure_cargo_cache() {
  export CARGO_TARGET_DIR="\${CARGO_TARGET_DIR:-$HOME/.cache/cairn-cargo-target}"
  mkdir -p "$CARGO_TARGET_DIR"
  if command -v sccache >/dev/null 2>&1; then
    export SCCACHE_CACHE_SIZE="\${SCCACHE_CACHE_SIZE:-${DEFAULT_SCCACHE_CACHE_SIZE}}"
    export RUSTC_WRAPPER="\${RUSTC_WRAPPER:-$(command -v sccache)}"
  fi
}

acquire_slot() {
  local idx candidate lock_dir now mtime age
  local waited=0
  while true; do
    for (( idx=1; idx<=SLOT_COUNT; idx++ )); do
      candidate="\${SLOT_PREFIX}\${idx}"
      lock_dir="\${candidate}.lock"
      if mkdir "$lock_dir" 2>/dev/null; then
        WORKTREE="$candidate"
        SLOT_LOCK_DIR="$lock_dir"
        echo "$$" > "$SLOT_LOCK_DIR/pid"
        date -u +%Y-%m-%dT%H:%M:%SZ > "$SLOT_LOCK_DIR/created"
        return 0
      fi
      if [[ -d "$lock_dir" ]]; then
        now=$(date +%s)
        mtime=$(stat -f %m "$lock_dir" 2>/dev/null || echo "$now")
        age=$((now - mtime))
        if (( age >= STALE_SECS )); then
          rm -rf "$lock_dir"
        fi
      fi
    done
    if (( waited >= 300 )); then
      echo "[macmini-nsh-verify] Timed out waiting for verify slot" >&2
      exit 75
    fi
    sleep 5
    waited=$((waited + 5))
  done
}

acquire_lock() {
  local waited=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    if [[ -d "$LOCK_DIR" ]]; then
      local now mtime age
      now=$(date +%s)
      mtime=$(stat -f %m "$LOCK_DIR" 2>/dev/null || echo "$now")
      age=$((now - mtime))
      if (( age >= STALE_SECS )); then
        echo "[macmini-nsh-verify] Reclaiming stale lock (age=\${age}s)" >&2
        rm -rf "$LOCK_DIR"
        continue
      fi
    fi
    if (( waited >= 300 )); then
      echo "[macmini-nsh-verify] Timed out waiting for lock $LOCK_DIR" >&2
      exit 75
    fi
    sleep 5
    waited=$((waited + 5))
  done
  echo "$$" > "$LOCK_DIR/pid"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$LOCK_DIR/created"
}

prepare_worktree_from_tar() {
  if [[ ! -d "$REPO_DIR/.git" ]]; then
    echo "[macmini-nsh-verify] Missing git repository at $REPO_DIR" >&2
    exit 1
  fi
  if [[ ! -s "$SRC_TAR" ]]; then
    echo "[macmini-nsh-verify] Missing source archive at $SRC_TAR" >&2
    exit 1
  fi
  git -C "$REPO_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || true
  rm -rf "$WORKTREE"
  git -C "$REPO_DIR" worktree prune >/dev/null 2>&1 || true
  git -C "$REPO_DIR" worktree add --detach "$WORKTREE" HEAD --quiet
  find "$WORKTREE" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} +
  tar -xzf "$SRC_TAR" -C "$WORKTREE"
  rm -f "$SRC_TAR"
  (cd "$WORKTREE" && pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --silent)
}

ensure_pinned_nsh() {
  local installer="$WORKTREE/scripts/testing/install-nsh.mjs"
  if [[ ! -f "$installer" ]]; then
    return 0
  fi
  local want_tag
  want_tag=$(sed -n "s/^const VERSION = '\\(v[^']*\\)';$/\\1/p" "$installer" | head -n 1 || true)
  if [[ -z "$want_tag" ]]; then
    echo "[macmini-nsh-verify] WARNING: could not parse pinned nsh version from $installer" >&2
    return 0
  fi
  local want_ver="\${want_tag#v}"
  local current_ver=""
  if command -v nsh >/dev/null 2>&1; then
    current_ver=$(nsh --version 2>/dev/null | head -n 1 || true)
  fi
  if [[ "$current_ver" == "nsh \${want_ver}" || "$current_ver" == "nsh \${want_ver} "* ]]; then
    echo "[macmini-nsh-verify] using active $current_ver" >&2
    return 0
  fi
  local cache_root="\${CAIRN_NSH_CLI_CACHE_DIR:-$HOME/.cache/cairn-nsh-cli}"
  local cache_dir="$cache_root/$want_tag"
  local bin_dir="$cache_dir/nsh/bin"
  if [[ ! -x "$bin_dir/nsh" ]]; then
    mkdir -p "$cache_root"
    local tmp_dir
    tmp_dir=$(mktemp -d "$cache_root/.tmp-\${want_tag}.XXXXXX")
    echo "[macmini-nsh-verify] installing isolated nsh $want_tag into $cache_dir" >&2
    if ! node "$installer" --dest "$tmp_dir" >&2; then
      rm -rf "$tmp_dir"
      exit 1
    fi
    if [[ -x "$cache_dir/nsh/bin/nsh" ]]; then
      rm -rf "$tmp_dir"
    elif ! mv "$tmp_dir" "$cache_dir"; then
      rm -rf "$tmp_dir"
      if [[ ! -x "$bin_dir/nsh" ]]; then
        echo "[macmini-nsh-verify] ERROR: failed to install isolated nsh $want_tag at $bin_dir/nsh" >&2
        exit 1
      fi
    fi
  fi
  export PATH="$bin_dir:$PATH"
  echo "[macmini-nsh-verify] using isolated $(nsh --version 2>/dev/null | head -n 1 || echo "$want_tag")" >&2
}
`.trim();
}

export function buildRemoteScreenshotScript({
  tag,
  testRelpath,
  repoDirExpr = DEFAULT_REMOTE_REPO_DIR,
}) {
  const safeRel = validateTestRelpath(testRelpath);
  const paths = buildIsolationPaths(tag);
  return `#!/usr/bin/env bash
set -euo pipefail
SHOT_DIR=${shQuote(paths.shotDir)}
NSH_LOG=${shQuote(paths.logPath)}
TEST_REL=${shQuote(safeRel)}

${buildLockAndWorktreePrelude({ paths, repoDirExpr })}

cleanup() {
  local ec=$?
  rm -f "$SRC_TAR" "$NSH_LOG" "\${GC_SCRIPT:-}"
  if [[ -d "$WORKTREE" ]]; then
    git -C "$REPO_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"
    git -C "$REPO_DIR" worktree prune >/dev/null 2>&1 || true
  fi
  rm -rf "$SLOT_LOCK_DIR" "$LOCK_DIR"
  exit $ec
}

acquire_lock
acquire_slot
trap cleanup EXIT INT TERM
configure_cargo_cache
ensure_disk_headroom
rm -rf "$SHOT_DIR"
mkdir -p "$SHOT_DIR"
prepare_worktree_from_tar
ensure_pinned_nsh

cd "$WORKTREE/apps/nsh"
mkdir -p dist/nsh-screenshots
CAIRN_NSH_NATIVE=1 CAIRN_SHOT_DIR="$SHOT_DIR" NSH_SHOT_DIR="$SHOT_DIR" nsh test --target macos "$TEST_REL" </dev/null 2>&1 | tee "$NSH_LOG"

if grep -q ${shQuote(DISCONNECTED_SHELL_MARKER)} "$NSH_LOG"; then
  echo "[macmini-nsh-verify] ERROR: DISCONNECTED_SHELL_GUARD triggered" >&2
  exit 1
fi

if [[ -d "$WORKTREE/apps/nsh/dist/nsh-screenshots" ]]; then
  find "$WORKTREE/apps/nsh/dist/nsh-screenshots" -maxdepth 2 -type f \\( -name '*.png' -o -name '*.json' \\) -exec cp -f {} "$SHOT_DIR/" \\; 2>/dev/null || true
fi

PNG_COUNT=$(find "$SHOT_DIR" -maxdepth 1 -type f -name '*.png' | wc -l | tr -d ' ')
if (( PNG_COUNT < 1 )); then
  echo "[macmini-nsh-verify] ERROR: no PNG screenshots produced by $TEST_REL" >&2
  exit 1
fi
`;
}

export function buildRemoteRecordScript({
  tag,
  testRelpath,
  durationSec = DEFAULT_RECORD_DURATION_SEC,
  stepHoldMs = DEFAULT_STEP_HOLD_MS,
  phase = 'single',
  allowStaticVideo = false,
  allowShortVideo = false,
  allowTestFailure = false,
  repoDirExpr = DEFAULT_REMOTE_REPO_DIR,
}) {
  const safeRel = validateTestRelpath(testRelpath);
  const validDuration = validateDuration(durationSec);
  const safePhase = phase === 'before' || phase === 'after' ? phase : 'single';
  const safeHold =
    Number.isInteger(stepHoldMs) && stepHoldMs >= 0 ? stepHoldMs : DEFAULT_STEP_HOLD_MS;
  const paths = buildIsolationPaths(tag);
  return `#!/usr/bin/env bash
set -euo pipefail
TEST_REL=${shQuote(safeRel)}
DURATION_SEC=${validDuration}
CAPTURE_PHASE=${shQuote(safePhase)}
STEP_HOLD_MS=${safeHold}
ALLOW_STATIC_VIDEO=${allowStaticVideo ? '1' : '0'}
ALLOW_SHORT_VIDEO=${allowShortVideo ? '1' : '0'}
ALLOW_TEST_FAILURE=${allowTestFailure ? '1' : '0'}
SHOT_DIR="$HOME/.cache/cairn-qa-handshake/${slugify(tag)}/shots"
HANDSHAKE_DIR="$HOME/.cache/cairn-qa-handshake/${slugify(tag)}"
NSH_LOG=${shQuote(paths.logPath)}
REMOTE_MP4=${shQuote(paths.mp4Path)}
REMOTE_FRAMES=${shQuote(paths.framesDir)}
SCK_BIN="/tmp/cairn-qa-sck-record-v1"
SCK_HASH_FILE="/tmp/cairn-qa-sck-record-v1.sha256"
WIN_BIN="/tmp/cairn-qa-win-detect-v1"
WIN_HASH_FILE="/tmp/cairn-qa-win-detect-v1.sha256"
OCR_BIN="/tmp/cairn-qa-ocr-check"
SC_PID=""
TEST_PID=""

${buildLockAndWorktreePrelude({ paths, repoDirExpr })}

collect_subtree_pids() {
  local root_pid="$1"
  local queue=("$root_pid")
  local seen="$root_pid"
  while (( \${#queue[@]} > 0 )); do
    local pid="\${queue[0]}"
    queue=("\${queue[@]:1}")
    local children
    children=$(pgrep -P "$pid" 2>/dev/null || true)
    for child in $children; do
      if [[ ",\${seen}," != *",\${child},"* ]]; then
        seen="\${seen},\${child}"
        queue+=("$child")
      fi
    done
  done
  echo "$seen"
}

detect_nsh_window() {
  local pid_csv="$1"
  "$WIN_BIN" "$pid_csv"
}

cleanup() {
  local ec=$?
  if [[ -n "$SC_PID" ]] && kill -0 "$SC_PID" 2>/dev/null; then
    kill -INT "$SC_PID" 2>/dev/null || true
    wait "$SC_PID" 2>/dev/null || true
  fi
  if [[ -n "$TEST_PID" ]] && kill -0 "$TEST_PID" 2>/dev/null; then
    kill "$TEST_PID" 2>/dev/null || true
    wait "$TEST_PID" 2>/dev/null || true
  fi
  rm -rf "$SRC_TAR" "$NSH_LOG" "$HANDSHAKE_DIR" "\${GC_SCRIPT:-}"
  if [[ -d "$WORKTREE" ]]; then
    git -C "$REPO_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"
    git -C "$REPO_DIR" worktree prune >/dev/null 2>&1 || true
  fi
  rm -rf "$SLOT_LOCK_DIR" "$LOCK_DIR"
  exit $ec
}

acquire_lock
acquire_slot
trap cleanup EXIT INT TERM
configure_cargo_cache
ensure_disk_headroom
rm -rf "$REMOTE_MP4" "$REMOTE_FRAMES" "$SHOT_DIR" "$NSH_LOG"
mkdir -p "$REMOTE_FRAMES" "$SHOT_DIR"
prepare_worktree_from_tar
ensure_pinned_nsh
rm -rf "$HANDSHAKE_DIR"
mkdir -p "$HANDSHAKE_DIR" "$SHOT_DIR"
cat > "$WORKTREE/apps/nsh/test/capture-handshake-config.ts" <<HS_CFG
export interface BundledCaptureHandshakeConfig {
  handshakeDir: string;
  phase: "before" | "after" | "single";
  shotDir: string;
  stepHoldMs: number;
  nativeRequired: boolean;
}

export const CAPTURE_HANDSHAKE_CONFIG: BundledCaptureHandshakeConfig | null = {
  handshakeDir: "$HANDSHAKE_DIR",
  phase: "$CAPTURE_PHASE",
  shotDir: "$SHOT_DIR",
  stepHoldMs: $STEP_HOLD_MS,
  nativeRequired: true,
};
HS_CFG

ensure_sck_recorder() {
  local src="/tmp/cairn-qa-sck-record-v1.swift"
  cat > "$src" <<'SCK_SWIFT'
${buildSwiftSckRecorderSource()}
SCK_SWIFT
  local want_hash
  want_hash=$(shasum -a 256 "$src" | awk '{print $1}')
  local have_hash=""
  [[ -f "$SCK_HASH_FILE" ]] && have_hash=$(cat "$SCK_HASH_FILE" 2>/dev/null || true)
  if [[ ! -x "$SCK_BIN" || "$want_hash" != "$have_hash" ]]; then
    swiftc -O "$src" -o "$SCK_BIN"
    printf '%s' "$want_hash" > "$SCK_HASH_FILE"
  fi
  rm -f "$src"
}
ensure_sck_recorder

ensure_win_detector() {
  local src="/tmp/cairn-qa-win-detect-v1.swift"
  cat > "$src" <<'WIN_SWIFT'
${buildSwiftUnionWindowDetectorSource()}
WIN_SWIFT
  local want_hash
  want_hash=$(shasum -a 256 "$src" | awk '{print $1}')
  local have_hash=""
  [[ -f "$WIN_HASH_FILE" ]] && have_hash=$(cat "$WIN_HASH_FILE" 2>/dev/null || true)
  if [[ ! -x "$WIN_BIN" || "$want_hash" != "$have_hash" ]]; then
    swiftc -O "$src" -o "$WIN_BIN"
    printf '%s' "$want_hash" > "$WIN_HASH_FILE"
  fi
  rm -f "$src"
}
ensure_win_detector

cd "$WORKTREE/apps/nsh"
mkdir -p dist/nsh-screenshots
IS_RUN_ENTRY=0
if [[ "$TEST_REL" == *-entry.tsx || "$TEST_REL" == *entry.tsx ]]; then
  IS_RUN_ENTRY=1
  CAIRN_NSH_NATIVE=1 CAIRN_SHOT_DIR="$SHOT_DIR" NSH_SHOT_DIR="$SHOT_DIR" CAIRN_CAPTURE_PHASE="$CAPTURE_PHASE" CAIRN_RECORD_STEP_HOLD_MS="$STEP_HOLD_MS" CAIRN_CAPTURE_HANDSHAKE_DIR="$HANDSHAKE_DIR" nsh run --target macos --display 1 "$TEST_REL" </dev/null >"$NSH_LOG" 2>&1 &
  TEST_PID=$!
else
  CAIRN_NSH_NATIVE=1 CAIRN_SHOT_DIR="$SHOT_DIR" NSH_SHOT_DIR="$SHOT_DIR" CAIRN_CAPTURE_PHASE="$CAPTURE_PHASE" CAIRN_RECORD_STEP_HOLD_MS="$STEP_HOLD_MS" CAIRN_CAPTURE_HANDSHAKE_DIR="$HANDSHAKE_DIR" nsh test --target macos --display 1 --foreground "$TEST_REL" </dev/null >"$NSH_LOG" 2>&1 &
  TEST_PID=$!
fi

WIN_LINE=""
POLL_START=$(date +%s)
HOST_BUILT_AT=0
while kill -0 "$TEST_PID" 2>/dev/null; do
  PID_CSV=$(collect_subtree_pids "$TEST_PID")
  if [[ -f "$HANDSHAKE_DIR/window-ready.json" ]]; then
    HS_PID=$(sed -n 's/.*"pid":[[:space:]]*\\([0-9]*\\).*/\\1/p' "$HANDSHAKE_DIR/window-ready.json" | head -n 1 || true)
    if [[ -n "$HS_PID" && ",\${PID_CSV}," != *",\${HS_PID},"* ]]; then
      PID_CSV="\${PID_CSV},\${HS_PID}"
    fi
  fi
  if WIN_LINE=$(detect_nsh_window "$PID_CSV" 2>/dev/null); then
    break
  fi
  NOW_TS=$(date +%s)
  if (( HOST_BUILT_AT == 0 )) && [[ -f "$NSH_LOG" ]] && grep -q "Built the development host" "$NSH_LOG" 2>/dev/null; then
    HOST_BUILT_AT=$NOW_TS
  fi
  if (( HOST_BUILT_AT > 0 && NOW_TS - HOST_BUILT_AT >= ${RECORD_WINDOW_DETECT_TIMEOUT_SECONDS} )); then
    break
  fi
  if (( HOST_BUILT_AT == 0 && NOW_TS - POLL_START >= ${RECORD_COMPILE_TIMEOUT_SECONDS} )); then
    break
  fi
  sleep 0.1
done

if [[ -z "$WIN_LINE" ]]; then
  if (( HOST_BUILT_AT == 0 )); then
    echo "[macmini-nsh-verify] ERROR: no nsh test window detected; refusing to record empty desktop (host build did not finish within ${RECORD_COMPILE_TIMEOUT_SECONDS}s or exited early)" >&2
  else
    echo "[macmini-nsh-verify] ERROR: no nsh test window detected; refusing to record empty desktop (no window within ${RECORD_WINDOW_DETECT_TIMEOUT_SECONDS}s after host build)" >&2
  fi
  [[ -f "$NSH_LOG" ]] && cat "$NSH_LOG" >&2 || true
  exit 1
fi

WIN_RECT="\${WIN_LINE%%|*}"
WIN_WID=$(printf '%s' "$WIN_LINE" | sed -n 's/.*|wid=\\([0-9]*\\).*/\\1/p')
WIN_PID=$(printf '%s' "$WIN_LINE" | sed -n 's/.*|pid=\\([0-9]*\\).*/\\1/p')
echo "[macmini-nsh-verify] locked window: $WIN_LINE" >&2

if [[ ! -x "$OCR_BIN" ]]; then
  cat > /tmp/cairn-qa-ocr-check.swift <<'OCRSWIFT'
import Foundation
import ImageIO
import Vision
var allText: [String] = []
for path in CommandLine.arguments.dropFirst() {
  let url = URL(fileURLWithPath: path)
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
        let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { exit(2) }
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .fast
  req.usesLanguageCorrection = false
  try VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
  allText.append((req.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " "))
}
print(allText.joined(separator: "\\n"))
OCRSWIFT
  swiftc -O /tmp/cairn-qa-ocr-check.swift -o "$OCR_BIN"
  rm -f /tmp/cairn-qa-ocr-check.swift
fi

HANDSHAKE_READY=0
READY_START=$(date +%s)
while kill -0 "$TEST_PID" 2>/dev/null; do
  if [[ -f "$HANDSHAKE_DIR/window-ready.json" ]]; then
    HANDSHAKE_READY=1
    break
  fi
  if (( IS_RUN_ENTRY == 1 )); then
    sleep 1.0
    break
  fi
  if (( $(date +%s) - READY_START >= 40 )); then
    echo "[macmini-nsh-verify] ERROR: timed out waiting for window-ready.json" >&2
    exit 1
  fi
  sleep 0.1
done

PID_CSV=$(collect_subtree_pids "$TEST_PID")
if [[ -f "$HANDSHAKE_DIR/window-ready.json" ]]; then
  HS_PID=$(sed -n 's/.*"pid":[[:space:]]*\\([0-9]*\\).*/\\1/p' "$HANDSHAKE_DIR/window-ready.json" | head -n 1 || true)
  if [[ -n "$HS_PID" && ",\${PID_CSV}," != *",\${HS_PID},"* ]]; then
    PID_CSV="\${PID_CSV},\${HS_PID}"
  fi
fi
if [[ -n "$WIN_PID" && ",\${PID_CSV}," != *",\${WIN_PID},"* ]]; then
  PID_CSV="\${PID_CSV},\${WIN_PID}"
fi
if REFRESHED_WIN=$(detect_nsh_window "$PID_CSV" 2>/dev/null); then
  WIN_RECT="\${REFRESHED_WIN%%|*}"
  NEW_WID=$(printf '%s' "$REFRESHED_WIN" | sed -n 's/.*|wid=\\([0-9]*\\).*/\\1/p')
  [[ -n "$NEW_WID" ]] && WIN_WID="$NEW_WID"
fi

if ! kill -0 "$TEST_PID" 2>/dev/null; then
  echo "[macmini-nsh-verify] ERROR: nsh process exited before ScreenCaptureKit started (HANDSHAKE_READY=$HANDSHAKE_READY)" >&2
  [[ -f "$NSH_LOG" ]] && tail -n 80 "$NSH_LOG" >&2 || true
  exit 1
fi

"$SCK_BIN" "$PID_CSV" "$WIN_RECT" "$DURATION_SEC" "$REMOTE_MP4" "$HANDSHAKE_DIR" "$TEST_PID" "\${WIN_WID:-0}" &
SC_PID=$!

TEST_EXIT=0
if (( IS_RUN_ENTRY == 1 )); then
  wait "$SC_PID" || true
  SC_PID=""
  if kill -0 "$TEST_PID" 2>/dev/null; then
    kill "$TEST_PID" 2>/dev/null || true
    wait "$TEST_PID" 2>/dev/null || true
  fi
  TEST_PID=""
else
  wait "$SC_PID" || true
  SC_PID=""
  wait "$TEST_PID" || TEST_EXIT=$?
  TEST_PID=""
fi

if [[ -d "$WORKTREE/apps/nsh/dist/nsh-screenshots" ]]; then
  find "$WORKTREE/apps/nsh/dist/nsh-screenshots" -maxdepth 2 -type f \\( -name '*.png' -o -name '*.json' \\) -exec cp -f {} "$SHOT_DIR/" \\; 2>/dev/null || true
fi
mkdir -p ${shQuote(paths.shotDir)}
if [[ -d "$SHOT_DIR" ]]; then
  find "$SHOT_DIR" -maxdepth 2 -type f \\( -name '*.png' -o -name '*.json' \\) -exec cp -f {} ${shQuote(paths.shotDir)}/ \\; 2>/dev/null || true
fi

if grep -q ${shQuote(DISCONNECTED_SHELL_MARKER)} "$NSH_LOG" 2>/dev/null; then
  echo "[macmini-nsh-verify] ERROR: disconnected cairn.test shell detected" >&2
  exit 1
fi
if [[ ! -s "$REMOTE_MP4" ]]; then
  echo "[macmini-nsh-verify] ERROR: ScreenCaptureKit produced no MP4" >&2
  [[ -f "$NSH_LOG" ]] && tail -n 80 "$NSH_LOG" >&2 || true
  exit 1
fi
chmod 644 "$REMOTE_MP4"

ALLOW_SHORT_VIDEO="$ALLOW_SHORT_VIDEO" swift - "$REMOTE_MP4" "$REMOTE_FRAMES" <<'SWIFT'
import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let mp4Path = CommandLine.arguments[1]
let outDir = CommandLine.arguments[2]
let attrs = try FileManager.default.attributesOfItem(atPath: mp4Path)
let sizeBytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
let asset = AVURLAsset(url: URL(fileURLWithPath: mp4Path))
let durationSec = CMTimeGetSeconds(asset.duration)
guard let track = asset.tracks(withMediaType: .video).first else {
  fputs("no video track\\n", stderr)
  exit(1)
}
let natural = track.naturalSize.applying(track.preferredTransform)
let width = Int(abs(natural.width).rounded())
let height = Int(abs(natural.height).rounded())
let allowShort = ProcessInfo.processInfo.environment["ALLOW_SHORT_VIDEO"] == "1"
if !allowShort && sizeBytes < 61440 { fputs("video too small: \\(sizeBytes) bytes\\n", stderr); exit(1) }
if !allowShort && !(durationSec >= 3.0) { fputs("video duration too short: \\(durationSec)s\\n", stderr); exit(1) }
if width < 640 || height < 400 { fputs("video resolution too small: \\(width)x\\(height)\\n", stderr); exit(1) }

let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = .zero
gen.requestedTimeToleranceAfter = CMTime(seconds: 0.25, preferredTimescale: 600)
let probes: [(Double, String)] = [
  (durationSec * 0.1, "frame-1.png"),
  (durationSec * 0.35, "frame-2.png"),
  (durationSec * 0.65, "frame-3.png"),
  (durationSec * 0.9, "frame-4.png"),
]
for (rawT, fname) in probes {
  let t = max(0.05, min(durationSec - 0.05, rawT))
  let cg = try gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: nil)
  let destUrl = URL(fileURLWithPath: "\\(outDir)/\\(fname)")
  guard let dest = CGImageDestinationCreateWithURL(destUrl as CFURL, UTType.png.identifier as CFString, 1, nil) else { exit(1) }
  CGImageDestinationAddImage(dest, cg, nil)
  guard CGImageDestinationFinalize(dest) else { exit(1) }
}
SWIFT

${buildSwiftFlickerProbeScript()}

for f in "$REMOTE_FRAMES"/frame-1.png "$REMOTE_FRAMES"/frame-2.png "$REMOTE_FRAMES"/frame-3.png "$REMOTE_FRAMES"/frame-4.png; do
  if [[ -f "$f" ]]; then
    FTEXT=$("$OCR_BIN" "$f" 2>/dev/null || true)
    if printf '%s' "$FTEXT" | grep -Eqi 'DevServer.{0,20}disconnected|reconnecting|连不上'; then
      echo "[macmini-nsh-verify] ERROR: disconnected frame detected ($(basename "$f"))" >&2
      exit 1
    fi
  fi
done

UNIQUE_HASHES=$(shasum -a 256 "$REMOTE_FRAMES"/frame-1.png "$REMOTE_FRAMES"/frame-2.png "$REMOTE_FRAMES"/frame-3.png "$REMOTE_FRAMES"/frame-4.png | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
if [[ "$ALLOW_STATIC_VIDEO" != "1" && "$UNIQUE_HASHES" -le 1 ]]; then
  echo "[macmini-nsh-verify] ERROR: all 4 keyframes are identical (static or frozen recording)" >&2
  exit 1
fi
if [[ "$ALLOW_TEST_FAILURE" == "1" ]]; then
  exit 0
fi
exit "$TEST_EXIT"
`;
}

export function createSourceArchive(repoRoot, ref, archivePath, overlayPaths = []) {
  if (ref !== null) {
    if (!overlayPaths || overlayPaths.length === 0) {
      execFileSync('git', ['archive', '--format=tar.gz', '-o', archivePath, ref], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      return;
    }
    const stageDir = mkdtempSync(join(tmpdir(), 'cairn-archive-overlay-'));
    try {
      const baseTar = join(stageDir, 'base.tar');
      execFileSync('git', ['archive', '--format=tar', '-o', baseTar, ref], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const extractDir = join(stageDir, 'tree');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xf', baseTar, '-C', extractDir], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      for (const rel of overlayPaths) {
        const src = join(repoRoot, rel);
        if (!existsSync(src)) continue;
        const dst = join(extractDir, rel);
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(src, dst);
      }
      execFileSync('tar', ['-czf', archivePath, '-C', extractDir, '.'], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      return;
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = listed.split('\0').filter((rel) => rel !== '' && existsSync(join(repoRoot, rel)));
  if (files.length === 0) {
    throw new Error('No workspace files found to archive');
  }
  const listPath = `${archivePath}.list`;
  writeFileSync(listPath, `${files.join('\0')}\0`);
  try {
    execFileSync('tar', ['--null', '-T', listPath, '-czf', archivePath], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  } finally {
    rmSync(listPath, { force: true });
  }
}

function runCommandOrThrow(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
  });
  if (res.status !== 0) {
    const detail = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim();
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status ?? 1}):\n${detail}`);
  }
  return res;
}

function transferAndRunRemoteScript({ localMode, host, sshOpts, localArchive, paths, script }) {
  if (localMode) {
    copyFileSync(localArchive, paths.tarPath);
    const res = runCommandOrThrow('bash', ['-s'], { input: script });
    return `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  }
  runCommandOrThrow('scp', [...sshOpts, localArchive, `${host}:${paths.tarPath}`]);
  const res = runCommandOrThrow('ssh', [...sshOpts, host, 'bash -s'], { input: script });
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
}

function pullRecordArtifacts({ localMode, host, sshOpts, paths, destDir }) {
  mkdirSync(destDir, { recursive: true });
  const outMp4 = join(destDir, 'recording.mp4');
  const outFramesDir = join(destDir, 'frames');
  mkdirSync(outFramesDir, { recursive: true });
  if (localMode) {
    if (existsSync(paths.shotDir)) {
      cpSync(paths.shotDir, destDir, { recursive: true, force: true });
      rmSync(paths.shotDir, { recursive: true, force: true });
    }
    copyFileSync(paths.mp4Path, outMp4);
    cpSync(paths.framesDir, outFramesDir, { recursive: true, force: true });
    rmSync(paths.mp4Path, { force: true });
    rmSync(paths.framesDir, { recursive: true, force: true });
  } else {
    spawnSync('scp', [...sshOpts, '-r', `${host}:${paths.shotDir}/.`, `${destDir}/`], {
      stdio: 'ignore',
    });
    runCommandOrThrow('scp', [...sshOpts, `${host}:${paths.mp4Path}`, outMp4]);
    runCommandOrThrow('scp', [
      ...sshOpts,
      '-r',
      `${host}:${paths.framesDir}/.`,
      `${outFramesDir}/`,
    ]);
    spawnSync(
      'ssh',
      [
        ...sshOpts,
        host,
        `rm -rf ${shQuote(paths.mp4Path)} ${shQuote(paths.framesDir)} ${shQuote(paths.shotDir)}`,
      ],
      { stdio: 'ignore' },
    );
  }
  let flicker = null;
  const rawPath = join(outFramesDir, 'flicker-probe.raw');
  const metaPath = join(outFramesDir, 'flicker-probe.json');
  if (existsSync(rawPath) && existsSync(metaPath)) {
    flicker = runFlickerProbeAnalysis(rawPath, metaPath);
  }
  return { outMp4, outFramesDir, flicker };
}

function runCompare(options, { repoRoot, localMode, repoDirExpr, sshOpts }) {
  const baseTag = `compare-before-${slugify(basename(options.testRelpath))}-${process.pid}-${Date.now().toString(36)}`;
  const afterTag = `compare-after-${slugify(basename(options.testRelpath))}-${process.pid}-${Date.now().toString(36)}`;
  const beforeOutDir = join(options.outDir, 'before');
  const afterOutDir = join(options.outDir, 'after');
  const localTmp = mkdtempSync(join(tmpdir(), 'cairn-macmini-compare-'));
  const overlayPaths = [
    `apps/nsh/${options.testRelpath}`,
    'apps/nsh/test/capture-handshake-config.ts',
    'apps/nsh/test/capture-steps.ts',
    'apps/nsh/test/open-app.ts',
  ];
  mkdirSync(options.outDir, { recursive: true });
  mkdirSync(beforeOutDir, { recursive: true });
  mkdirSync(afterOutDir, { recursive: true });

  let beforeFlicker = null;
  try {
    if (!options.newSurface) {
      const beforeArchive = join(localTmp, 'before.tar.gz');
      const beforePaths = buildIsolationPaths(baseTag);
      const beforeScript = buildRemoteRecordScript({
        tag: baseTag,
        testRelpath: options.testRelpath,
        durationSec: options.durationSec,
        stepHoldMs: options.stepHoldMs,
        phase: 'before',
        allowStaticVideo: true,
        allowShortVideo: options.allowShortVideo,
        allowTestFailure: true,
        repoDirExpr,
      });
      createSourceArchive(repoRoot, options.baseRef, beforeArchive, overlayPaths);
      const beforeOut = transferAndRunRemoteScript({
        localMode,
        host: options.host,
        sshOpts,
        localArchive: beforeArchive,
        paths: beforePaths,
        script: beforeScript,
      });
      inspectCapturedLog(beforeOut);
      beforeFlicker = pullRecordArtifacts({
        localMode,
        host: options.host,
        sshOpts,
        paths: beforePaths,
        destDir: beforeOutDir,
      }).flicker;
      if (localMode) rmSync(beforePaths.tarPath, { force: true });
    }

    const afterArchive = join(localTmp, 'after.tar.gz');
    const afterPaths = buildIsolationPaths(afterTag);
    const afterScript = buildRemoteRecordScript({
      tag: afterTag,
      testRelpath: options.testRelpath,
      durationSec: options.durationSec,
      stepHoldMs: options.stepHoldMs,
      phase: 'after',
      allowStaticVideo: options.allowStaticVideo,
      allowShortVideo: options.allowShortVideo,
      allowTestFailure: false,
      repoDirExpr,
    });
    createSourceArchive(repoRoot, options.ref, afterArchive);
    const afterOut = transferAndRunRemoteScript({
      localMode,
      host: options.host,
      sshOpts,
      localArchive: afterArchive,
      paths: afterPaths,
      script: afterScript,
    });
    inspectCapturedLog(afterOut);
    const afterArtifacts = pullRecordArtifacts({
      localMode,
      host: options.host,
      sshOpts,
      paths: afterPaths,
      destDir: afterOutDir,
    });
    if (localMode) rmSync(afterPaths.tarPath, { force: true });

    const stitchTag = `${process.pid}-${Date.now().toString(36)}`;
    const remoteBefore = `/tmp/cairn-qa-nsh-stitch-before-${stitchTag}`;
    const remoteAfter = `/tmp/cairn-qa-nsh-stitch-after-${stitchTag}`;
    const remoteOut = `/tmp/cairn-qa-nsh-stitch-out-${stitchTag}`;
    const localStitchOut = join(localTmp, 'stitch-out');
    mkdirSync(localStitchOut, { recursive: true });
    const stitchInput = buildCompareStitchShellScript({
      remoteBefore,
      remoteAfter,
      remoteOut,
      withTrap: localMode,
    });
    if (localMode) {
      cpSync(beforeOutDir, remoteBefore, { recursive: true, force: true });
      cpSync(afterOutDir, remoteAfter, { recursive: true, force: true });
      try {
        runCommandOrThrow('bash', ['-s'], { input: stitchInput });
        cpSync(remoteOut, localStitchOut, { recursive: true, force: true });
      } finally {
        rmSync(remoteBefore, { recursive: true, force: true });
        rmSync(remoteAfter, { recursive: true, force: true });
        rmSync(remoteOut, { recursive: true, force: true });
      }
    } else {
      runCommandOrThrow('ssh', [
        ...sshOpts,
        options.host,
        `rm -rf ${shQuote(remoteBefore)} ${shQuote(remoteAfter)} ${shQuote(remoteOut)} && mkdir -p ${shQuote(remoteBefore)} ${shQuote(remoteAfter)} ${shQuote(remoteOut)}`,
      ]);
      runCommandOrThrow('scp', [
        ...sshOpts,
        '-r',
        `${beforeOutDir}/.`,
        `${options.host}:${remoteBefore}/`,
      ]);
      runCommandOrThrow('scp', [
        ...sshOpts,
        '-r',
        `${afterOutDir}/.`,
        `${options.host}:${remoteAfter}/`,
      ]);
      try {
        runCommandOrThrow('ssh', [...sshOpts, options.host, 'bash -s'], { input: stitchInput });
        runCommandOrThrow('scp', [
          ...sshOpts,
          '-r',
          `${options.host}:${remoteOut}/.`,
          `${localStitchOut}/`,
        ]);
      } finally {
        spawnSync(
          'ssh',
          [
            ...sshOpts,
            options.host,
            `rm -rf ${shQuote(remoteBefore)} ${shQuote(remoteAfter)} ${shQuote(remoteOut)}`,
          ],
          { stdio: 'ignore' },
        );
      }
    }
    cpSync(localStitchOut, options.outDir, { recursive: true, force: true });
    const summaryPath = join(options.outDir, 'compare-summary.json');
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    evaluateCompareResult({
      summary,
      afterFlicker: afterArtifacts.flicker,
      allowZeroDiff: options.allowZeroDiff,
      newSurface: options.newSurface,
      allowFlicker: options.allowFlicker,
    });
    const manifest = {
      ok: true,
      mode: 'compare',
      host: localMode ? 'local-macmini' : options.host,
      baseRef: options.baseRef,
      ref: options.ref ?? 'working-tree',
      testRelpath: options.testRelpath,
      outDir: options.outDir,
      newSurface: options.newSurface,
      summary,
      beforeFlicker,
      afterFlicker: afterArtifacts.flicker,
    };
    writeFileSync(join(options.outDir, 'compare-manifest.json'), JSON.stringify(manifest, null, 2));
    const files = readdirSync(options.outDir)
      .filter(
        (name) =>
          name.startsWith('compare-') &&
          (name.endsWith('.png') || name.endsWith('.mp4') || name.endsWith('.json')),
      )
      .sort()
      .map((name) => ({
        name,
        path: join(options.outDir, name),
        sizeBytes: statSync(join(options.outDir, name)).size,
      }));
    return { ...manifest, files };
  } finally {
    rmSync(localTmp, { recursive: true, force: true });
  }
}

export function runVerify(options, env = process.env) {
  const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
  const localMode = isLocalMacMiniHost(env) && options.host === DEFAULT_SSH_HOST;
  const repoDirExpr = env.CAIRN_MACMINI_REPO_DIR
    ? shQuote(env.CAIRN_MACMINI_REPO_DIR)
    : localMode
      ? shQuote(join(homedir(), 'Code', 'cairn'))
      : DEFAULT_REMOTE_REPO_DIR;
  const sshOpts = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
  if (options.mode === 'compare') {
    return runCompare(options, { repoRoot, localMode, repoDirExpr, sshOpts });
  }
  const tag = `${options.mode}-${slugify(basename(options.testRelpath))}-${process.pid}-${Date.now().toString(36)}`;
  const paths = buildIsolationPaths(tag);
  const localTmp = mkdtempSync(join(tmpdir(), 'cairn-macmini-verify-'));
  const localArchive = join(localTmp, 'src.tar.gz');
  const script =
    options.mode === 'screenshot'
      ? buildRemoteScreenshotScript({ tag, testRelpath: options.testRelpath, repoDirExpr })
      : buildRemoteRecordScript({
          tag,
          testRelpath: options.testRelpath,
          durationSec: options.durationSec,
          stepHoldMs: options.stepHoldMs,
          allowStaticVideo: options.allowStaticVideo,
          allowShortVideo: options.allowShortVideo,
          repoDirExpr,
        });

  let capturedOutput = '';
  try {
    createSourceArchive(repoRoot, options.ref, localArchive);
    if (localMode) {
      copyFileSync(localArchive, paths.tarPath);
      const res = runCommandOrThrow('bash', ['-s'], { input: script });
      capturedOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    } else {
      runCommandOrThrow('scp', [...sshOpts, localArchive, `${options.host}:${paths.tarPath}`]);
      const res = runCommandOrThrow('ssh', [...sshOpts, options.host, 'bash -s'], {
        input: script,
      });
      capturedOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    }
    inspectCapturedLog(capturedOutput);

    mkdirSync(options.outDir, { recursive: true });
    if (options.mode === 'screenshot') {
      if (localMode) {
        cpSync(paths.shotDir, options.outDir, { recursive: true, force: true });
        rmSync(paths.shotDir, { recursive: true, force: true });
      } else {
        runCommandOrThrow('scp', [
          ...sshOpts,
          '-r',
          `${options.host}:${paths.shotDir}/.`,
          `${options.outDir}/`,
        ]);
        spawnSync('ssh', [...sshOpts, options.host, `rm -rf ${shQuote(paths.shotDir)}`], {
          stdio: 'ignore',
        });
      }
      const pngs = readdirSync(options.outDir)
        .filter((name) => name.toLowerCase().endsWith('.png'))
        .sort()
        .map((name) => validatePngFile(join(options.outDir, name)));
      if (pngs.length === 0) {
        throw new Error(`No PNG screenshots found in ${options.outDir}`);
      }
      return {
        ok: true,
        mode: 'screenshot',
        host: localMode ? 'local-macmini' : options.host,
        ref: options.ref ?? 'working-tree',
        testRelpath: options.testRelpath,
        outDir: options.outDir,
        pngCount: pngs.length,
        files: pngs.map((p) => ({
          name: basename(p.filePath),
          path: p.filePath,
          sizeBytes: p.sizeBytes,
          width: p.width,
          height: p.height,
        })),
      };
    }

    const { outMp4, outFramesDir, flicker } = pullRecordArtifacts({
      localMode,
      host: options.host,
      sshOpts,
      paths,
      destDir: options.outDir,
    });
    const frames = readdirSync(outFramesDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .sort()
      .map((name) => validatePngFile(join(outFramesDir, name)));
    if (frames.length === 0) {
      throw new Error(`No keyframe PNGs found in ${outFramesDir}`);
    }
    if (flicker && flicker.ok === false && !options.allowFlicker) {
      throw new Error(`Recording rejected by flicker/flash gate: ${flicker.reasons.join(', ')}`);
    }
    const videoSizeBytes = statSync(outMp4).size;
    return {
      ok: true,
      mode: 'record',
      host: localMode ? 'local-macmini' : options.host,
      ref: options.ref ?? 'working-tree',
      testRelpath: options.testRelpath,
      outDir: options.outDir,
      videoPath: outMp4,
      videoSizeBytes,
      flicker,
      pngCount: frames.length,
      files: [
        { name: 'recording.mp4', path: outMp4, sizeBytes: videoSizeBytes },
        ...frames.map((p) => ({
          name: `frames/${basename(p.filePath)}`,
          path: p.filePath,
          sizeBytes: p.sizeBytes,
          width: p.width,
          height: p.height,
        })),
      ],
    };
  } finally {
    rmSync(localTmp, { recursive: true, force: true });
    if (localMode) {
      rmSync(paths.tarPath, { force: true });
    }
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(usage());
      process.exit(0);
    }
    const result = runVerify(parsed);
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `[macmini-nsh-verify] PASS mode=${result.mode} host=${result.host} ref=${result.ref} out=${result.outDir} files=${result.files.length}`,
      );
      for (const file of result.files) {
        const dims = file.width ? ` ${file.width}x${file.height}` : '';
        console.log(`  - ${file.name} (${file.sizeBytes} bytes${dims})`);
      }
    }
  } catch (err) {
    console.error(`[macmini-nsh-verify] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
