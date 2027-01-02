#!/usr/bin/env node

/**
 * Real Windows N-1 -> N update smoke test used by release workflows before
 * any latest.json manifest is published. Serves a signed local manifest and
 * candidate archive over 127.0.0.1 so tests never touch production URLs.
 *
 * Stdout is reserved for one JSON summary line; progress logs go to stderr.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs, { realpathSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_TIMEOUTS = Object.freeze({
  stageMs: 180_000,
  quitExitMs: 180_000,
  relaunchMs: 180_000,
  healthyRunMs: 15_000,
  uiaInvokeMs: 90_000,
  candidateLaunchMs: 20_000,
});

export const UPDATE_BUTTON_AUTOMATION_IDS = Object.freeze([
  'sidebar-update-btn',
  'toast-update-relaunch',
  'onboarding-update-now',
]);

export const ONBOARDING_PROGRESS_AUTOMATION_IDS = Object.freeze([
  'pairing-this-computer-btn',
  'onboard-next-btn',
]);

export const UPDATE_BUTTON_NAME_PREFIXES = Object.freeze([
  'Restart & update',
  '重启并更新',
  'Restart now',
  '立即重启',
]);

function log(message) {
  process.stderr.write(`[verify-windows-update] ${message}\n`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate,
  { timeoutMs, intervalMs = 2000, description = 'condition' },
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError ? ` (last error: ${lastError.message || lastError})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}${suffix}`);
}

export function assertPositivePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid process id: ${pid}`);
  }
  return pid;
}

export function buildGracefulCloseAttempts(pid) {
  const validPid = assertPositivePid(pid);
  const psCommand =
    `$p = Get-Process -Id ${validPid} -ErrorAction SilentlyContinue; ` +
    'if ($p -and -not $p.HasExited) { $null = $p.CloseMainWindow() }';
  return [
    {
      kind: 'close-main-window',
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCommand],
    },
    {
      kind: 'wm-close-taskkill',
      command: 'taskkill',
      // Without /F taskkill posts WM_CLOSE to top-level windows; it never terminates abruptly.
      args: ['/PID', String(validPid)],
    },
  ];
}

export function buildProcessQueryUnder(rootDir) {
  const resolved = path.resolve(rootDir).replace(/'/g, "''");
  return (
    `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ` +
    `$_.ExecutablePath.StartsWith('${resolved}', [System.StringComparison]::OrdinalIgnoreCase) } | ` +
    'Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress'
  );
}

export function buildTeardownTaskkillArgs(pid) {
  // Only for harness cleanup inside our own temporary rootDir after checks finish.
  return ['/T', '/F', '/PID', String(assertPositivePid(pid))];
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function parseWindowsProcessJson(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list
    .filter((item) => item && Number.isInteger(Number(item.ProcessId)))
    .map((item) => ({ pid: Number(item.ProcessId), exePath: String(item.ExecutablePath ?? '') }));
}

export function parseHttpRange(rangeHeader, size) {
  if (!Number.isInteger(size) || size < 0) throw new Error(`Invalid size: ${size}`);
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return { start: 0, end: Math.max(0, size - 1), partial: false };
  }
  const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const start = Number(match[1]);
  if (size === 0 || start >= size) return { invalid: true };
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start > end) return { invalid: true };
  return { start, end, partial: true };
}

export function mergeIntervals(intervals) {
  const sorted = intervals
    .filter((pair) => Array.isArray(pair) && pair[0] <= pair[1])
    .map((pair) => [pair[0], pair[1]])
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const pair of sorted) {
    const last = merged[merged.length - 1];
    if (!last || pair[0] > last[1] + 1) {
      merged.push(pair);
    } else if (pair[1] > last[1]) {
      last[1] = pair[1];
    }
  }
  return merged;
}

export function intervalsCoverFull(intervals, size) {
  if (!Number.isInteger(size) || size <= 0) return false;
  const merged = mergeIntervals(intervals);
  return merged.length === 1 && merged[0][0] === 0 && merged[0][1] === size - 1;
}

function isInsideDir(parentDir, candidate) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function rewriteUpdaterConfigForLocalManifest(config, baseUrl) {
  const normalizedBase = String(baseUrl).replace(/\/+$/, '');
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(normalizedBase)) {
    throw new Error(`Refusing non-loopback base URL for updater smoke: ${baseUrl}`);
  }
  const manifestUrl = `${normalizedBase}/latest.json`;
  return {
    ...config,
    url: manifestUrl,
    channels: {
      ...(config?.channels ?? {}),
      mirror: manifestUrl,
      stable: manifestUrl,
      'stable-mirror': manifestUrl,
      canary: manifestUrl,
      'canary-mirror': manifestUrl,
    },
  };
}

/** The first key is for the app under test; the second for a previous version that still had the
 * setting "when the window closes". */
export const QUIT_ON_CLOSE_STORAGE = {
  'cairn.release-check.quit-on-close': '1',
  'cairn.close-behavior.v1': 'quit',
};

const SMOKE_SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SMOKE_REPO_ROOT = path.resolve(SMOKE_SCRIPT_DIR, '..', '..');

export function readNshAppFolderNames(readFileImpl = (p) => fs.readFileSync(p, 'utf8')) {
  try {
    const cfg = JSON.parse(readFileImpl(path.join(SMOKE_REPO_ROOT, 'apps', 'nsh', 'nsh.json')));
    return [cfg?.id, cfg?.name].filter((v) => typeof v === 'string' && v.trim());
  } catch {
    return ['Cairn'];
  }
}

export function buildQuitOnCloseStoragePaths({ workDir, env, appFolders }) {
  if (typeof workDir !== 'string' || !workDir.trim()) {
    throw new Error('workDir is required for quit-on-close storage seed');
  }
  const workRoot = path.resolve(workDir);
  if (workRoot === path.parse(workRoot).root) {
    throw new Error('workDir must not be a filesystem root');
  }
  const profileRoots = [
    env?.APPDATA,
    env?.LOCALAPPDATA,
    env?.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming') : null,
  ].filter((r) => typeof r === 'string' && r.trim() !== '');
  const folders = [
    ...new Set(
      (appFolders ?? [])
        .map((f) => String(f ?? '').trim())
        .filter((f) => f && f !== '.' && f !== '..' && !/[\\/]/.test(f)),
    ),
  ];
  const files = [];
  const seen = new Set();
  for (const root of profileRoots) {
    for (const folder of folders) {
      const dir = path.resolve(root, folder);
      const file = path.join(dir, 'storage.json');
      if (!isInsideDir(workRoot, file)) {
        throw new Error(`Refusing storage seed path outside workDir: ${file}`);
      }
      const key = file.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        files.push(file);
      }
    }
  }
  return files;
}

export function seedQuitOnCloseStorage({ workDir, env, appFolders }) {
  // Validate every target path before writing anything so no partial writes escape workDir.
  const files = buildQuitOnCloseStoragePaths({ workDir, env, appFolders });
  for (const file of files) {
    let existing = {};
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed;
      } catch {
        existing = {};
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...existing, ...QUIT_ON_CLOSE_STORAGE }), 'utf8');
  }
  return files;
}

export function buildIsolatedChildEnv(workDir, baseEnv = process.env) {
  const profile = path.join(path.resolve(workDir), 'profile');
  const appData = path.join(profile, 'Roaming');
  const localAppData = path.join(profile, 'Local');
  const cairnData = path.join(profile, 'cairn-data');
  for (const dir of [appData, localAppData, cairnData]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    ...baseEnv,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    CAIRN_DESKTOP_DATA_DIR: cairnData,
  };
}

export async function createLocalUpdateServer({ manifestDir, archivePath }) {
  const resolvedManifestDir = path.resolve(manifestDir);
  const roots = [resolvedManifestDir, path.resolve(path.dirname(archivePath))];
  const resolvedArchive = path.resolve(archivePath);
  const archiveSize = fs.statSync(resolvedArchive).size;
  const requests = [];
  const completedIntervals = [];

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    const rel = pathname.replace(/^\/+/, '');
    if (!rel || rel.includes('\0') || rel.split('/').includes('..')) {
      res.writeHead(400).end('invalid path');
      return;
    }

    let filePath = null;
    for (const root of roots) {
      const candidate = path.resolve(root, rel);
      if (!isInsideDir(root, candidate)) continue;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        filePath = candidate;
        break;
      }
    }
    if (!filePath) {
      requests.push({ method: req.method, path: pathname, status: 404 });
      res.writeHead(404).end('not found');
      return;
    }

    const size = fs.statSync(filePath).size;
    const isArchive = filePath === resolvedArchive;
    const range = parseHttpRange(req.headers.range, size);
    if (range.invalid) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      requests.push({ method: req.method, path: pathname, status: 416 });
      return;
    }

    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': range.partial ? range.end - range.start + 1 : size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    const status = range.partial ? 206 : 200;
    res.writeHead(status, headers);
    const entry = {
      method: req.method,
      path: pathname,
      status,
      start: range.start,
      end: range.end,
      finished: false,
    };
    requests.push(entry);
    if (req.method === 'HEAD') {
      entry.finished = true;
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath, { start: range.start, end: range.end });
    let streamed = 0;
    const expected = range.end - range.start + 1;
    stream.on('data', (chunk) => {
      streamed += chunk.length;
    });
    stream.on('error', () => {
      res.destroy();
    });
    res.on('finish', () => {
      entry.finished = true;
      if (isArchive && streamed === expected) {
        completedIntervals.push([range.start, range.end]);
      }
    });
    stream.pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    archiveSize,
    requests,
    archiveServedFully: () => intervalsCoverFull(completedIntervals, archiveSize),
    completedArchiveIntervals: () => mergeIntervals(completedIntervals),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 120_000,
    cwd: options.cwd,
    env: options.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`${command} failed to run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} exited with ${result.status}\nstdout:\n${String(result.stdout ?? '').slice(-2000)}` +
        `\nstderr:\n${String(result.stderr ?? '').slice(-2000)}`,
    );
  }
  return result;
}

