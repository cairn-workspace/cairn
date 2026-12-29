#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_HOST = process.env.CAIRN_MACMINI_HOST || 'macmini';
const DEFAULT_REMOTE_REPO = process.env.CAIRN_MACMINI_REPO || '$HOME/Code/cairn';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_PNG_BYTES = 5120;
const CLEAN_REF_RE = /^[A-Za-z0-9._/@^~-]+$/;

export function parseArgs(argv, env = process.env) {
  let mode = null;
  let testRelPath = null;
  let ref = null;
  let outDir = null;
  let host = env.CAIRN_MACMINI_HOST || DEFAULT_HOST;
  let durationSec = 12;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--ref') ref = (argv[++i] ?? '').trim();
    else if (arg === '--out') outDir = resolve(argv[++i] ?? '');
    else if (arg === '--host') host = (argv[++i] ?? '').trim();
    else if (arg === '--duration') durationSec = Number.parseInt(argv[++i] ?? '', 10);
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (mode === null) mode = arg;
    else if (testRelPath === null) testRelPath = arg;
    else throw new Error(`Unexpected positional argument: ${arg}`);
  }

  if (help) return { help: true, mode, testRelPath, ref, outDir, host, durationSec, dryRun };
  if (mode !== 'screenshot' && mode !== 'record') {
    throw new Error(`Mode must be 'screenshot' or 'record', got: ${String(mode ?? '')}`);
  }
  if (!testRelPath || testRelPath.startsWith('/') || testRelPath.includes('..')) {
    throw new Error(
      `nsh-test-relpath must be a clean relative path inside apps/nsh, got: ${String(testRelPath ?? '')}`,
    );
  }
  if (ref !== null && (ref.length === 0 || !CLEAN_REF_RE.test(ref))) {
    throw new Error(`Invalid git ref: ${ref}`);
  }
  if (!Number.isInteger(durationSec) || durationSec < 2 || durationSec > 120) {
    throw new Error(`Duration must be an integer between 2 and 120, got: ${durationSec}`);
  }
  if (!host) throw new Error('SSH host cannot be empty');

  return {
    help: false,
    mode,
    testRelPath,
    ref,
    outDir: outDir ?? resolve('/tmp', `cairn-nsh-verify-${mode}-${Date.now()}`),
    host,
    durationSec,
    dryRun,
  };
}

export function validatePngBuffer(buf, filePath = '<buffer>') {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_PNG_BYTES) {
    return {
      ok: false,
      reason: `PNG too small or corrupt (<${MIN_PNG_BYTES}B): ${filePath} (${buf?.length ?? 0}B)`,
    };
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { ok: false, reason: `Invalid PNG magic header: ${filePath}` };
  }
  if (buf.length < 24 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    return { ok: false, reason: `Missing PNG IHDR chunk: ${filePath}` };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return { ok: false, reason: `Zero-dimension PNG: ${filePath}` };
  if (width === 1440 && height === 900) {
    return { ok: false, reason: `Disallowed 1440x900 legacy web screenshot detected: ${filePath}` };
  }
  return { ok: true, width, height, bytes: buf.length };
}

export function validatePngDir(dirPath) {
  const entries = readdirSync(dirPath)
    .filter((name) => name.toLowerCase().endsWith('.png') && name !== 'contact-sheet.png')
    .sort();
  if (entries.length === 0)
    return { ok: false, files: [], reason: `No PNG files found in ${dirPath}` };
  const files = [];
  for (const name of entries) {
    const full = join(dirPath, name);
    if (!statSync(full).isFile()) continue;
    const check = validatePngBuffer(readFileSync(full), full);
    if (!check.ok) return { ok: false, files, reason: check.reason };
    files.push({ file: full, ...check });
  }
  return { ok: true, files };
}

