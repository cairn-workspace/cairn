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
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SSH_HOST = 'macmini';
export const DEFAULT_REMOTE_REPO_DIR = '$HOME/Code/cairn';
export const DEFAULT_LOCK_DIR = '/tmp/cairn-qa-macmini-nsh.lock';
export const LOCK_STALE_SECONDS = 900;
export const MIN_AUTO_GC_FREE_KB = 10 * 1024 * 1024;
export const MIN_HARD_FREE_KB = 4 * 1024 * 1024;
export const DEFAULT_RECORD_DURATION_SEC = 12;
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
    '  node scripts/ops/verify/macmini-nsh-verify.mjs record <nsh-test-relpath> [--duration <sec>] [--ref <git-ref>] [--out <dir>] [--host <ssh-host>] [--json]',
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
  if (mode !== 'screenshot' && mode !== 'record') {
    throw new Error(`Unknown subcommand "${mode}". Expected "screenshot" or "record".`);
  }
  let testRelpath = '';
  let ref = null;
  let outDir = null;
  let host = env.CAIRN_MACMINI_HOST?.trim() || DEFAULT_SSH_HOST;
  let durationSec = DEFAULT_RECORD_DURATION_SEC;
  let json = false;
  let allowStaticVideo = env.ALLOW_STATIC_VIDEO === '1';
  let allowShortVideo = env.ALLOW_SHORT_VIDEO === '1';

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ref') {
      if (i + 1 >= argv.length) throw new Error('--ref requires a git ref value');
      ref = validateGitRef(argv[i + 1]);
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
      if (mode !== 'record') {
        throw new Error('--duration is only valid for the "record" subcommand');
      }
      if (i + 1 >= argv.length) throw new Error('--duration requires an integer value in seconds');
      durationSec = validateDuration(argv[i + 1]);
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--allow-static-video') {
      allowStaticVideo = true;
    } else if (arg === '--allow-short-video') {
      allowShortVideo = true;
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
    outDir: outDir ?? defaultOutDir(cwd, mode, testRelpath),
    host,
    durationSec,
    json,
    allowStaticVideo,
    allowShortVideo,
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

export function buildIsolationPaths(tag) {
  const safeTag = slugify(tag);
  return {
    lockDir: DEFAULT_LOCK_DIR,
    worktreeDir: `/tmp/cairn-qa-nsh-verify-${safeTag}`,
    tarPath: `/tmp/cairn-qa-nsh-verify-src-${safeTag}.tar`,
    shotDir: `/tmp/cairn-qa-nsh-verify-shots-${safeTag}`,
    logPath: `/tmp/cairn-qa-nsh-verify-log-${safeTag}.txt`,
    movPath: `/tmp/cairn-qa-nsh-verify-rec-${safeTag}.mov`,
    mp4Path: `/tmp/cairn-qa-nsh-verify-rec-${safeTag}.mp4`,
    trimMp4Path: `/tmp/cairn-qa-nsh-verify-rec-${safeTag}-trim.mp4`,
    framesDir: `/tmp/cairn-qa-nsh-verify-frames-${safeTag}`,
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
WORKTREE=${shQuote(paths.worktreeDir)}
SRC_TAR=${shQuote(paths.tarPath)}
STALE_SECS=${LOCK_STALE_SECONDS}
MIN_AUTO_GC_FREE_KB=${MIN_AUTO_GC_FREE_KB}
MIN_HARD_FREE_KB=${MIN_HARD_FREE_KB}

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
command -v fnm >/dev/null 2>&1 && eval "$(fnm env --shell bash)"

free_kb_for_tmp() {
  df -k /tmp 2>/dev/null | awk 'NR==2 {print $4}'
}

ensure_disk_headroom() {
  local avail_kb
  avail_kb=$(free_kb_for_tmp || echo 0)
  [[ -z "$avail_kb" ]] && avail_kb=0
  if (( avail_kb < MIN_AUTO_GC_FREE_KB )); then
    echo "[macmini-nsh-verify] Low disk space (\${avail_kb} KB free < \${MIN_AUTO_GC_FREE_KB} KB); running auto GC" >&2
    for p in /tmp/cairn-qa-nsh-verify-*; do
      [[ -e "$p" ]] || continue
      if [[ "$p" == "$LOCK_DIR" || "$p" == "$WORKTREE" || "$p" == "$SRC_TAR" || "$p" == "$NSH_LOG" ]]; then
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
    if [[ -f "$REPO_DIR/scripts/ops/landing/dev-disk-gc.mjs" ]]; then
      node "$REPO_DIR/scripts/ops/landing/dev-disk-gc.mjs" --apply --cargo-only --repo-root "$REPO_DIR" >&2 || true
      avail_kb=$(free_kb_for_tmp || echo 0)
      [[ -z "$avail_kb" ]] && avail_kb=0
      if (( avail_kb < MIN_AUTO_GC_FREE_KB )); then
        node "$REPO_DIR/scripts/ops/landing/dev-disk-gc.mjs" --apply --repo-root "$REPO_DIR" >&2 || true
      fi
    fi
    avail_kb=$(free_kb_for_tmp || echo 0)
    [[ -z "$avail_kb" ]] && avail_kb=0
  fi
  if (( avail_kb < MIN_HARD_FREE_KB )); then
    echo "[macmini-nsh-verify] ERROR: insufficient disk space on host (\${avail_kb} KB available, require >= \${MIN_HARD_FREE_KB} KB)" >&2
    exit 28
  fi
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
  rm -rf "$WORKTREE"
  git -C "$REPO_DIR" worktree add --detach "$WORKTREE" HEAD --quiet
  find "$WORKTREE" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} +
  tar -xf "$SRC_TAR" -C "$WORKTREE"
  rm -f "$SRC_TAR"
  (cd "$WORKTREE" && pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --silent)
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
  rm -f "$SRC_TAR" "$NSH_LOG"
  if [[ -d "$WORKTREE" ]]; then
    git -C "$REPO_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"
  fi
  rm -rf "$LOCK_DIR"
  exit $ec
}

acquire_lock
trap cleanup EXIT INT TERM
ensure_disk_headroom
rm -rf "$SHOT_DIR"
mkdir -p "$SHOT_DIR"
prepare_worktree_from_tar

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
  allowStaticVideo = false,
  allowShortVideo = false,
  repoDirExpr = DEFAULT_REMOTE_REPO_DIR,
}) {
  const safeRel = validateTestRelpath(testRelpath);
  const validDuration = validateDuration(durationSec);
  const paths = buildIsolationPaths(tag);
  return `#!/usr/bin/env bash
set -euo pipefail
TEST_REL=${shQuote(safeRel)}
DURATION_SEC=${validDuration}
ALLOW_STATIC_VIDEO=${allowStaticVideo ? '1' : '0'}
ALLOW_SHORT_VIDEO=${allowShortVideo ? '1' : '0'}
NSH_LOG=${shQuote(paths.logPath)}
REMOTE_MOV=${shQuote(paths.movPath)}
REMOTE_MP4=${shQuote(paths.mp4Path)}
REMOTE_TRIM_MP4=${shQuote(paths.trimMp4Path)}
REMOTE_FRAMES=${shQuote(paths.framesDir)}
PROBE_PNG=${shQuote(paths.probePngPath)}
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
  swift - "$pid_csv" <<'SWIFT'
import CoreGraphics
import Foundation

let pidSet = Set(
  CommandLine.arguments[1]
    .split(separator: ",")
    .compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
)
let excluded = ["Raycast", "Finder", "Dock", "Window Server", "Control Center", "Notification Center", "Safari"]
let list = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []

for w in list {
  let layer = w[kCGWindowLayer as String] as? Int ?? -1
  if layer != 0 { continue }
  let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
  if excluded.contains(where: { owner.localizedCaseInsensitiveContains($0) }) { continue }
  let ownerPid = (w[kCGWindowOwnerPID as String] as? Int) ?? -1
  if !pidSet.contains(ownerPid) { continue }
  guard let bounds = w[kCGWindowBounds as String] as? [String: Any] else { continue }
  let x = Int((bounds["X"] as? NSNumber)?.doubleValue.rounded() ?? 0)
  let y = Int((bounds["Y"] as? NSNumber)?.doubleValue.rounded() ?? 0)
  let width = Int((bounds["Width"] as? NSNumber)?.doubleValue.rounded() ?? 0)
  let height = Int((bounds["Height"] as? NSNumber)?.doubleValue.rounded() ?? 0)
  if width >= 200 && height >= 200 {
    let wid = (w[kCGWindowNumber as String] as? Int) ?? 0
    print("\\(x),\\(y),\\(width),\\(height)|wid=\\(wid)|owner=\\(owner)|pid=\\(ownerPid)")
    exit(0)
  }
}
exit(1)
SWIFT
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
  rm -f "$REMOTE_MOV" "$REMOTE_TRIM_MP4" "$PROBE_PNG" "$SRC_TAR" "$NSH_LOG"
  if [[ -d "$WORKTREE" ]]; then
    git -C "$REPO_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"
  fi
  rm -rf "$LOCK_DIR"
  exit $ec
}

acquire_lock
trap cleanup EXIT INT TERM
ensure_disk_headroom
rm -rf "$REMOTE_MOV" "$REMOTE_MP4" "$REMOTE_TRIM_MP4" "$REMOTE_FRAMES" "$PROBE_PNG" "$NSH_LOG"
mkdir -p "$REMOTE_FRAMES"
prepare_worktree_from_tar

cd "$WORKTREE/apps/nsh"
IS_RUN_ENTRY=0
if [[ "$TEST_REL" == *-entry.tsx || "$TEST_REL" == *entry.tsx ]]; then
  IS_RUN_ENTRY=1
  CAIRN_NSH_NATIVE=1 nsh run --target macos --display 1 --foreground "$TEST_REL" </dev/null >"$NSH_LOG" 2>&1 &
  TEST_PID=$!
else
  CAIRN_NSH_NATIVE=1 nsh test --target macos --display 1 --foreground "$TEST_REL" </dev/null >"$NSH_LOG" 2>&1 &
  TEST_PID=$!
fi

WIN_LINE=""
POLL_START=$(date +%s)
while kill -0 "$TEST_PID" 2>/dev/null; do
  PID_CSV=$(collect_subtree_pids "$TEST_PID")
  if WIN_LINE=$(detect_nsh_window "$PID_CSV" 2>/dev/null); then
    break
  fi
  if (( $(date +%s) - POLL_START >= 60 )); then
    break
  fi
  sleep 0.1
done

if [[ -z "$WIN_LINE" ]]; then
  echo "[macmini-nsh-verify] ERROR: no nsh test window detected; refusing to record empty desktop" >&2
  [[ -f "$NSH_LOG" ]] && cat "$NSH_LOG" >&2 || true
  exit 1
fi

WIN_RECT="\${WIN_LINE%%|*}"
WIN_PID=$(printf '%s' "$WIN_LINE" | sed -n 's/.*|pid=\\([0-9]*\\).*/\\1/p')
if [[ -n "$WIN_PID" ]]; then
  swift - "$WIN_PID" <<'ACTIVATE' || true
import AppKit
import Foundation
if let pid = Int32(CommandLine.arguments[1]),
   let app = NSRunningApplication(processIdentifier: pid) {
  app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
  usleep(200_000)
}
ACTIVATE
fi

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

READY_START=$(date +%s)
READY_OK=0
while kill -0 "$TEST_PID" 2>/dev/null; do
  rm -f "$PROBE_PNG"
  /usr/sbin/screencapture -x -R "$WIN_RECT" "$PROBE_PNG" 2>/dev/null || true
  if [[ -s "$PROBE_PNG" ]]; then
    OCR_TEXT=$("$OCR_BIN" "$PROBE_PNG" 2>/dev/null || true)
    COMPACT=$(printf '%s' "$OCR_TEXT" | tr -d '[:space:]')
    if [[ -n "$COMPACT" ]] && ! printf '%s' "$OCR_TEXT" | grep -Eqi 'DevServer|disconnected|reconnecting|连不上'; then
      READY_OK=1
      break
    fi
  fi
  if (( $(date +%s) - READY_START >= 30 )); then
    echo "[macmini-nsh-verify] ERROR: window still shows DevServer disconnected/reconnecting or empty after 30s" >&2
    exit 1
  fi
  sleep 0.25
done
rm -f "$PROBE_PNG"
if (( READY_OK == 0 )) && ! kill -0 "$TEST_PID" 2>/dev/null; then
  echo "[macmini-nsh-verify] ERROR: nsh process exited before window became ready" >&2
  exit 1
fi

/usr/sbin/screencapture -v -x -k -R "$WIN_RECT" -V "$DURATION_SEC" "$REMOTE_MOV" &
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
  elapsed_ticks=0
  max_ticks=$(( (DURATION_SEC + 30) * 5 ))
  while kill -0 "$TEST_PID" 2>/dev/null && kill -0 "$SC_PID" 2>/dev/null; do
    sleep 0.2
    elapsed_ticks=$((elapsed_ticks + 1))
    if (( elapsed_ticks >= max_ticks )); then
      break
    fi
  done
  if kill -0 "$SC_PID" 2>/dev/null; then
    sleep 0.8
    kill -INT "$SC_PID" 2>/dev/null || true
    wait "$SC_PID" 2>/dev/null || true
  else
    wait "$SC_PID" 2>/dev/null || true
  fi
  SC_PID=""
  wait "$TEST_PID" || TEST_EXIT=$?
  TEST_PID=""
fi

if grep -q ${shQuote(DISCONNECTED_SHELL_MARKER)} "$NSH_LOG" 2>/dev/null; then
  echo "[macmini-nsh-verify] ERROR: disconnected cairn.test shell detected" >&2
  exit 1
fi
if [[ ! -s "$REMOTE_MOV" ]]; then
  echo "[macmini-nsh-verify] ERROR: screencapture produced no video" >&2
  exit 1
fi

/usr/bin/avconvert --source "$REMOTE_MOV" --output "$REMOTE_MP4" --preset Preset1280x720 --replace >/dev/null
chmod 644 "$REMOTE_MP4"
rm -f "$REMOTE_MOV"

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
exit "$TEST_EXIT"
`;
}