export function resolveTarBinary({ platform = process.platform, env = process.env } = {}) {
  // On Windows use system bsdtar explicitly: Git Bash prepends MSYS GNU tar to PATH,
  // and GNU tar cannot read .zip archives at all.
  if (platform === 'win32') {
    const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows';
    return path.join(systemRoot, 'System32', 'tar.exe');
  }
  return 'tar';
}

export function extractZip(zipPath, destDir) {
  const absZip = path.resolve(zipPath);
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });
  runCommand(resolveTarBinary(), ['-xf', absZip, '-C', absDest], {
    cwd: absDest,
    timeoutMs: 120_000,
    env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' },
  });
}

export function locatePackagedAppRoot(extractDir) {
  const matches = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasExe = entries.some((e) => e.isFile() && e.name === 'Cairn.exe');
    const hasNsh = entries.some((e) => e.isDirectory() && e.name === 'nsh');
    if (hasExe && hasNsh) matches.push(dir);
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(path.resolve(extractDir), 0);
  matches.sort((a, b) => a.length - b.length);
  if (matches.length === 0) {
    throw new Error(`Could not find Cairn.exe beside nsh/ inside ${extractDir}`);
  }
  return matches[0];
}

export function findUpdaterConfigPath(installDir) {
  const candidates = [
    path.join(installDir, 'nsh', 'assets', 'nsh-updater.json'),
    path.join(installDir, 'assets', 'nsh-updater.json'),
    path.join(installDir, 'nsh', 'nsh-updater.json'),
    path.join(installDir, 'nsh-updater.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  let listing = '';
  try {
    listing = fs.readdirSync(installDir).join(', ');
  } catch (err) {
    listing = `unreadable (${err.message})`;
  }
  throw new Error(
    `nsh-updater.json not found in ${installDir} (tried ${candidates.join(', ')}); top-level entries: ${listing}`,
  );
}

export function pointInstallAtLocalServer(installDir, baseUrl, { publicKey } = {}) {
  const configPath = findUpdaterConfigPath(installDir);
  const current = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const next = rewriteUpdaterConfigForLocalManifest(current, baseUrl);
  if (publicKey) next.publicKey = publicKey;
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { configPath, config: next };
}

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeRelativeSha256Map(rootDir) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel.startsWith('.nsh-updater-')) continue;
        walk(full);
      } else if (entry.isFile()) {
        if (/^unins\d*\./i.test(entry.name)) continue;
        out[rel] = sha256File(full);
      }
    }
  };
  walk(rootDir);
  return out;
}

export function compareHashMaps(actualMap, expectedMap) {
  const missing = [];
  const mismatched = [];
  for (const [rel, expectedHash] of Object.entries(expectedMap)) {
    if (!actualMap[rel]) missing.push(rel);
    else if (actualMap[rel] !== expectedHash) mismatched.push(rel);
  }
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    missing: missing.sort(),
    mismatched: mismatched.sort(),
  };
}

export function compareInstallToExpected(installDir, expectedMap) {
  if (!fs.existsSync(installDir)) {
    return {
      ok: false,
      missing: Object.keys(expectedMap).sort(),
      mismatched: [],
      installMissing: true,
    };
  }
  const actual = computeRelativeSha256Map(installDir);
  return compareHashMaps(actual, expectedMap);
}

export function readActiveGenerationInfo(installDir) {
  try {
    const pointerPath = path.join(installDir, 'state', 'current.json');
    if (!fs.existsSync(pointerPath)) return null;
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    const generation = typeof pointer?.generation === 'string' ? pointer.generation.trim() : '';
    if (
      !generation ||
      generation === '.' ||
      generation === '..' ||
      generation.includes('..') ||
      /[\\/]/.test(generation)
    ) {
      return null;
    }
    const generationDir = path.join(installDir, 'versions', generation);
    if (!isInsideDir(path.resolve(installDir), generationDir)) return null;
    if (!fs.existsSync(path.join(generationDir, 'Cairn.exe'))) return null;
    return { generation, generationDir, pointer };
  } catch {
    return null;
  }
}

export function checkActiveInstallPayload(installDir, expectedMap) {
  const active = readActiveGenerationInfo(installDir);
  if (active) {
    return {
      ...compareInstallToExpected(active.generationDir, expectedMap),
      mode: 'versioned-generation',
      generation: active.generation,
      payloadDir: active.generationDir,
    };
  }
  return {
    ...compareInstallToExpected(installDir, expectedMap),
    mode: 'flat',
    generation: null,
    payloadDir: installDir,
  };
}

function readVersionedHealthCommit(installDir, expectedGeneration) {
  try {
    const pendingBootExists = fs.existsSync(path.join(installDir, 'state', 'pending-boot.json'));
    const parsed = JSON.parse(
      fs.readFileSync(path.join(installDir, 'state', 'update-result.json'), 'utf8'),
    );
    const outcome = typeof parsed?.outcome === 'string' ? parsed.outcome : null;
    const generation = typeof parsed?.generation === 'string' ? parsed.generation : null;
    const committed =
      !pendingBootExists &&
      outcome === 'ok' &&
      Boolean(generation) &&
      (!expectedGeneration || generation === expectedGeneration);
    return { committed: Boolean(committed), pendingBootExists, outcome, generation };
  } catch (err) {
    return { committed: false, error: String(err?.message || err) };
  }
}

export function findStagedDirsNear(installDir) {
  const parents = [...new Set([path.dirname(path.resolve(installDir)), os.tmpdir()])];
  const found = [];
  for (const parent of parents) {
    let entries = [];
    try {
      entries = fs.readdirSync(parent);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith('.nsh-updater-staged-')) found.push(path.join(parent, entry));
    }
  }
  return found;
}

export function findProcessesUnder(rootDir, platform = process.platform, runner = runCommand) {
  if (platform !== 'win32') return [];
  const result = runner(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', buildProcessQueryUnder(rootDir)],
    { timeoutMs: 30_000 },
  );
  if (!result.stdout?.trim()) return [];
  try {
    const resolved = path.resolve(rootDir);
    return parseWindowsProcessJson(result.stdout).filter((item) =>
      isInsideDir(resolved, item.exePath),
    );
  } catch {
    return [];
  }
}

// Read-only diagnostic snapshot (never used for kill): catches processes whose exe or
// command line references installDir even when CWD holds the directory lock.
export function listRelatedProcessesUnder(
  rootDir,
  platform = process.platform,
  runner = runCommand,
) {
  if (platform !== 'win32') return [];
  const resolved = path.resolve(rootDir).replace(/'/g, "''");
  const script =
    `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ` +
    `(($_.ExecutablePath -and $_.ExecutablePath.IndexOf('${resolved}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0) ` +
    `-or ($_.CommandLine -and $_.CommandLine.IndexOf('${resolved}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) } | ` +
    'Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress';
  try {
    const result = runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: 30_000,
    });
    return parseWindowsProcessJson(result.stdout)
      .slice(0, 20)
      .map((item) => ({
        pid: item.pid,
        exeName: path.win32.basename(item.exePath || ''),
        exeUnderInstall: isInsideDir(path.resolve(rootDir), item.exePath),
      }));
  } catch {
    return [];
  }
}

export function readLogTailSafe(filePath, maxChars = 4000) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return '';
  }
}

export function summarizeUiaOutput(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const invoked = lines.filter((line) => /^(INVOKED|DO_DEFAULT)\|/.test(line)).pop();
  const progress = lines.filter((line) => line.startsWith('PROGRESS|'));
  return {
    detail: (invoked || lines[lines.length - 1] || 'UIA ok').slice(0, 300),
    progressSteps: progress.slice(0, 20),
  };
}

