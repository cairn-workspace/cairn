#!/usr/bin/env node
// Stage `<install>` versioned layout + compile the tiny outer launcher (#7934 C2).
// Invoked at ISCC compile time by scripts/release/cairn-windows.iss via ISPP Exec.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const RESERVED_STEMS = new Set(['CON', 'PRN', 'AUX', 'NUL']);

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeContentHashHex(rootDir) {
  const relFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel === 'state' || rel === 'versions' || rel.startsWith('.nsh-updater-')) continue;
        walk(full);
      } else if (entry.isFile() && !/^unins\d*\./i.test(entry.name)) {
        relFiles.push(rel);
      }
    }
  };
  walk(rootDir);
  relFiles.sort();
  const digest = crypto.createHash('sha256');
  for (const rel of relFiles) {
    digest.update(`${rel}:${sha256File(path.join(rootDir, rel))}\n`);
  }
  return digest.digest('hex');
}

export function formatGenerationId(version, contentHash) {
  const cleanVersion = String(version ?? '')
    .trim()
    .replace(/^v/, '');
  if (!cleanVersion || !/^[A-Za-z0-9._-]+$/.test(cleanVersion)) {
    throw new Error(`invalid version for generation id: ${version}`);
  }
  const hex = String(contentHash ?? '')
    .trim()
    .split('')
    .filter((c) => /[0-9a-fA-F]/.test(c))
    .join('')
    .toLowerCase();
  if (hex.length < 8) throw new Error('contentHash needs at least 8 hex chars');
  const id = `${cleanVersion}-${hex.slice(0, 16)}`;
  const stem = id.split('.')[0].toUpperCase();
  if (
    id.length > 120 ||
    id.startsWith('.') ||
    id.startsWith('-') ||
    id.includes('..') ||
    RESERVED_STEMS.has(stem) ||
    /^LPT[1-9]$/i.test(stem) ||
    /^COM[1-9]$/i.test(stem)
  ) {
    throw new Error(`unsafe generation id: ${id}`);
  }
  return id;
}

export function assertSafeVersion(version) {
  const v = String(version ?? '').trim();
  if (!/^\d+\.\d+\.\d+[A-Za-z0-9._-]*$/.test(v)) {
    throw new Error(
      `version must start with numeric x.y.z and contain no whitespace/slashes: ${version}`,
    );
  }
  return v;
}

export function buildVersionRc(version) {
  const v = assertSafeVersion(version);
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  const tuple = `${Number(m[1])},${Number(m[2])},${Number(m[3])},0`;
  return [
    '#include <winver.h>',
    '1 VERSIONINFO',
    `FILEVERSION ${tuple}`,
    `PRODUCTVERSION ${tuple}`,
    'FILEFLAGSMASK 0x3fL',
    'FILEFLAGS 0x0L',
    'FILEOS 0x00040004L',
    'FILETYPE 0x1L',
    'FILESUBTYPE 0x0L',
    'BEGIN',
    '  BLOCK "StringFileInfo"',
    '  BEGIN',
    '    BLOCK "040904B0"',
    '    BEGIN',
    '      VALUE "CompanyName", "Cairn"',
    '      VALUE "FileDescription", "Cairn Launcher"',
    `      VALUE "FileVersion", "${v}"`,
    '      VALUE "ProductName", "Cairn"',
    `      VALUE "ProductVersion", "${v}"`,
    '    END',
    '  END',
    '  BLOCK "VarFileInfo"',
    '  BEGIN',
    '    VALUE "Translation", 0x0409, 1200',
    '  END',
    'END',
    '',
  ].join('\r\n');
}

export function compareSdkVersions(a, b) {
  const pa = String(a)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b)
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function findResourceCompiler(env = process.env, io = {}) {
  const exists = io.existsSync ?? fs.existsSync;
  const readdir = io.readdirSync ?? fs.readdirSync;
  const roots = [];
  if (env.WindowsSdkBinPath) roots.push(String(env.WindowsSdkBinPath).replace(/[\\/]$/, ''));
  roots.push('C:\\Program Files (x86)\\Windows Kits\\10\\bin');

  const directCandidates = [];
  const versionDirs = [];
  for (const root of roots) {
    if (!exists(root)) continue;
    directCandidates.push(path.join(root, 'rc.exe'));
    for (const entry of readdir(root)) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (/^\d+\.\d+/.test(name)) versionDirs.push(path.join(root, name));
    }
  }
  for (const p of directCandidates) if (exists(p)) return p;
  versionDirs.sort((a, b) => compareSdkVersions(path.basename(b), path.basename(a)));
  for (const vdir of versionDirs) {
    const candidate = path.join(vdir, 'x64', 'rc.exe');
    if (exists(candidate)) return candidate;
  }
  throw new Error(`Windows SDK rc.exe not found under ${roots.join(', ')}`);
}