function createSourceArchive(repoRoot, ref, archivePath) {
  if (ref !== null) {
    execFileSync('git', ['archive', '--format=tar', '-o', archivePath, ref], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    return;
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
    execFileSync('tar', ['--null', '-T', listPath, '-cf', archivePath], {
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
  const tag = `${options.mode}-${slugify(basename(options.testRelpath))}-${process.pid}-${Date.now().toString(36)}`;
  const paths = buildIsolationPaths(tag);
  const localTmp = mkdtempSync(join(tmpdir(), 'cairn-macmini-verify-'));
  const localArchive = join(localTmp, 'src.tar');
  const script =
    options.mode === 'screenshot'
      ? buildRemoteScreenshotScript({ tag, testRelpath: options.testRelpath, repoDirExpr })
      : buildRemoteRecordScript({
          tag,
          testRelpath: options.testRelpath,
          durationSec: options.durationSec,
          allowStaticVideo: options.allowStaticVideo,
          allowShortVideo: options.allowShortVideo,
          repoDirExpr,
        });

  const sshOpts = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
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

    const outMp4 = join(options.outDir, 'recording.mp4');
    const outFramesDir = join(options.outDir, 'frames');
    mkdirSync(outFramesDir, { recursive: true });
    if (localMode) {
      copyFileSync(paths.mp4Path, outMp4);
      cpSync(paths.framesDir, outFramesDir, { recursive: true, force: true });
      rmSync(paths.mp4Path, { force: true });
      rmSync(paths.framesDir, { recursive: true, force: true });
    } else {
      runCommandOrThrow('scp', [...sshOpts, `${options.host}:${paths.mp4Path}`, outMp4]);
      runCommandOrThrow('scp', [
        ...sshOpts,
        '-r',
        `${options.host}:${paths.framesDir}/.`,
        `${outFramesDir}/`,
      ]);
      spawnSync(
        'ssh',
        [...sshOpts, options.host, `rm -rf ${shQuote(paths.mp4Path)} ${shQuote(paths.framesDir)}`],
        { stdio: 'ignore' },
      );
    }
    const frames = readdirSync(outFramesDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .sort()
      .map((name) => validatePngFile(join(outFramesDir, name)));
    if (frames.length === 0) {
      throw new Error(`No keyframe PNGs found in ${outFramesDir}`);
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