export async function gracefulCloseProcesses(pids, { timeoutMs = 60_000, deps = {} } = {}) {
  const alive = deps.isPidAlive ?? isPidAlive;
  const run = deps.runCommand ?? runCommand;
  const sleepFn = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const uniquePids = [...new Set(pids.map(assertPositivePid))];
  const attempts = [];
  const start = now();
  const deadline = start + timeoutMs;
  const runStep = (step) => {
    try {
      run(step.command, step.args, { timeoutMs: 20_000 });
      attempts.push(step.kind);
      return true;
    } catch (err) {
      attempts.push(`${step.kind}:error:${String(err.message || err).slice(0, 200)}`);
      return false;
    }
  };

  for (const pid of uniquePids) {
    if (alive(pid)) runStep(buildGracefulCloseAttempts(pid)[0]);
  }
  while (now() < start + timeoutMs * 0.4) {
    if (uniquePids.every((pid) => !alive(pid))) break;
    await sleepFn(1000);
  }

  for (const pid of uniquePids) {
    if (alive(pid)) runStep(buildGracefulCloseAttempts(pid)[1]);
  }
  while (now() < deadline) {
    if (uniquePids.every((pid) => !alive(pid))) break;
    await sleepFn(1000);
  }

  const remainingPids = uniquePids.filter((pid) => alive(pid));
  return { allExited: remainingPids.length === 0, remainingPids, attempts };
}

async function cleanupProcessesInside(rootDir) {
  let procs = [];
  try {
    procs = findProcessesUnder(rootDir);
  } catch {
    return;
  }
  for (const proc of procs) {
    try {
      runCommand('taskkill', buildTeardownTaskkillArgs(proc.pid), { timeoutMs: 20_000 });
    } catch {
      // Best-effort teardown of processes rooted in our temporary test directory only.
    }
  }
}

export function buildUiInvokePowerShell() {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$cfg = Get-Content -Raw $env:CAIRN_UIA_CONFIG | ConvertFrom-Json
$deadline = [DateTime]::UtcNow.AddMilliseconds([int]$cfg.timeoutMs)
$lastProgressAt = [DateTime]::MinValue
$lastSeen = @()
$lastError = ""
while ([DateTime]::UtcNow -lt $deadline) {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$cfg.processId)
  $els = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
  try {
    $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
    foreach ($w in $wins) {
      try {
        $els.Add($w)
        $sub = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($d in $sub) { $els.Add($d) }
      } catch {
        $lastError = $_.Exception.Message
      }
    }
    if ($els.Count -eq 0) {
      $fallback = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      foreach ($f in $fallback) { $els.Add($f) }
    }
  } catch {
    $lastError = $_.Exception.Message
    Start-Sleep -Milliseconds 300
    continue
  }
  $seen = New-Object System.Collections.Generic.List[string]
  $progressEl = $null
  foreach ($el in $els) {
    try {
      $id = [string]$el.Current.AutomationId
      $name = [string]$el.Current.Name
      $ct = $el.Current.ControlType.ProgrammaticName
      if ($seen.Count -lt 120) { $seen.Add(("{0} | {1} | {2}" -f $id, $name, $ct)) }
      if ($null -eq $progressEl -and $el.Current.IsEnabled -and $cfg.progressAutomationIds -contains $id) { $progressEl = $el }
      $idMatch = $false
      foreach ($target in $cfg.automationIds) { if ($id -eq $target) { $idMatch = $true } }
      $nameMatch = $false
      foreach ($prefix in $cfg.namePrefixes) { if ($prefix -and $name.StartsWith([string]$prefix)) { $nameMatch = $true } }
      if ($idMatch -or $nameMatch) {
        try {
          $pat = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          if ($null -ne $pat) { $pat.Invoke(); Write-Output "INVOKED|$id|$name"; exit 0 }
        } catch {}
        try {
          $legacy = $el.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
          if ($null -ne $legacy) { $legacy.DoDefaultAction(); Write-Output "DO_DEFAULT|$id|$name"; exit 0 }
        } catch {}
      }
    } catch {}
  }
  $lastSeen = $seen
  if ($null -ne $progressEl -and ([DateTime]::UtcNow - $lastProgressAt).TotalMilliseconds -ge 3000) {
    try {
      $pidStr = [string]$progressEl.Current.AutomationId
      $pDone = $false
      try {
        $pp = $progressEl.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        if ($null -ne $pp) { $pp.Invoke(); $pDone = $true }
      } catch {}
      if (-not $pDone) {
        try {
          $pl = $progressEl.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
          if ($null -ne $pl) { $pl.DoDefaultAction(); $pDone = $true }
        } catch {}
      }
      if ($pDone) {
        $lastProgressAt = [DateTime]::UtcNow
        Write-Output ("PROGRESS|" + $pidStr)
        Start-Sleep -Milliseconds 2000
        continue
      }
    } catch {}
  }
  Start-Sleep -Milliseconds 1000
}
Write-Output "UIA_NOT_FOUND"
if ($lastError) { Write-Output ("UIA_LAST_ERROR|" + $lastError) }
$lastSeen | ForEach-Object { Write-Output $_ }
exit 1
`;
}

export function runUiAutomationInvoke({
  processId,
  workDir,
  timeoutMs = DEFAULT_TIMEOUTS.uiaInvokeMs,
  automationIds = [...UPDATE_BUTTON_AUTOMATION_IDS],
  namePrefixes = [...UPDATE_BUTTON_NAME_PREFIXES],
  progressAutomationIds = [...ONBOARDING_PROGRESS_AUTOMATION_IDS],
  platform = process.platform,
  runner = runCommand,
}) {
  if (platform !== 'win32') {
    throw new Error('UI automation update trigger requires Windows');
  }
  const configPath = path.join(path.resolve(workDir), `uia-config-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      processId: assertPositivePid(processId),
      timeoutMs,
      automationIds,
      namePrefixes,
      progressAutomationIds,
    }),
    'utf8',
  );
  try {
    const result = runner(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildUiInvokePowerShell(),
      ],
      {
        timeoutMs: timeoutMs + 20_000,
        env: { ...process.env, CAIRN_UIA_CONFIG: configPath },
      },
    );
    return String(result.stdout ?? '').trim();
  } catch (err) {
    throw new Error(`UIAutomation invoke failed for pid ${processId}: ${err.message}`);
  } finally {
    fs.rmSync(configPath, { force: true });
  }
}

const activeAppChildren = new Set();

function closeTrackedAppChildren() {
  for (const child of activeAppChildren) {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      // Process may already have exited.
    }
  }
  activeAppChildren.clear();
}

