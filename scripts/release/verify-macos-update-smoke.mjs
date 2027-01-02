#!/usr/bin/env node

/**
 * Real macOS N-1 -> N .app update smoke test used by release workflows before
 * any latest.json manifest is published. Serves a signed local manifest and
 * candidate archive over 127.0.0.1 so tests never touch production URLs.
 *
 * Stdout is reserved for one JSON summary line; progress logs go to stderr.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs, { realpathSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The same keys as in verify-windows-update-smoke.mjs; a test keeps them equal. The release jobs
 * check out only the script they run, so this file imports nothing from the repository. */
export const QUIT_ON_CLOSE_STORAGE = {
  'cairn.release-check.quit-on-close': '1',
  'cairn.close-behavior.v1': 'quit',
};

export const DEFAULT_TIMEOUTS = Object.freeze({
  stageMs: 180_000,
  quitExitMs: 60_000,
  installSettleMs: 30_000,
  healthyRunMs: 10_000,
});

const ACTIVE_CHILDREN = new Set();

function log(message) {
  process.stderr.write(`[verify-macos-update] ${message}\n`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate,
  { timeoutMs, intervalMs = 500, description = 'condition' },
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

export function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function compareSemver(a, b) {
  const parse = (raw) =>
    String(raw ?? '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function parseInfoPlistVersion(plistXml) {
  const marker = '<key>CFBundleShortVersionString</key>';
  const idx = String(plistXml ?? '').indexOf(marker);
  if (idx === -1) return '';
  const tail = String(plistXml).slice(idx + marker.length);
  const match = /<string>\s*([^<]+?)\s*<\/string>/.exec(tail);
  return match ? match[1].trim() : '';
}

export function rewriteInfoPlistVersion(plistXml, nextVersion) {
  const marker = '<key>CFBundleShortVersionString</key>';
  const src = String(plistXml ?? '');
  const idx = src.indexOf(marker);
  if (idx === -1) {
    throw new Error('Info.plist is missing CFBundleShortVersionString');
  }
  const head = src.slice(0, idx + marker.length);
  const tail = src.slice(idx + marker.length);
  if (!/<string>[^<]*<\/string>/.test(tail)) {
    throw new Error('Info.plist CFBundleShortVersionString value tag not found');
  }
  return head + tail.replace(/<string>[^<]*<\/string>/, `<string>${nextVersion}</string>`);
}

export function rewriteUpdaterConfigForLocalManifest(config, baseUrl, publicKey) {
  const manifestUrl = `${baseUrl.replace(/\/+$/, '')}/latest.json`;
  const next = {
    ...config,
    url: manifestUrl,
    channels: {
      stable: manifestUrl,
      'stable-mirror': manifestUrl,
      canary: manifestUrl,
      'canary-mirror': manifestUrl,
      mirror: manifestUrl,
    },
  };
  if (typeof publicKey === 'string' && publicKey.trim() !== '') {
    next.publicKey = publicKey.trim();
  }
  return next;
}

export function parseHttpRange(rangeHeader, totalSize) {
  if (!rangeHeader)
    return { partial: false, start: 0, end: Math.max(0, totalSize - 1), invalid: false };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match) return { partial: false, start: 0, end: 0, invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return { partial: false, start: 0, end: 0, invalid: true };
  if (rawStart === '') {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0)
      return { partial: false, start: 0, end: 0, invalid: true };
    const start = Math.max(0, totalSize - suffix);
    return { partial: true, start, end: totalSize - 1, invalid: false };
  }
  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd === '' ? totalSize - 1 : Math.min(totalSize - 1, Number.parseInt(rawEnd, 10));
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start > end ||
    start >= totalSize
  ) {
    return { partial: false, start: 0, end: 0, invalid: true };
  }
  return { partial: true, start, end, invalid: false };
}

function mergeIntervals(intervals) {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i];
    const last = out[out.length - 1];
    if (s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function intervalsCoverFull(intervals, totalSize) {
  if (totalSize <= 0) return false;
  const merged = mergeIntervals(intervals);
  return merged.length === 1 && merged[0][0] === 0 && merged[0][1] >= totalSize - 1;
}

export async function createLocalUpdateServer({ manifestDir, archivePath }) {
  const resolvedManifestDir = path.resolve(manifestDir);
  const resolvedArchive = path.resolve(archivePath);
  const roots = [resolvedManifestDir, path.dirname(resolvedArchive)];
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
    const entry = { method: req.method, path: pathname, status, finished: false };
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
    stream.on('error', () => res.destroy());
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
    timeout: options.timeoutMs ?? 120_000,
    cwd: options.cwd,
    env: options.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`${command} failed to run: ${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(
      `${command} exited with ${result.status}\nstdout:\n${String(result.stdout ?? '').slice(-1500)}` +
        `\nstderr:\n${String(result.stderr ?? '').slice(-1500)}`,
    );
  }
  return result;
}

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeBundleContentsSha256Map(appBundle) {
  const rootDir = path.join(path.resolve(appBundle), 'Contents');
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel.startsWith('.Contents-old-') || rel.startsWith('.cairn-update-stage-')) continue;
        walk(full);
      } else if (entry.isFile()) {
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

export function locateMacosAppBundle(extractDir) {
  const matches = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.endsWith('.app') && fs.existsSync(path.join(full, 'Contents', 'MacOS'))) {
        matches.push(full);
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(path.resolve(extractDir), 0);
  matches.sort((a, b) => a.length - b.length);
  if (matches.length === 0) {
    throw new Error(`Could not find macOS .app bundle inside ${extractDir}`);
  }
  return matches[0];
}

export function findMacosUpdaterConfigPath(appBundle) {
  const candidates = [
    path.join(appBundle, 'Contents', 'Resources', 'nsh', 'assets', 'nsh-updater.json'),
    path.join(appBundle, 'Contents', 'Resources', 'assets', 'nsh-updater.json'),
    path.join(appBundle, 'Contents', 'Resources', 'nsh-updater.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`nsh-updater.json not found in ${appBundle}`);
}

export function readMacosBundleVersion(appBundle) {
  const plistPath = path.join(appBundle, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) return '';
  return parseInfoPlistVersion(fs.readFileSync(plistPath, 'utf8'));
}

export function parseSmokeArgs(argv) {
  const opts = {
    candidateArchive: '',
    previousArchive: '',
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
      case '--candidate-archive':
        opts.candidateArchive = take(flag);
        break;
      case '--previous-archive':
        opts.previousArchive = take(flag);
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
  if (!opts.candidateArchive) throw new Error('Missing --candidate-archive');
  if (!opts.keyFile && !opts.ephemeralKey) {
    throw new Error('Missing --key-file (or pass --ephemeral-key)');
  }
  if (!opts.workDir) throw new Error('Missing --work-dir');
  if (!['both', 'quit', 'busy-helper', 'candidate-only'].includes(opts.mode)) {
    throw new Error(`Invalid --mode: ${opts.mode}`);
  }
  if (opts.mode !== 'candidate-only' && !opts.previousArchive && !opts.syntheticPrevious) {
    throw new Error(
      '--previous-archive is required unless --mode candidate-only or --synthetic-previous',
    );
  }
  if (opts.mode === 'candidate-only' && !opts.skipReason.trim()) {
    throw new Error('--mode candidate-only requires a non-empty --skip-reason');
  }
  if (!Number.isFinite(opts.stageTimeoutMs) || opts.stageTimeoutMs <= 0) {
    throw new Error(`Invalid --stage-timeout-ms: ${opts.stageTimeoutMs}`);
  }
  if (opts.previousVersion && opts.requirePreviousFloor) {
    if (compareSemver(opts.previousVersion, opts.requirePreviousFloor) < 0) {
      throw new Error(
        `Previous version ${opts.previousVersion} is below required floor ${opts.requirePreviousFloor}`,
      );
    }
  }
  return opts;
}

export function buildIsolatedMacosEnv(workDir, baseEnv = process.env) {
  const resolved = path.resolve(workDir);
  const homeDir = path.join(resolved, 'home');
  const dataDir = path.join(resolved, 'profile', 'cairn-data');
  const xdgConfig = path.join(resolved, 'profile', 'config');
  const tmpDir = path.join(resolved, 'tmp');
  for (const dir of [homeDir, dataDir, xdgConfig, tmpDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    ...baseEnv,
    HOME: homeDir,
    CAIRN_DESKTOP_DATA_DIR: dataDir,
    XDG_CONFIG_HOME: xdgConfig,
    TMPDIR: tmpDir,
  };
}

function seedIsolatedPreferences(env) {
  const appSupport = path.join(env.HOME, 'Library', 'Application Support');
  for (const folder of ['dev.cairn.nsh', 'com.xiechimon.cairn', 'Cairn']) {
    const file = path.join(appSupport, folder, 'storage.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(QUIT_ON_CLOSE_STORAGE), 'utf8');
  }
  const sentinelPath = path.join(env.CAIRN_DESKTOP_DATA_DIR, 'smoke-user-sentinel.json');
  fs.writeFileSync(sentinelPath, JSON.stringify({ marker: 'preserve-me' }), 'utf8');
  return sentinelPath;
}

export function findIntentFilesUnder(homeDir, pid) {
  const found = [];
  const targetName = pid ? `macos-quit-handoff-${pid}.intent` : '';
  const walk = (dir, depth) => {
    if (depth > 5 || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith('macos-quit-handoff-') &&
        entry.name.endsWith('.intent') &&
        (!targetName || entry.name === targetName)
      ) {
        found.push(full);
      }
    }
  };
  walk(path.join(homeDir, 'Library', 'Application Support'), 0);
  return found;
}

export function listLeftoverArtifacts(appBundle) {
  const parent = path.dirname(path.resolve(appBundle));
  const leftovers = [];
  for (const dir of [parent, path.resolve(appBundle)]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.cairn-update-stage-') || name.startsWith('.Contents-old-')) {
        leftovers.push(path.join(dir, name));
      }
    }
  }
  return leftovers;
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

export function findProcessesForBundle(appBundle) {
  const resolved = path.resolve(appBundle);
  const res = runCommand('pgrep', ['-f', `${resolved}/Contents/MacOS/`], {
    allowFail: true,
    timeoutMs: 10_000,
  });
  return String(res.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

function generateEphemeralSigningKey(workDir, nshBin, repoRoot) {
  const keyBase = path.join(workDir, 'ephemeral-update-key');
  runCommand(nshBin, ['keygen', keyBase], { cwd: repoRoot, timeoutMs: 30_000 });
  const keyFile = `${keyBase}.secret`;
  const publicKey = fs.readFileSync(`${keyBase}.pub`, 'utf8').trim();
  if (!fs.existsSync(keyFile) || !publicKey) {
    throw new Error(`nsh keygen did not produce ${keyFile} and ${keyBase}.pub`);
  }
  return { keyFile, publicKey };
}

function buildManifestWithNsh({
  repoRoot,
  entry,
  version,
  candidateArchive,
  baseUrl,
  keyFile,
  publicKey,
  outDir,
  nshBin,
}) {
  const entryAbs = path.resolve(repoRoot, entry);
  const srcConfig = JSON.parse(fs.readFileSync(path.join(entryAbs, 'nsh.json'), 'utf8'));
  const stageEntry = path.join(outDir, 'manifest-entry');
  fs.mkdirSync(stageEntry, { recursive: true });
  const cfg = { ...srcConfig, version };
  if (publicKey) cfg.updater = { ...(cfg.updater ?? {}), publicKey };
  const entryPath = path.join(stageEntry, 'App.tsx');
  fs.writeFileSync(path.join(stageEntry, 'nsh.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    entryPath,
    '// Manifest-only entry placeholder; nsh update-manifest only reads sibling nsh.json.\nexport {};\n',
    'utf8',
  );

  const notesFile = path.join(outDir, 'release-notes.md');
  fs.writeFileSync(notesFile, 'macOS N-1 to N upgrade gate smoke test\n', 'utf8');
  const manifestDir = path.join(outDir, 'manifest');
  fs.mkdirSync(manifestDir, { recursive: true });
  runCommand(
    nshBin,
    [
      'update-manifest',
      path.resolve(candidateArchive),
      '--entry',
      path.resolve(entryPath),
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
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.version !== version) {
    throw new Error(`latest.json version ${manifest.version} does not match expected ${version}`);
  }
  return manifestDir;
}

function preparePreviousBundle({ sourceArchive, destDir, baseUrl, publicKey, syntheticVersion }) {
  fs.mkdirSync(destDir, { recursive: true });
  runCommand('tar', ['-xf', path.resolve(sourceArchive), '-C', destDir], { timeoutMs: 120_000 });
  const appBundle = locateMacosAppBundle(destDir);
  if (syntheticVersion) {
    const plistPath = path.join(appBundle, 'Contents', 'Info.plist');
    fs.writeFileSync(
      plistPath,
      rewriteInfoPlistVersion(fs.readFileSync(plistPath, 'utf8'), syntheticVersion),
      'utf8',
    );
  }
  const updaterPath = findMacosUpdaterConfigPath(appBundle);
  const current = JSON.parse(fs.readFileSync(updaterPath, 'utf8'));
  const next = rewriteUpdaterConfigForLocalManifest(current, baseUrl, publicKey);
  if (syntheticVersion) next.version = syntheticVersion;
  fs.writeFileSync(updaterPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  if (syntheticVersion) {
    const resDir = path.join(appBundle, 'Contents', 'Resources');
    for (const rel of [
      'nsh/app.json',
      'nsh/nsh.json',
      'app.json',
      'nsh.json',
      'nsh/assets/nsh-updater.json',
      'assets/nsh-updater.json',
      'nsh-updater.json',
    ]) {
      const target = path.join(resDir, rel);
      if (path.resolve(target) === path.resolve(updaterPath) || !fs.existsSync(target)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fs.writeFileSync(
            target,
            `${JSON.stringify({ ...parsed, version: syntheticVersion }, null, 2)}\n`,
            'utf8',
          );
        }
      } catch {
        // Ignore non-JSON optional manifest files.
      }
    }
  }
  runCommand('xattr', ['-dr', 'com.apple.quarantine', appBundle], { allowFail: true });
  runCommand('codesign', ['--force', '--deep', '--sign', '-', appBundle], { timeoutMs: 60_000 });
  return appBundle;
}

function launchMacosBundle(appBundle, env, logPath) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, 'a');
  const exe = path.join(appBundle, 'Contents', 'MacOS', 'Cairn');
  const child = spawn(exe, [], {
    cwd: path.dirname(appBundle),
    env,
    stdio: ['ignore', fd, fd],
    detached: false,
  });
  fs.closeSync(fd);
  ACTIVE_CHILDREN.add(child);
  child.on('exit', () => ACTIVE_CHILDREN.delete(child));
  return child;
}

function spawnBusyExternalWorker(baseDir) {
  const dir = path.join(baseDir, 'external-busy-worker');
  fs.mkdirSync(dir, { recursive: true });
  const heartbeatFile = path.join(dir, 'heartbeat.log');
  fs.writeFileSync(heartbeatFile, '', 'utf8');
  const child = spawn(
    'node',
    [
      '-e',
      `const fs=require('fs');const f=${JSON.stringify(heartbeatFile)};` +
        "let i=0;setInterval(()=>{fs.appendFileSync(f,'beat-'+i+'\\n');i++;},300);",
    ],
    { stdio: 'ignore' },
  );
  const countBeats = () => {
    try {
      return fs.readFileSync(heartbeatFile, 'utf8').split(/\r?\n/).filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  return { child, heartbeatFile, countBeats };
}

async function runScenario({
  label,
  opts,
  expectedVersion,
  expectedHashes,
  keyFile,
  publicKey,
  busyHelper,
}) {
  const baseDir = path.join(path.resolve(opts.workDir), label);
  fs.rmSync(baseDir, { recursive: true, force: true });
  fs.mkdirSync(baseDir, { recursive: true });
  const env = buildIsolatedMacosEnv(baseDir);
  const sentinelPath = seedIsolatedPreferences(env);
  const checks = [];
  let server = null;
  let worker = null;

  try {
    const manifestDir = path.join(baseDir, 'manifest');
    fs.mkdirSync(manifestDir, { recursive: true });
    server = await createLocalUpdateServer({
      manifestDir,
      archivePath: opts.candidateArchive,
    });
    buildManifestWithNsh({
      repoRoot: opts.repoRoot,
      entry: opts.entry,
      version: expectedVersion,
      candidateArchive: path.resolve(opts.candidateArchive),
      baseUrl: server.baseUrl,
      keyFile,
      publicKey,
      outDir: baseDir,
      nshBin: opts.nshBin,
    });

    const appBundle = preparePreviousBundle({
      sourceArchive: opts.previousArchive || opts.candidateArchive,
      destDir: path.join(baseDir, 'install'),
      baseUrl: server.baseUrl,
      publicKey,
      syntheticVersion: opts.previousArchive ? '' : '0.0.1',
    });
    const inoBefore = fs.statSync(appBundle).ino;
    const staleDir = path.join(path.dirname(appBundle), '.Contents-old-stale-legacy');
    if (busyHelper) {
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(path.join(staleDir, 'stale.bin'), 'leftover', 'utf8');
      worker = spawnBusyExternalWorker(baseDir);
      await waitFor(() => worker.countBeats() >= 2, {
        timeoutMs: 10_000,
        intervalMs: 200,
        description: `${label}: busy worker starts beating`,
      });
    }

    const child = launchMacosBundle(appBundle, env, path.join(baseDir, 'app-prev.log'));
    const oldPid = child.pid;
    log(`${label}: launched N-1 pid=${oldPid} at ${appBundle}`);

    await waitFor(
      () => server.archiveServedFully() && findIntentFilesUnder(env.HOME, oldPid).length > 0,
      {
        timeoutMs: opts.stageTimeoutMs,
        intervalMs: 500,
        description: `${label}: archive downloaded and macOS quit handoff intent recorded`,
      },
    );
    checks.push({ name: 'downloaded-and-scheduled-quit-handoff', ok: true });

    const beatsBeforeQuit = worker ? worker.countBeats() : 0;
    process.kill(oldPid, 'SIGTERM');
    await waitFor(() => !isPidAlive(oldPid), {
      timeoutMs: DEFAULT_TIMEOUTS.quitExitMs,
      intervalMs: 250,
      description: `${label}: old PID ${oldPid} exited gracefully`,
    });
    checks.push({ name: 'graceful-quit-exited', ok: true, oldPid });

    await waitFor(
      () =>
        readMacosBundleVersion(appBundle) === expectedVersion &&
        findIntentFilesUnder(env.HOME, oldPid).length === 0,
      {
        timeoutMs: DEFAULT_TIMEOUTS.installSettleMs,
        intervalMs: 250,
        description: `${label}: upgraded Info.plist version == ${expectedVersion}`,
      },
    );
    const inoAfter = fs.statSync(appBundle).ino;
    checks.push({
      name: 'bundle-inode-preserved',
      ok: inoBefore === inoAfter,
      inoBefore,
      inoAfter,
    });

    const actualHashes = computeBundleContentsSha256Map(appBundle);
    const hashCmp = compareHashMaps(actualHashes, expectedHashes);
    checks.push({ name: 'contents-sha256-matches-candidate', ...hashCmp });

    const unexpectedProcs = findProcessesForBundle(appBundle);
    checks.push({
      name: 'no-unwanted-relaunch-after-quit',
      ok: unexpectedProcs.length === 0,
      pids: unexpectedProcs,
    });

    const leftovers = listLeftoverArtifacts(appBundle).filter((p) => p !== staleDir);
    checks.push({
      name: 'no-leftover-stage-or-backup-dirs',
      ok: leftovers.length === 0,
      leftovers,
    });

    const codesign = runCommand('codesign', ['--verify', '--deep', '--strict', appBundle], {
      allowFail: true,
    });
    checks.push({ name: 'codesign-verify-strict', ok: codesign.status === 0 });
    checks.push({ name: 'user-sentinel-preserved', ok: fs.existsSync(sentinelPath) });

    if (worker) {
      await sleep(1000);
      const beatsAfter = worker.countBeats();
      checks.push({
        name: 'busy-external-worker-uninterrupted',
        ok: isPidAlive(worker.child.pid) && beatsAfter > beatsBeforeQuit,
        beatsBeforeQuit,
        beatsAfter,
      });
    }

    const relaunched = launchMacosBundle(appBundle, env, path.join(baseDir, 'app-new.log'));
    await sleep(DEFAULT_TIMEOUTS.healthyRunMs);
    const aliveHealthy = isPidAlive(relaunched.pid);
    checks.push({ name: 'manual-relaunch-healthy', ok: aliveHealthy, pid: relaunched.pid });
    if (aliveHealthy) {
      process.kill(relaunched.pid, 'SIGTERM');
      await waitFor(() => !isPidAlive(relaunched.pid), {
        timeoutMs: DEFAULT_TIMEOUTS.quitExitMs,
        intervalMs: 250,
        description: `${label}: relaunched app exited gracefully`,
      });
    }

    const passed = checks.every((c) => c.ok);
    return {
      label,
      passed,
      expectedVersion,
      actualVersion: readMacosBundleVersion(appBundle),
      checks,
    };
  } finally {
    if (worker?.child && isPidAlive(worker.child.pid)) {
      worker.child.kill('SIGTERM');
    }
    if (server) await server.close();
  }
}

async function main() {
  const opts = parseSmokeArgs(process.argv.slice(2));
  const workDir = path.resolve(opts.workDir);
  fs.mkdirSync(workDir, { recursive: true });

  const candidateExtract = path.join(workDir, 'candidate-extract');
  fs.rmSync(candidateExtract, { recursive: true, force: true });
  fs.mkdirSync(candidateExtract, { recursive: true });
  runCommand('tar', ['-xf', path.resolve(opts.candidateArchive), '-C', candidateExtract], {
    timeoutMs: 120_000,
  });
  const candidateBundle = locateMacosAppBundle(candidateExtract);
  const expectedVersion = readMacosBundleVersion(candidateBundle);
  if (!expectedVersion) throw new Error('Candidate .app is missing CFBundleShortVersionString');
  const expectedHashes = computeBundleContentsSha256Map(candidateBundle);

  if (opts.mode === 'candidate-only') {
    const summary = {
      passed: true,
      platform: 'macos',
      mode: opts.mode,
      expectedVersion,
      skipReason: opts.skipReason,
      scenarios: [],
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return;
  }

  let keyFile = opts.keyFile ? path.resolve(opts.keyFile) : '';
  let publicKey;
  if (opts.ephemeralKey) {
    const generated = generateEphemeralSigningKey(workDir, opts.nshBin, opts.repoRoot);
    keyFile = generated.keyFile;
    publicKey = generated.publicKey;
  }

  const scenarios = [];
  if (opts.mode === 'both' || opts.mode === 'quit') {
    scenarios.push(
      await runScenario({
        label: 'quit',
        opts,
        expectedVersion,
        expectedHashes,
        keyFile,
        publicKey,
        busyHelper: false,
      }),
    );
  }
  if (opts.mode === 'both' || opts.mode === 'busy-helper') {
    scenarios.push(
      await runScenario({
        label: 'busy-helper',
        opts,
        expectedVersion,
        expectedHashes,
        keyFile,
        publicKey,
        busyHelper: true,
      }),
    );
  }

  const passed = scenarios.every((s) => s.passed);
  const summary = {
    passed,
    platform: 'macos',
    mode: opts.mode,
    expectedVersion,
    previousMode: opts.previousArchive ? 'real-previous' : 'synthetic-previous',
    skipReason: opts.skipReason || null,
    scenarios,
  };
  fs.writeFileSync(
    path.join(workDir, 'summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8',
  );
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (!passed) process.exit(1);
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));

if (isMain) {
  main().catch((err) => {
    log(`FATAL: ${err?.stack || err}`);
    process.stdout.write(
      `${JSON.stringify({ passed: false, error: String(err?.message || err) })}\n`,
    );
    process.exit(1);
  });
}