export function resolveWindowsSdkIncludeDirs(rcExe, env = process.env, io = {}) {
  const exists = io.existsSync ?? fs.existsSync;
  const readdir = io.readdirSync ?? fs.readdirSync;
  const rcStr = String(rcExe ?? '').trim();
  const isWinStyle = rcStr.includes('\\') && !rcStr.includes('/');
  const pathImpl = isWinStyle ? path.win32 : path;
  const caseInsensitive = isWinStyle || process.platform === 'win32';
  const candidates = [];

  const pushSdkSubdirs = (kitRoot, version) => {
    for (const sub of ['um', 'shared', 'ucrt']) {
      candidates.push(pathImpl.join(kitRoot, 'Include', version, sub));
    }
  };

  const pushLatestIncludeSubdirs = (kitRoot) => {
    const includeRoot = pathImpl.join(kitRoot, 'Include');
    if (!exists(includeRoot)) return;
    const versions = [];
    for (const entry of readdir(includeRoot)) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (/^\d+\.\d+/.test(name)) versions.push(name);
    }
    versions.sort((a, b) => compareSdkVersions(b, a));
    for (const ver of versions) {
      const before = candidates.length;
      for (const sub of ['um', 'shared', 'ucrt']) {
        const dir = pathImpl.join(includeRoot, ver, sub);
        if (exists(dir)) candidates.push(dir);
      }
      if (candidates.length > before) break;
    }
  };

  const versionedMatch = /^(.+)[\\/]bin[\\/](\d+\.\d+(?:\.\d+)*)[\\/][^\\/]+[\\/]rc\.exe$/i.exec(
    rcStr,
  );
  if (versionedMatch) {
    pushSdkSubdirs(versionedMatch[1], versionedMatch[2]);
  } else {
    const unversionedMatch = /^(.+)[\\/]bin(?:[\\/][^\\/]+)?[\\/]rc\.exe$/i.exec(rcStr);
    if (unversionedMatch) {
      pushLatestIncludeSubdirs(unversionedMatch[1]);
    }
  }

  if (candidates.length === 0 && env?.WindowsSdkDir) {
    pushLatestIncludeSubdirs(String(env.WindowsSdkDir).replace(/[\\/]$/, ''));
  }

  const rawInclude = [env?.INCLUDE, env?.Include].filter(Boolean).join(';');
  for (const part of rawInclude.split(';')) {
    const trimmed = part.trim();
    if (trimmed) candidates.push(trimmed);
  }

  const seen = new Set();
  const resolved = [];
  for (const dir of candidates) {
    const key = caseInsensitive ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    if (exists(dir)) resolved.push(dir);
  }
  return resolved;
}

function normalizeCompare(p, caseInsensitive) {
  const norm = path.resolve(p);
  return caseInsensitive ? norm.toLowerCase() : norm;
}