export function buildRemoteVerifyScript({
  mode,
  runId,
  testRelPath,
  ref,
  durationSec,
  remoteRepo = DEFAULT_REMOTE_REPO,
  useLocalPatch = false,
}) {
  const worktree = `/tmp/cairn-nsh-verify-${runId}`;
  const outDir = `/tmp/cairn-nsh-verify-out-${runId}`;
  const patchFile = `/tmp/cairn-nsh-verify-${runId}.patch`;
  const checkoutCmd = ref
    ? `git -C "$REPO_DIR" fetch origin "${ref}" --quiet 2>/dev/null || git -C "$REPO_DIR" fetch origin --quiet\ngit -C "$REPO_DIR" worktree add --detach "$WORKTREE" "${ref}" --quiet 2>/dev/null || git -C "$REPO_DIR" worktree add --detach "$WORKTREE" FETCH_HEAD --quiet`
    : `git -C "$REPO_DIR" fetch origin main --quiet\ngit -C "$REPO_DIR" worktree add --detach "$WORKTREE" FETCH_HEAD --quiet`;
  const patchStep = useLocalPatch
    ? `if [ -s "${patchFile}" ]; then git -C "$WORKTREE" apply --whitespace=nowarn "${patchFile}"; fi`
    : '';
  const runCmd =
    mode === 'screenshot'
      ? `CAIRN_SHOT_DIR="$OUT_DIR" NSH_SHOT_DIR="$OUT_DIR" nsh test --target macos "${testRelPath}" </dev/null`
      : `CAIRN_SHOT_DIR="$OUT_DIR" NSH_SHOT_DIR="$OUT_DIR" CAIRN_RECORD_DURATION="${durationSec}" nsh test --target macos --display 1 --foreground "${testRelPath}" </dev/null`;
  return [
    'set -euo pipefail',
    `REPO_DIR="${remoteRepo}"`,
    'LOCK_DIR="/tmp/cairn-qa-macmini-nsh.lock"',
    `WORKTREE="${worktree}"`,
    `OUT_DIR="${outDir}"`,
    `PATCH_FILE="${patchFile}"`,
    'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"',
    'command -v fnm >/dev/null 2>&1 && eval "$(fnm env --shell bash)"',
    'waited=0',
    'while ! mkdir "$LOCK_DIR" 2>/dev/null; do',
    '  now=$(date +%s)',
    '  mtime=$(stat -f %m "$LOCK_DIR" 2>/dev/null || echo "$now")',
    '  if (( now - mtime >= 900 )); then rm -rf "$LOCK_DIR"; continue; fi',
    '  if (( waited >= 300 )); then echo "[macmini-nsh-verify] lock timeout" >&2; exit 75; fi',
    '  sleep 5; waited=$((waited + 5))',
    'done',
    'cleanup() { local ec=$?; if [ -d "$WORKTREE" ]; then git -C "$REPO_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || rm -rf "$WORKTREE"; fi; rm -rf "$LOCK_DIR" "$PATCH_FILE"; exit $ec; }',
    'trap cleanup EXIT INT TERM',
    'rm -rf "$WORKTREE" "$OUT_DIR"',
    'mkdir -p "$OUT_DIR"',
    checkoutCmd,
    patchStep,
    '(cd "$WORKTREE" && pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --silent)',
    'cd "$WORKTREE/apps/nsh"',
    'mkdir -p dist/nsh-screenshots',
    runCmd,
    'if [ -d "$WORKTREE/apps/nsh/dist/nsh-screenshots" ]; then find "$WORKTREE/apps/nsh/dist/nsh-screenshots" -maxdepth 2 -type f \\( -name "*.png" -o -name "*.mp4" -o -name "*.mov" \\) -exec cp -f {} "$OUT_DIR/" \\; 2>/dev/null || true; fi',
  ]
    .filter(Boolean)
    .join('\n');
}

export function runMacminiNshVerify(
  opts,
  {
    rootDir = DEFAULT_ROOT,
    exec = execFileSync,
    validateDir = validatePngDir,
    log = (m) => console.log(m),
  } = {},
) {
  const runId = `${opts.mode}-${Date.now()}`;
  const useLocalPatch = opts.ref === null;
  const remoteOutDir = `/tmp/cairn-nsh-verify-out-${runId}`;
  const remotePatchFile = `/tmp/cairn-nsh-verify-${runId}.patch`;
  const script = buildRemoteVerifyScript({
    mode: opts.mode,
    runId,
    testRelPath: opts.testRelPath,
    ref: opts.ref,
    durationSec: opts.durationSec,
    useLocalPatch,
  });
  if (opts.dryRun) {
    log(script);
    return { ok: true, dryRun: true, outDir: opts.outDir, script };
  }
  mkdirSync(opts.outDir, { recursive: true });
  if (useLocalPatch) {
    const patch = exec('git', ['diff', '--binary', 'origin/main'], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (patch.length > 0) {
      exec('ssh', ['-o', 'BatchMode=yes', opts.host, `cat > '${remotePatchFile}'`], {
        input: patch,
        encoding: 'utf8',
      });
    }
  }
  exec('ssh', ['-o', 'BatchMode=yes', opts.host, 'bash -s'], {
    input: script,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  exec('scp', ['-o', 'BatchMode=yes', '-r', `${opts.host}:${remoteOutDir}/.`, `${opts.outDir}/`], {
    stdio: 'inherit',
  });
  try {
    exec('ssh', ['-o', 'BatchMode=yes', opts.host, `rm -rf '${remoteOutDir}'`]);
  } catch {}
  if (opts.mode === 'screenshot') {
    const validation = validateDir(opts.outDir);
    if (!validation.ok) throw new Error(validation.reason);
    log(
      `[macmini-nsh-verify] PASS (${validation.files.length} PNG file(s) validated in ${opts.outDir})`,
    );
    return { ok: true, outDir: opts.outDir, files: validation.files };
  }
  log(`[macmini-nsh-verify] PASS (recording artifacts copied to ${opts.outDir})`);
  return { ok: true, outDir: opts.outDir };
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/testing/macmini-nsh-verify.mjs screenshot|record <test-relpath> [--ref <git-ref>] [--out <dir>] [--host <ssh-host>] [--duration <sec>] [--dry-run]',
      );
      process.exit(0);
    }
    runMacminiNshVerify(opts);
  } catch (err) {
    console.error(`[macmini-nsh-verify] ERROR: ${err.message}`);
    process.exit(1);
  }
}