// Positive control fixture: copy candidate code (which already contains current fixes)
// and lower only nsh-updater.json's version so the app sees the candidate as newer.
export function prepareSyntheticPreviousAppRoot(candidateAppRoot, targetRoot, version = '0.0.1') {
  fs.mkdirSync(targetRoot, { recursive: true });
  for (const entry of fs.readdirSync(candidateAppRoot)) {
    fs.cpSync(path.join(candidateAppRoot, entry), path.join(targetRoot, entry), {
      recursive: true,
    });
  }
  const configPath = findUpdaterConfigPath(targetRoot);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, `${JSON.stringify({ ...config, version }, null, 2)}\n`, 'utf8');
  // NSH runtime version checks can read nsh/app.json or nsh/nsh.json rather than only
  // nsh-updater.json. Stamp version into every present manifest while preserving other fields.
  const manifestPaths = [
    path.join(targetRoot, 'nsh', 'app.json'),
    path.join(targetRoot, 'nsh', 'nsh.json'),
    path.join(targetRoot, 'app.json'),
    path.join(targetRoot, 'nsh.json'),
    path.join(targetRoot, 'nsh', 'assets', 'nsh-updater.json'),
    path.join(targetRoot, 'assets', 'nsh-updater.json'),
    path.join(targetRoot, 'nsh-updater.json'),
  ];
  for (const manifestPath of manifestPaths) {
    if (path.resolve(manifestPath) === path.resolve(configPath) || !fs.existsSync(manifestPath))
      continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
        fs.writeFileSync(
          manifestPath,
          `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
          'utf8',
        );
      }
    } catch {
      // Ignore non-JSON optional manifest files.
    }
  }
  return targetRoot;
}

export function launchApp(exePath, { workDir, logPath }) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'a');
  const resolvedWork = path.resolve(workDir);
  const env = {
    ...buildIsolatedChildEnv(resolvedWork),
    USERPROFILE: path.join(resolvedWork, 'user-profile'),
    HOME: path.join(resolvedWork, 'user-profile'),
  };
  // NSH defaults to close-to-tray (setQuitMode("explicit")), where WM_CLOSE hides the window
  // instead of quitting. Seed close-on-quit in the isolated Storage profile so WM_CLOSE runs
  // Application.quit() (triggering NSH's real quit / installOnQuit path, never a force-kill).
  seedQuitOnCloseStorage({
    workDir: resolvedWork,
    env,
    appFolders: readNshAppFolderNames(),
  });
  const child = spawn(exePath, [], {
    cwd: resolvedWork,
    env,
    stdio: ['ignore', logFd, logFd],
    windowsHide: false,
    detached: false,
  });
  fs.closeSync(logFd);
  activeAppChildren.add(child);
  child.on('exit', () => activeAppChildren.delete(child));
  child.on('error', (err) => log(`child ${exePath} error: ${err.message}`));
  return { pid: child.pid, exePath };
}

export function parseSmokeArgs(argv) {
  const opts = {
    candidateZip: '',
    previousZip: '',
    keyFile: '',
    ephemeralKey: false,
    entry: 'apps/nsh',
    workDir: '',
    mode: 'both',
    syntheticPrevious: false,
    previousVersion: '',
    requirePreviousFloor: '',
    skipReason: '',
    nshBin: 'nsh',
    repoRoot: process.cwd(),
    stageTimeoutMs: DEFAULT_TIMEOUTS.stageMs,
    timeouts: {},
  };
  const args = [...argv];
  const take = (name) => {
    const value = args.shift();
    if (value === undefined) throw new Error(`Missing value for ${name}`);
    return value;
  };
  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case '--candidate-zip':
        opts.candidateZip = take(flag);
        break;
      case '--previous-zip':
        opts.previousZip = take(flag);
        break;
      case '--key-file':
        opts.keyFile = take(flag);
        break;
      case '--ephemeral-key':
        opts.ephemeralKey = true;
        break;
      case '--entry':
        opts.entry = take(flag);
        break;
      case '--work-dir':
        opts.workDir = take(flag);
        break;
      case '--mode':
        opts.mode = take(flag);
        break;
      case '--synthetic-previous':
        opts.syntheticPrevious = true;
        break;
      case '--previous-version':
        opts.previousVersion = take(flag).trim();
        break;
      case '--require-previous-floor':
        opts.requirePreviousFloor = take(flag).trim();
        break;
      case '--skip-reason':
        opts.skipReason = take(flag);
        break;
      case '--nsh-bin':
        opts.nshBin = take(flag);
        break;
      case '--repo-root':
        opts.repoRoot = take(flag);
        break;
      case '--stage-timeout-ms':
        opts.stageTimeoutMs = Number(take(flag));
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!opts.candidateZip) throw new Error('Missing --candidate-zip');
  if (!opts.keyFile && !opts.ephemeralKey)
    throw new Error('Missing --key-file (or pass --ephemeral-key)');
  if (!opts.workDir) throw new Error('Missing --work-dir');
  if (!['both', 'quit', 'manual', 'busy-host', 'candidate-only'].includes(opts.mode)) {
    throw new Error(`Invalid --mode: ${opts.mode}`);
  }
  if (opts.mode !== 'candidate-only' && !opts.previousZip && !opts.syntheticPrevious) {
    throw new Error(
      '--previous-zip is required unless --mode candidate-only or --synthetic-previous',
    );
  }
  if (opts.mode === 'candidate-only' && !opts.skipReason.trim()) {
    throw new Error(
      '--mode candidate-only requires a non-empty --skip-reason (never skip silently)',
    );
  }
  if (!Number.isFinite(opts.stageTimeoutMs) || opts.stageTimeoutMs <= 0) {
    throw new Error(`Invalid --stage-timeout-ms: ${opts.stageTimeoutMs}`);
  }
  if (opts.previousVersion && compareSemver(opts.previousVersion, opts.previousVersion) === null) {
    throw new Error(`Invalid --previous-version semver: ${opts.previousVersion}`);
  }
  if (
    opts.requirePreviousFloor &&
    compareSemver(opts.requirePreviousFloor, opts.requirePreviousFloor) === null
  ) {
    throw new Error(`Invalid --require-previous-floor semver: ${opts.requirePreviousFloor}`);
  }
  if (opts.syntheticPrevious && opts.requirePreviousFloor) {
    throw new Error(
      '--require-previous-floor applies to real --previous-zip runs, not --synthetic-previous',
    );
  }
  return opts;
}

export function compareSemver(a, b) {
  const re = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
  const ma = re.exec(String(a || '').trim());
  const mb = re.exec(String(b || '').trim());
  if (!ma || !mb) return null;
  for (const idx of [1, 2, 3]) {
    const na = Number(ma[idx]);
    const nb = Number(mb[idx]);
    if (na !== nb) return na < nb ? -1 : 1;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const sa = pa.split('.');
  const sb = pb.split('.');
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i += 1) {
    const xa = sa[i];
    const xb = sb[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    if (xa === xb) continue;
    const na = /^\d+$/.test(xa);
    const nb = /^\d+$/.test(xb);
    if (na && nb) return Number(xa) < Number(xb) ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return xa < xb ? -1 : 1;
  }
  return 0;
}

export function extractVersionFromZipName(zipPath) {
  const base = path.basename(String(zipPath || ''));
  const match =
    /Cairn-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+?)?)(?:\+[0-9A-Za-z.-]+)?-windows(?:-|\.|$)/i.exec(base);
  return match ? match[1] : '';
}

// Pure release policy separating a candidate regression from a known pre-fix N-1 baseline:
// - Real N-1 -> N passing is always a pass.
// - Real N-1 -> N failing NEVER passes unless candidate self-update positive control passes
//   AND --require-previous-floor is set AND published N-1 is provably below that floor.
// Everything else (candidate mechanism broken, version unknown, N-1 >= floor, floor unset) blocks.
export function classifyUpgradeGateOutcome({
  realPassed,
  syntheticPassed,
  previousVersion,
  requirePreviousFloor,
}) {
  if (realPassed) {
    return {
      action: 'pass',
      code: 'real-upgrade-passed',
      warning: null,
      reason: 'Real published N-1 to N upgrade passed both required paths.',
    };
  }
  if (!syntheticPassed) {
    return {
      action: 'fail',
      code: 'candidate-self-update-failed',
      warning: null,
      reason:
        'Candidate self-update positive control failed as well; candidate updater is broken, blocking release.',
    };
  }
  if (!requirePreviousFloor) {
    return {
      action: 'fail',
      code: 'previous-upgrade-failed',
      warning: null,
      reason:
        'Published N-1 to N upgrade failed and no --require-previous-floor policy is set; blocking release.',
    };
  }
  const cmp = compareSemver(previousVersion, requirePreviousFloor);
  if (cmp === null) {
    return {
      action: 'fail',
      code: 'previous-version-unknown',
      warning: null,
      reason: `Published N-1 version "${previousVersion}" could not be verified against floor ${requirePreviousFloor}; failing closed.`,
    };
  }
  if (cmp >= 0) {
    return {
      action: 'fail',
      code: 'post-floor-previous-failed',
      warning: null,
      reason: `Published N-1 ${previousVersion} is at or above self-update floor ${requirePreviousFloor} but failed to upgrade to candidate; candidate regression suspected, blocking release.`,
    };
  }
  return {
    action: 'pass',
    code: 'known-pre-floor-previous',
    warning: `Published N-1 ${previousVersion} predates self-update floor ${requirePreviousFloor} and failed to self-update (legacy install-dir lock); candidate self-update positive control PASSED. Real N-1 to N becomes strictly blocking once published N-1 >= ${requirePreviousFloor}.`,
    reason: `Known pre-floor N-1 (${previousVersion} < ${requirePreviousFloor}) failure with passing candidate positive control.`,
  };
}

export function buildUpdateManifest({
  candidateZip,
  keyFile,
  entry,
  manifestDir,
  notesFile,
  baseUrl,
  nshBin = 'nsh',
  repoRoot = process.cwd(),
}) {
  fs.mkdirSync(manifestDir, { recursive: true });
  runCommand(
    nshBin,
    [
      'update-manifest',
      path.resolve(candidateZip),
      '--entry',
      entry,
      '--key',
      path.resolve(keyFile),
      '--notes',
      path.resolve(notesFile),
      '--base-url',
      baseUrl,
      '--out',
      path.resolve(manifestDir),
    ],
    { cwd: repoRoot, timeoutMs: 120_000 },
  );
  const manifestPath = path.join(manifestDir, 'latest.json');
  const sigPath = path.join(manifestDir, 'latest.json.sig');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(sigPath)) {
    throw new Error(
      `nsh update-manifest did not produce latest.json and latest.json.sig in ${manifestDir}`,
    );
  }
  return { manifestPath, sigPath };
}

export function readManifestVersion(manifestDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(manifestDir, 'latest.json'), 'utf8'));
  return manifest.version ?? 'unknown';
}

// `nsh update-manifest` requires the archive filename's version to equal the entry nsh.json
// `version` and writes that same value into latest.json.version. Repo source nsh.json stays at
// "0.1.0" until release stamping, so read the candidate's real version and stamp an isolated
// copy of nsh.json inside workDir (never mutating repo source files).
export function detectCandidateVersion({ candidateZip, candidateAppRoot }) {
  const candidateFiles = [
    path.join(candidateAppRoot, 'nsh', 'assets', 'nsh-updater.json'),
    path.join(candidateAppRoot, 'assets', 'nsh-updater.json'),
    path.join(candidateAppRoot, 'nsh', 'nsh.json'),
    path.join(candidateAppRoot, 'nsh', 'app.json'),
    path.join(candidateAppRoot, 'nsh', 'nsh-updater.json'),
  ];
  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') {
        return parsed.version.trim();
      }
    } catch {
      // Keep checking other version sources.
    }
  }
  const base = path.basename(candidateZip);
  const match = base.match(
    /^.*-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-[a-z0-9]+-[a-z0-9_]+\.(?:zip|tar\.gz)$/i,
  );
  if (match) return match[1];
  throw new Error(
    `Cannot determine candidate version from packaged config in ${candidateAppRoot} or archive name ${base}`,
  );
}

export function prepareStampedManifestEntry({
  entry,
  repoRoot,
  version,
  targetDir,
  updaterPublicKey,
}) {
  const entryAbs = path.resolve(repoRoot, entry);
  const nshJsonPath = fs.statSync(entryAbs).isFile() ? entryAbs : path.join(entryAbs, 'nsh.json');
  const config = JSON.parse(fs.readFileSync(nshJsonPath, 'utf8'));
  const nextConfig = { ...config, version };
  if (typeof updaterPublicKey === 'string' && updaterPublicKey.trim() !== '') {
    nextConfig.updater = { ...(config.updater ?? {}), publicKey: updaterPublicKey.trim() };
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, 'nsh.json');
  fs.writeFileSync(targetFile, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
  const entryPath = path.join(targetDir, 'App.tsx');
  fs.writeFileSync(
    entryPath,
    '// Manifest-only entry placeholder; nsh update-manifest only reads sibling nsh.json.\nexport {};\n',
    'utf8',
  );
  return {
    entryDir: targetDir,
    entryPath,
    version,
    sourceConfigPath: nshJsonPath,
  };
}

export const BUSY_HOST_SCENARIO_LABEL = 'quit-with-busy-host';

export function buildBusyHostWorkerSpec({
  runtimeDir,
  heartbeatFile,
  iterations = 1800,
  env = process.env,
}) {
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  const command = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const escapedHeartbeat = String(heartbeatFile).replace(/'/g, "''");
  const script = [
    `for ($i = 0; $i -lt ${iterations}; $i++) {`,
    `  [System.IO.File]::AppendAllText('${escapedHeartbeat}', "beat-$i\`r\`n")`,
    '  [System.Threading.Thread]::Sleep(700)',
    '}',
  ].join('\n');
  return {
    command,
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    cwd: runtimeDir,
  };
}

export function buildLeftoverLockSpec({ lockDir, env = process.env }) {
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  return {
    command: path.join(systemRoot, 'System32', 'PING.EXE'),
    // ~30 minute ceiling; process is terminated in runOneInstallPath finally.
    args: ['-n', '1800', '127.0.0.1'],
    cwd: lockDir,
  };
}

export function countNonEmptyLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0).length;
}

export function readHeartbeatCountSafe(filePath) {
  try {
    return countNonEmptyLines(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return 0;
  }
}

export function evaluateBusyHostEvidence({
  beatsBeforeQuit,
  beatsAfterSwap,
  workerAliveAfter,
  lockHolderAliveDuringSwap,
}) {
  const checks = [
    {
      name: 'busy-external-host-alive-after-update',
      ok: Boolean(workerAliveAfter),
    },
    {
      name: 'busy-external-host-progress-advanced',
      ok: beatsAfterSwap > beatsBeforeQuit,
      beatsBeforeQuit,
      beatsAfterSwap,
    },
    {
      name: 'leftover-staging-lock-held-throughout-update',
      ok: Boolean(lockHolderAliveDuringSwap),
    },
  ];
  const ok = checks.every((c) => c.ok);
  return {
    ok,
    checks,
    reason: ok
      ? null
      : 'External busy host was killed or stalled, or leftover lock was released during update',
  };
}

export const BUSY_HOST_HELPER_MIN_BUDGET_MS = 15 * 60 * 1000;
export const BUSY_HOST_STARTUP_TIMEOUT_MS = 60_000;
export const BUSY_HOST_POST_SWAP_TIMEOUT_MS = 3_000;
export const BUSY_HOST_POLL_INTERVAL_MS = 250;

export async function waitForBusyHostHeartbeat({
  pid,
  heartbeatFile,
  alive = isPidAlive,
  readHeartbeatCount = readHeartbeatCountSafe,
  sleepFn = sleep,
  nowFn = () => Date.now(),
  timeoutMs = BUSY_HOST_STARTUP_TIMEOUT_MS,
  pollIntervalMs = BUSY_HOST_POLL_INTERVAL_MS,
  minBeats = 1,
}) {
  const deadline = nowFn() + timeoutMs;
  let beats = 0;
  for (;;) {
    const workerAlive = Boolean(alive(pid));
    beats = readHeartbeatCount(heartbeatFile);
    if (!workerAlive) {
      return { ok: false, workerAlive: false, beats };
    }
    if (beats >= minBeats) {
      return { ok: true, workerAlive: true, beats };
    }
    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      return { ok: false, workerAlive: true, beats };
    }
    await sleepFn(Math.min(pollIntervalMs, remaining));
  }
}

export function assertBusyHostHelperBudgetSufficient({
  workerIterations,
  pingCount,
  minBudgetMs = BUSY_HOST_HELPER_MIN_BUDGET_MS,
}) {
  const workerBudgetMs = workerIterations * 700;
  const pingBudgetMs = Math.max(0, pingCount - 1) * 1000;
  return {
    ok: workerBudgetMs >= minBudgetMs && pingBudgetMs >= minBudgetMs,
    workerBudgetMs,
    pingBudgetMs,
    minBudgetMs,
  };
}

export function setupBusyHostScenario({
  baseDir,
  installDir,
  spawnImpl = spawn,
  env = process.env,
}) {
  const externalRuntimeDir = path.join(baseDir, 'external-local-host-runtime', 'busy-worker');
  if (isInsideDir(installDir, externalRuntimeDir)) {
    throw new Error('Busy external host runtime must live outside <install>');
  }
  fs.mkdirSync(externalRuntimeDir, { recursive: true });
  const parentDir = path.dirname(installDir);
  const staleA = path.join(parentDir, '.nsh-updater-staged-stale-legacy-a');
  const staleB = path.join(parentDir, '.nsh-updater-staged-stale-legacy-b');
  for (const stale of [staleA, staleB]) {
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'stale-payload.bin'), 'leftover-from-failed-update');
  }
  const heartbeatFile = path.join(externalRuntimeDir, 'heartbeat.log');
  fs.writeFileSync(heartbeatFile, '', 'utf8');
  const workerSpec = buildBusyHostWorkerSpec({
    runtimeDir: externalRuntimeDir,
    heartbeatFile,
    env,
  });
  const lockSpec = buildLeftoverLockSpec({ lockDir: staleA, env });
  const spawnHelper = (spec) => {
    const child = spawnImpl(spec.command, spec.args, {
      cwd: spec.cwd,
      windowsHide: true,
      stdio: 'ignore',
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    return child;
  };
  const workerChild = spawnHelper(workerSpec);
  const lockChild = spawnHelper(lockSpec);
  return {
    externalRuntimeDir,
    heartbeatFile,
    staleDirs: [staleA, staleB],
    workerChild,
    lockChild,
  };
}

export async function runOneInstallPath({
  label,
  action,
  opts,
  server,
  expectedHashes,
  publicKey,
  syntheticAppRoot = null,
  busyHost = false,
  deps = {},
}) {
  const launch = deps.launchApp ?? launchApp;
  const procsUnder = deps.findProcessesUnder ?? ((dir) => findProcessesUnder(dir));
  const closeProcs = deps.gracefulCloseProcesses ?? gracefulCloseProcesses;
  const uiaInvoke = deps.runUiAutomationInvoke ?? runUiAutomationInvoke;
  const alive = deps.isPidAlive ?? isPidAlive;
  const sleepFn = deps.sleep ?? sleep;
  const extract = deps.extractZip ?? extractZip;
  const stagedDirsNear = deps.findStagedDirsNear ?? findStagedDirsNear;

  const baseDir = path.join(opts.workDir, label);
  const extractDir = path.join(baseDir, 'extract');
  const cwdDir = path.join(baseDir, 'cwd');
  fs.mkdirSync(cwdDir, { recursive: true });
  if (syntheticAppRoot) {
    prepareSyntheticPreviousAppRoot(syntheticAppRoot, extractDir, '0.0.1');
  } else {
    extract(opts.previousZip, extractDir);
  }
  const installDir = locatePackagedAppRoot(extractDir);
  const exePath = path.join(installDir, 'Cairn.exe');
  pointInstallAtLocalServer(installDir, server.baseUrl, { publicKey });
  const initialExeHash = fs.existsSync(exePath) ? sha256File(exePath) : '';
  const collectClosePids = (extraPids = []) => {
    const out = new Set();
    for (const n of extraPids.map((v) => Number(v))) {
      if (Number.isInteger(n) && n > 0) out.add(n);
    }
    try {
      for (const proc of procsUnder(installDir)) {
        const n = Number(proc?.pid);
        if (Number.isInteger(n) && n > 0) out.add(n);
      }
    } catch {
      // Keep explicitly known PIDs if enumeration fails.
    }
    return [...out];
  };
  log(
    `${label}: extracted previous version at ${installDir}; updater pointed at ${server.baseUrl}`,
  );

  const timeouts = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts ?? {}) };
  const appLogPath = path.join(baseDir, 'app.log');
  const relatedFn = deps.listRelatedProcesses ?? listRelatedProcessesUnder;
  const collectDiagnostics = () => {
    let related = [];
    try {
      related = relatedFn(installDir);
    } catch {
      related = [];
    }
    return { appLogTail: readLogTailSafe(appLogPath, 4000), relatedProcesses: related };
  };
  let busyCtx = null;
  let busyBeatsBeforeQuit = 0;
  const checks = [];
  try {
    if (busyHost) {
      busyCtx = setupBusyHostScenario({
        baseDir,
        installDir,
        spawnImpl: deps.spawn ?? spawn,
        env: process.env,
      });
      const preHeartbeat = await waitForBusyHostHeartbeat({
        pid: busyCtx.workerChild.pid,
        heartbeatFile: busyCtx.heartbeatFile,
        alive,
        sleepFn,
        timeoutMs: BUSY_HOST_STARTUP_TIMEOUT_MS,
        pollIntervalMs: BUSY_HOST_POLL_INTERVAL_MS,
        minBeats: 1,
      });
      busyBeatsBeforeQuit = preHeartbeat.beats;
      const preOk = preHeartbeat.ok;
      checks.push({
        name: 'busy-external-work-active-before-update',
        ok: preOk,
        workerAlive: preHeartbeat.workerAlive,
        timedOut: preHeartbeat.workerAlive && !preOk,
        beatsBeforeQuit: busyBeatsBeforeQuit,
      });
      if (!preOk) {
        return {
          passed: false,
          label,
          installDir,
          checks,
          failureReason: 'Busy external host was not alive/progressing before update',
          ...collectDiagnostics(),
        };
      }
    }
    const started = launch(exePath, { workDir: cwdDir, logPath: appLogPath });
    checks.push({ name: 'previous-version-launched', ok: alive(started.pid), pid: started.pid });
    if (!alive(started.pid)) {
      return {
        passed: false,
        label,
        installDir,
        checks,
        failureReason: 'Previous version exited immediately on launch',
      };
    }
    try {
      const stageInfo = await waitFor(
        () => {
          if (!server.archiveServedFully()) return null;
          const activeGen = readActiveGenerationInfo(installDir);
          if (syntheticAppRoot && activeGen) {
            // Prefer C3 generation evidence once stageAndActivate has switched the pointer.
            const activeCmp = compareInstallToExpected(activeGen.generationDir, expectedHashes);
            if (activeCmp.ok)
              return { staged: [activeGen.generationDir], generation: activeGen.generation };
          }
          if (activeGen) {
            const activeCmp = compareInstallToExpected(activeGen.generationDir, expectedHashes);
            if (activeCmp.ok)
              return { staged: [activeGen.generationDir], generation: activeGen.generation };
          }
          const allStaged = stagedDirsNear(installDir);
          const staged = busyCtx
            ? allStaged.filter((dir) => !busyCtx.staleDirs.includes(dir))
            : allStaged;
          if (staged.length === 0) return null;
          return { staged };
        },
        {
          timeoutMs: opts.stageTimeoutMs ?? timeouts.stageMs,
          intervalMs: 2000,
          description: `${label}: archive fully downloaded from loopback and staged directory present`,
        },
      );
      checks.push({
        name: 'candidate-downloaded-and-staged',
        ok: true,
        stagedCount: stageInfo.staged.length,
        generation: stageInfo.generation ?? null,
      });
    } catch (err) {
      checks.push({ name: 'candidate-downloaded-and-staged', ok: false, error: err.message });
      return {
        passed: false,
        label,
        installDir,
        checks,
        failureReason: err.message,
        ...collectDiagnostics(),
      };
    }

    if (action === 'quit') {
      let relatedProcessesBeforeClose = [];
      try {
        relatedProcessesBeforeClose = relatedFn(installDir);
      } catch {
        relatedProcessesBeforeClose = [];
      }
      if (syntheticAppRoot && !readActiveGenerationInfo(installDir)) {
        // Non-blocking settle window: for real C3 positive controls give stageAndActivate a few
        // seconds to publish current.json before WM_CLOSE so quit never races generation unpack.
        await waitFor(() => readActiveGenerationInfo(installDir), {
          timeoutMs: Number(opts.c3QuitSettleMs ?? 15_000),
          intervalMs: 500,
          description: `${label}: optional generation pointer settle before quit`,
        }).catch(() => null);
      }
      const closeResult = await closeProcs(collectClosePids([started.pid]), {
        timeoutMs: timeouts.quitExitMs,
      });
      checks.push({
        name: 'graceful-quit-exited-without-force',
        ...closeResult,
        ok: closeResult.allExited,
      });
      if (!closeResult.allExited) {
        return {
          passed: false,
          label,
          installDir,
          checks,
          failureReason: `App did not exit after graceful close; remaining PIDs: ${closeResult.remainingPids.join(',')}`,
          ...collectDiagnostics(),
        };
      }

      let afterQuit = checkActiveInstallPayload(installDir, expectedHashes);
      let handoffSettled = afterQuit.mode !== 'versioned-generation';
      if (afterQuit.mode === 'versioned-generation') {
        // On flat->versioned migration, quit handoff (--launch 0) replaces <install>/Cairn.exe
        // with the outer launcher and moves retired flat dirs into <install>/retired/.
        try {
          await waitFor(
            () => {
              const cmp = checkActiveInstallPayload(installDir, expectedHashes);
              if (readVersionedHealthCommit(installDir, null).outcome === 'rolled-back') {
                return { rolledBack: true };
              }
              const settled =
                fs.existsSync(path.join(installDir, 'retired')) ||
                sha256File(exePath) !== initialExeHash;
              return cmp.ok && settled ? cmp : null;
            },
            {
              timeoutMs: Math.min(20_000, timeouts.quitExitMs),
              intervalMs: 500,
              description: `${label}: quit handoff settled and active generation payload matches candidate`,
            },
          );
          handoffSettled = true;
        } catch {
          handoffSettled = false;
        }
        afterQuit = checkActiveInstallPayload(installDir, expectedHashes);
      }
      checks.push({
        name: 'on-disk-files-match-candidate-after-quit',
        ...afterQuit,
        ...(afterQuit.mode === 'versioned-generation' ? { handoffSettled } : {}),
        relatedProcessesBeforeClose,
      });
      if (!afterQuit.ok) {
        return {
          passed: false,
          label,
          installDir,
          checks,
          failureReason: `Swap did not install candidate files: missing=${afterQuit.missing.slice(0, 10).join(', ')} mismatched=${afterQuit.mismatched.slice(0, 10).join(', ')}`,
          ...collectDiagnostics(),
        };
      }

      const relaunched = launch(exePath, {
        workDir: cwdDir,
        logPath: path.join(baseDir, 'relaunch.log'),
      });
      await sleepFn(timeouts.healthyRunMs);
      const runningAfterRelaunch = procsUnder(installDir);
      const aliveAfterHealthyRun = alive(relaunched.pid) && runningAfterRelaunch.length >= 1;
      checks.push({
        name: 'relaunched-new-version-stays-alive',
        ok: aliveAfterHealthyRun,
        pid: relaunched.pid,
        healthyMs: timeouts.healthyRunMs,
      });
      const activeAfterRelaunch = readActiveGenerationInfo(installDir);
      if (afterQuit.mode === 'versioned-generation' || activeAfterRelaunch) {
        const health = readVersionedHealthCommit(
          installDir,
          activeAfterRelaunch?.generation ?? afterQuit.generation,
        );
        checks.push({
          name: 'candidate-boot-health-committed',
          ...health,
          ok: health.committed,
        });
      }
      const closeRelaunched = await closeProcs(collectClosePids([relaunched.pid]), {
        timeoutMs: timeouts.quitExitMs,
      });
      checks.push({
        name: 'relaunched-app-closes-gracefully',
        ...closeRelaunched,
        ok: closeRelaunched.allExited,
      });
      const stillExpected = checkActiveInstallPayload(installDir, expectedHashes);
      checks.push({ name: 'files-still-candidate-after-relaunch', ...stillExpected });
      if (busyCtx) {
        const postHeartbeat = await waitForBusyHostHeartbeat({
          pid: busyCtx.workerChild.pid,
          heartbeatFile: busyCtx.heartbeatFile,
          alive,
          sleepFn,
          timeoutMs: BUSY_HOST_POST_SWAP_TIMEOUT_MS,
          pollIntervalMs: BUSY_HOST_POLL_INTERVAL_MS,
          minBeats: busyBeatsBeforeQuit + 1,
        });
        const evidence = evaluateBusyHostEvidence({
          beatsBeforeQuit: busyBeatsBeforeQuit,
          beatsAfterSwap: postHeartbeat.beats,
          workerAliveAfter: postHeartbeat.workerAlive,
          lockHolderAliveDuringSwap: alive(busyCtx.lockChild.pid),
        });
        checks.push(...evidence.checks);
      }
      const passed = checks.every((c) => c.ok);
      return {
        passed,
        label,
        installDir,
        checks,
        failureReason: passed ? null : 'Relaunch verification failed',
        ...(passed ? {} : collectDiagnostics()),
      };
    }

    try {
      const uia = uiaInvoke({
        processId: started.pid,
        workDir: baseDir,
        timeoutMs: timeouts.uiaInvokeMs,
      });
      checks.push({
        name: 'ui-invoke-restart-update',
        ok: true,
        ...summarizeUiaOutput(uia),
      });
    } catch (err) {
      const reason = String(err?.message || err).slice(0, 6000);
      checks.push({ name: 'ui-invoke-restart-update', ok: false, error: reason });
      return {
        passed: false,
        label,
        installDir,
        checks,
        failureReason: `UIAutomation update trigger failed: ${reason}`,
        ...collectDiagnostics(),
      };
    }

    try {
      await waitFor(
        () => {
          const comparison = checkActiveInstallPayload(installDir, expectedHashes);
          const running = procsUnder(installDir);
          if (!comparison.ok || running.length < 1) return null;
          if (comparison.mode === 'versioned-generation') {
            if (alive(started.pid) || running.some((item) => Number(item?.pid) === started.pid)) {
              return null;
            }
            const relaunchedApp = running.filter(
              (item) =>
                Number(item?.pid) !== started.pid &&
                !/^\.bootstrap-outer-/i.test(
                  String(item?.exeName ?? path.basename(String(item?.exePath ?? ''))),
                ),
            );
            if (relaunchedApp.length < 1) return null;
          }
          return { running };
        },
        {
          timeoutMs: timeouts.relaunchMs,
          intervalMs: 2000,
          description: 'manual update: installed files match candidate and updated app relaunched',
        },
      );
      checks.push({ name: 'manual-install-swapped-and-relaunched', ok: true });
    } catch (err) {
      const comparison = checkActiveInstallPayload(installDir, expectedHashes);
      checks.push({
        name: 'manual-install-swapped-and-relaunched',
        ...comparison,
        ok: false,
        error: err.message,
      });
    }

    await sleepFn(timeouts.healthyRunMs);
    const stillRunning = procsUnder(installDir);
    const stillExpected = checkActiveInstallPayload(installDir, expectedHashes);
    const versionedHealth =
      stillExpected.mode === 'versioned-generation'
        ? readVersionedHealthCommit(installDir, stillExpected.generation)
        : null;
    const manualHealthOk =
      stillRunning.length >= 1 &&
      stillExpected.ok &&
      (stillExpected.mode !== 'versioned-generation' || Boolean(versionedHealth?.committed));
    checks.push({
      name: 'manual-updated-version-healthy',
      ok: manualHealthOk,
      runningCount: stillRunning.length,
      missingCount: stillExpected.missing.length,
      mismatchedCount: stillExpected.mismatched.length,
      ...(stillExpected.mode === 'versioned-generation'
        ? {
            mode: stillExpected.mode,
            generation: stillExpected.generation,
            committed: versionedHealth?.committed ?? false,
            pendingBootExists: versionedHealth?.pendingBootExists ?? null,
            outcome: versionedHealth?.outcome ?? null,
          }
        : {}),
    });
    const closeResult = await closeProcs(collectClosePids(stillRunning.map((item) => item.pid)), {
      timeoutMs: timeouts.quitExitMs,
    });
    checks.push({ name: 'manual-updated-app-closes-gracefully', ok: closeResult.allExited });
    const passed = checks.every((c) => c.ok);
    return {
      passed,
      label,
      installDir,
      checks,
      failureReason: passed ? null : 'Manual installAndRestart path failed one or more checks',
      ...(passed ? {} : collectDiagnostics()),
    };
  } finally {
    if (busyCtx) {
      for (const child of [busyCtx.workerChild, busyCtx.lockChild]) {
        try {
          child?.kill?.();
        } catch {
          // Helper already exited.
        }
      }
    }
    const live = procsUnder(installDir).map((item) => item.pid);
    if (live.length > 0) await closeProcs(live, { timeoutMs: 30_000 });
  }
}

export async function runCandidateOnlyCheck({
  opts,
  server,
  candidateAppRoot,
  publicKey,
  deps = {},
}) {
  const launch = deps.launchApp ?? launchApp;
  const alive = deps.isPidAlive ?? isPidAlive;
  const sleepFn = deps.sleep ?? sleep;
  const closeProcs = deps.gracefulCloseProcesses ?? gracefulCloseProcesses;
  const installDir = candidateAppRoot;
  const exePath = path.join(installDir, 'Cairn.exe');
  pointInstallAtLocalServer(installDir, server.baseUrl, { publicKey });
  const cwdDir = path.join(opts.workDir, 'candidate-only-cwd');
  fs.mkdirSync(cwdDir, { recursive: true });
  const started = launch(exePath, {
    workDir: cwdDir,
    logPath: path.join(opts.workDir, 'candidate.log'),
  });
  await sleepFn(DEFAULT_TIMEOUTS.candidateLaunchMs);
  const isAlive = alive(started.pid);
  let closePids = [started.pid];
  try {
    const procsUnder = deps.findProcessesUnder ?? ((dir) => findProcessesUnder(dir));
    const extra = procsUnder(installDir)
      .map((p) => Number(p?.pid))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
    closePids = [...new Set([started.pid, ...extra])];
  } catch {
    // Fall back to launched PID if enumeration fails.
  }
  const closeResult = await closeProcs(closePids, { timeoutMs: 60_000 });
  return {
    passed: isAlive && closeResult.allExited,
    label: 'candidate-only',
    installDir,
    skipReason: opts.skipReason,
    checks: [
      { name: 'candidate-launches', ok: isAlive, pid: started.pid },
      { name: 'candidate-closes-gracefully', ok: closeResult.allExited },
    ],
    failureReason: isAlive && closeResult.allExited ? null : 'Candidate self-check failed',
  };
}

export async function executeSmoke(argv, deps = {}) {
  const opts = parseSmokeArgs(argv);
  const workDir = path.resolve(opts.workDir);
  if (workDir === path.parse(workDir).root || workDir === path.resolve(opts.repoRoot)) {
    throw new Error(`Refusing unsafe --work-dir: ${workDir}`);
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  const summary = {
    passed: false,
    mode: opts.mode,
    toVersion: null,
    skippedNMinus1: null,
    syntheticPrevious: Boolean(opts.syntheticPrevious),
    httpRequests: 0,
    results: [],
    failureReason: null,
  };

  let server = null;
  try {
    const extract = deps.extractZip ?? extractZip;
    const buildManifest = deps.buildUpdateManifest ?? buildUpdateManifest;
    const detectVersion = deps.detectCandidateVersion ?? detectCandidateVersion;
    const stampEntry = deps.prepareManifestEntry ?? prepareStampedManifestEntry;
    const candidateExtractDir = path.join(workDir, 'candidate-reference');
    extract(opts.candidateZip, candidateExtractDir);
    const candidateAppRoot = locatePackagedAppRoot(candidateExtractDir);
    const candidateVersion = detectVersion({
      candidateZip: opts.candidateZip,
      candidateAppRoot,
    });
    const expectedHashes = computeRelativeSha256Map(candidateAppRoot);

    const manifestDir = path.join(workDir, 'manifest');
    fs.mkdirSync(manifestDir, { recursive: true });
    server = await createLocalUpdateServer({ manifestDir, archivePath: opts.candidateZip });
    const notesFile = path.join(workDir, 'release-notes.md');
    fs.writeFileSync(notesFile, 'Windows N-1 to N upgrade gate smoke test\n', 'utf8');

    let keyFile = opts.keyFile;
    let publicKey;
    if (opts.ephemeralKey) {
      // Local isolated testing only (never used by production release gate jobs):
      // generates an ephemeral keypair with `nsh keygen` and trusts it on the test copy.
      const run = deps.runCommand ?? runCommand;
      const keyBase = path.join(workDir, 'ephemeral-update-key');
      run(opts.nshBin, ['keygen', keyBase], { cwd: opts.repoRoot, timeoutMs: 30_000 });
      keyFile = `${keyBase}.secret`;
      publicKey = fs.readFileSync(`${keyBase}.pub`, 'utf8').trim();
    }

    const stampedEntry = stampEntry({
      entry: opts.entry,
      repoRoot: opts.repoRoot,
      version: candidateVersion,
      targetDir: path.join(workDir, 'manifest-entry'),
      updaterPublicKey: opts.ephemeralKey ? publicKey : undefined,
    });

    buildManifest({
      candidateZip: opts.candidateZip,
      keyFile,
      entry: path.resolve(stampedEntry.entryPath),
      manifestDir,
      notesFile,
      baseUrl: server.baseUrl,
      nshBin: opts.nshBin,
      repoRoot: opts.repoRoot,
    });
    summary.toVersion = readManifestVersion(manifestDir);
    if (summary.toVersion !== candidateVersion) {
      throw new Error(
        `latest.json version ${summary.toVersion} does not match candidate version ${candidateVersion}`,
      );
    }

    if (opts.mode === 'candidate-only') {
      summary.skippedNMinus1 = opts.skipReason;
      log(`Skipping N-1 -> N explicitly: ${opts.skipReason}`);
      summary.results.push(
        await (deps.runCandidateOnlyCheck ?? runCandidateOnlyCheck)({
          opts,
          server,
          candidateAppRoot,
          publicKey,
          deps,
        }),
      );
    } else {
      const runPath = deps.runOneInstallPath ?? runOneInstallPath;
      let syntheticAppRoot = null;
      if (opts.syntheticPrevious) {
        syntheticAppRoot = prepareSyntheticPreviousAppRoot(
          candidateAppRoot,
          path.join(workDir, 'synthetic-previous-source', 'app'),
          '0.0.1',
        );
      }
      if (opts.syntheticPrevious && opts.skipReason.trim()) {
        summary.skippedNMinus1 = opts.skipReason;
      }
      const runPathSafely = async (label, action, overrides = {}) => {
        try {
          return await runPath({
            label,
            action,
            opts: overrides.workDir ? { ...opts, workDir: overrides.workDir } : opts,
            server,
            expectedHashes,
            publicKey,
            syntheticAppRoot:
              overrides.syntheticAppRoot !== undefined
                ? overrides.syntheticAppRoot
                : syntheticAppRoot,
            ...(overrides.busyHost ? { busyHost: true } : {}),
            deps,
          });
        } catch (err) {
          return {
            label,
            action,
            passed: false,
            failureReason: err?.message ?? String(err),
            failureType: err?.name ?? 'Error',
            checks: [],
          };
        }
      };
      if (opts.mode === 'both' || opts.mode === 'quit') {
        summary.results.push(await runPathSafely('quit-to-install', 'quit'));
      }
      if (opts.mode === 'both' || opts.mode === 'manual') {
        summary.results.push(await runPathSafely('manual-restart', 'manual'));
      }
      if (opts.mode === 'busy-host') {
        summary.results.push(
          await runPathSafely(BUSY_HOST_SCENARIO_LABEL, 'quit', { busyHost: true }),
        );
      }
      const realPassed = summary.results.length > 0 && summary.results.every((item) => item.passed);
      const realFailureReason = realPassed
        ? null
        : summary.results
            .filter((item) => !item.passed)
            .map((item) => `${item.label}: ${item.failureReason || 'failed'}`)
            .join('; ');
      summary.passed = realPassed;
      summary.failureReason = realFailureReason;

      if (!realPassed && !opts.syntheticPrevious && opts.requirePreviousFloor) {
        const previousVersion = opts.previousVersion || extractVersionFromZipName(opts.previousZip);
        log(
          `Published N-1 (${previousVersion || 'unknown'}) failed to upgrade; running candidate self-update positive control (floor=${opts.requirePreviousFloor})`,
        );
        const positiveControlRoot = prepareSyntheticPreviousAppRoot(
          candidateAppRoot,
          path.join(workDir, 'positive-control-source', 'app'),
          '0.0.1',
        );
        const positiveWorkDir = path.join(workDir, 'positive-control');
        const positiveControlResults = [];
        if (opts.mode === 'both' || opts.mode === 'quit') {
          positiveControlResults.push(
            await runPathSafely('quit-to-install', 'quit', {
              workDir: positiveWorkDir,
              syntheticAppRoot: positiveControlRoot,
            }),
          );
        }
        if (opts.mode === 'both' || opts.mode === 'manual') {
          positiveControlResults.push(
            await runPathSafely('manual-restart', 'manual', {
              workDir: positiveWorkDir,
              syntheticAppRoot: positiveControlRoot,
            }),
          );
        }
        if (opts.mode === 'busy-host') {
          positiveControlResults.push(
            await runPathSafely(BUSY_HOST_SCENARIO_LABEL, 'quit', {
              workDir: positiveWorkDir,
              syntheticAppRoot: positiveControlRoot,
              busyHost: true,
            }),
          );
        }
        const syntheticPassed =
          positiveControlResults.length > 0 && positiveControlResults.every((item) => item.passed);
        const outcome = classifyUpgradeGateOutcome({
          realPassed,
          syntheticPassed,
          previousVersion,
          requirePreviousFloor: opts.requirePreviousFloor,
        });
        summary.positiveControl = { passed: syntheticPassed, results: positiveControlResults };
        summary.policy = {
          code: outcome.code,
          previousVersion,
          requirePreviousFloor: opts.requirePreviousFloor,
          reason: outcome.reason,
        };
        summary.passed = outcome.action === 'pass';
        summary.failureReason = summary.passed
          ? null
          : `${outcome.reason} Real N-1 failure: ${realFailureReason}`;
        if (summary.passed) {
          const flatWarning = outcome.warning.replace(/\r?\n/g, ' ');
          log(`::warning title=Windows upgrade gate pre-floor N-1 warning::${flatWarning}`);
          log(`POSITIVE CONTROL PASSED: ${outcome.reason}`);
          if (process.env.GITHUB_STEP_SUMMARY) {
            const lines = [
              '## Windows upgrade gate: pre-floor N-1 warning (policy non-blocking)',
              '',
              `> ${outcome.warning}`,
              '',
              `- Candidate version: \`${summary.toVersion}\``,
              `- Published N-1 version: \`${previousVersion}\` (< floor \`${opts.requirePreviousFloor}\`)`,
              `- Policy code: \`${outcome.code}\` (no workflow \`continue-on-error\`; policy decision inside script)`,
              `- Positive control (candidate code self-update from 0.0.1): **${syntheticPassed ? 'PASS' : 'FAIL'}**`,
              '',
              '### Real published N-1 failures recorded (evidence retained)',
              ...summary.results
                .filter((item) => !item.passed)
                .map((item) => `- **${item.label}**: ${item.failureReason}`),
              '',
            ].join('\n');
            try {
              fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines}\n`, 'utf8');
            } catch (err) {
              log(`could not write GITHUB_STEP_SUMMARY: ${err.message}`);
            }
          }
        }
      }
    }
    summary.httpRequests = server.requests.length;
    if (!summary.policy) {
      summary.passed = summary.results.length > 0 && summary.results.every((item) => item.passed);
      if (!summary.passed) {
        summary.failureReason = summary.results
          .filter((item) => !item.passed)
          .map((item) => `${item.label}: ${item.failureReason || 'failed'}`)
          .join('; ');
      }
    }
  } catch (err) {
    summary.failureReason = String(err?.message || err);
  } finally {
    if (server) await server.close();
    if (deps.cleanupProcesses) await deps.cleanupProcesses(workDir);
    else await cleanupProcessesInside(workDir);
    closeTrackedAppChildren();
  }

  fs.writeFileSync(
    path.join(workDir, 'summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8',
  );
  return summary;
}

async function main() {
  const argv = process.argv.slice(2);
  try {
    const summary = await executeSmoke(argv);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    process.exitCode = summary.passed ? 0 : 1;
  } catch (err) {
    const failure = { passed: false, failureReason: String(err?.message || err) };
    process.stdout.write(`${JSON.stringify(failure)}\n`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