export function assertSafeStageDir(appDir, stageDir, opts = {}) {
  const tmpdir = opts.tmpdir ?? os.tmpdir();
  const caseInsensitive = opts.caseInsensitive ?? process.platform === 'win32';
  const app = normalizeCompare(appDir, caseInsensitive);
  const stage = normalizeCompare(stageDir, caseInsensitive);
  const tmp = normalizeCompare(tmpdir, caseInsensitive);
  if (stage === app || app.startsWith(`${stage}${path.sep}`)) {
    throw new Error(`stageDir must not equal or contain appDir: ${stageDir}`);
  }
  if (stage === tmp || !stage.startsWith(`${tmp}${path.sep}`)) {
    throw new Error(`stageDir must be a strict subdirectory of temp dir (${tmpdir}): ${stageDir}`);
  }
  return path.resolve(stageDir);
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

function runTool(run, cmd, args) {
  try {
    return run(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    const stderr = String(err?.stderr ?? '');
    const stdout = String(err?.stdout ?? '');
    throw new Error(
      `tool failed (${cmd}): ${err.message}\n${stderr.slice(-4000)}\n${stdout.slice(-2000)}`,
    );
  }
}

export function compileOuterLauncher({ version, outExe, deps = {} } = {}) {
  const launcherSrc = path.join(REPO_ROOT, 'apps/nsh/native/launcher/cairn-launcher.rs');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-launcher-rc-'));
  try {
    const rcPath = path.join(workDir, 'version.rc');
    const resPath = path.join(workDir, 'version.res');
    fs.writeFileSync(rcPath, buildVersionRc(version), 'utf8');
    const run = deps.execFileSync ?? execFileSync;
    const rcExe = deps.rcExe ?? findResourceCompiler();
    const rustc = deps.rustc ?? 'rustc';
    const includeDirs = resolveWindowsSdkIncludeDirs(rcExe, deps.env ?? process.env, {
      existsSync: deps.existsSync ?? fs.existsSync,
      readdirSync: deps.readdirSync ?? fs.readdirSync,
    });
    const rcArgs = [
      '/nologo',
      ...includeDirs.flatMap((dir) => ['/i', dir]),
      '/fo',
      resPath,
      rcPath,
    ];
    runTool(run, rcExe, rcArgs);
    fs.mkdirSync(path.dirname(outExe), { recursive: true });
    runTool(run, rustc, [
      '--edition',
      '2024',
      '-O',
      '-C',
      'strip=symbols',
      '-C',
      `link-arg=${resPath}`,
      launcherSrc,
      '-o',
      outExe,
    ]);
    const size = fs.statSync(outExe).size;
    if (size <= 0 || size > 3 * 1024 * 1024) {
      throw new Error(`compiled outer launcher has unexpected size ${size} bytes`);
    }
    return { outExe, size };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function stageVersionedLayout(opts = {}) {
  const { appDir, stageDir, version } = opts;
  assertSafeVersion(version);
  if (
    !appDir ||
    !fs.existsSync(path.join(appDir, 'Cairn.exe')) ||
    !fs.existsSync(path.join(appDir, 'nsh'))
  ) {
    throw new Error(`appDir must contain Cairn.exe and nsh/: ${appDir}`);
  }
  const safeStage = assertSafeStageDir(appDir, stageDir, opts.safety);
  const generation = formatGenerationId(version, computeContentHashHex(appDir));

  fs.rmSync(safeStage, { recursive: true, force: true });
  fs.mkdirSync(safeStage, { recursive: true });
  fs.cpSync(appDir, path.join(safeStage, 'versions', generation), { recursive: true });

  // Matches C1 write_pointer_atomic JSON schema (`switchedAtUnixMs`, `previous`, `generation`).
  writeAtomic(
    path.join(safeStage, 'state', 'current.json'),
    JSON.stringify({ generation, previous: null, switchedAtUnixMs: Date.now() }),
  );
  writeAtomic(path.join(safeStage, 'launcher', 'manifest.json'), JSON.stringify({ generation }));

  const compile = opts.compileLauncher ?? process.platform === 'win32';
  let launcher = null;
  if (compile) {
    launcher = compileOuterLauncher({
      version,
      outExe: path.join(safeStage, 'Cairn.exe'),
      deps: opts.deps,
    });
  }
  return { generation, stageDir: safeStage, launcher };
}

export function parseStageArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!value) throw new Error(`missing value for ${flag}`);
    if (flag === '--app-dir') opts.appDir = value;
    else if (flag === '--stage-dir') opts.stageDir = value;
    else if (flag === '--version') opts.version = value;
    else throw new Error(`unknown argument: ${flag}`);
    i += 1;
  }
  if (!opts.appDir || !opts.stageDir || !opts.version) {
    throw new Error(
      'usage: prepare-windows-versioned-layout.mjs --app-dir <dir> --stage-dir <dir> --version <ver>',
    );
  }
  return opts;
}

if (process.argv[1]) {
  try {
    const isMain = import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
    if (isMain) {
      const result = stageVersionedLayout(parseStageArgs(process.argv.slice(2)));
      console.log(JSON.stringify(result));
    }
  } catch (err) {
    console.error(`[prepare-windows-versioned-layout] ${err.message}`);
    process.exit(1);
  }
}
