#!/usr/bin/env node
// Stage `<install>` versioned layout + compile the tiny outer launcher (#7934 C2).
// Invoked at ISCC compile time by scripts/release/cairn-windows.iss via ISPP Exec.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decodePng, encodePng } from '../brand/raster.mjs';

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

function downscaleRgba({ width, height, pixels }, size) {
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const y0 = Math.floor((y * height) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / size));
    for (let x = 0; x < size; x += 1) {
      const x0 = Math.floor((x * width) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / size));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const i = (sy * width + sx) * 4;
          r += pixels[i];
          g += pixels[i + 1];
          b += pixels[i + 2];
          a += pixels[i + 3];
          n += 1;
        }
      }
      const o = (y * size + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width: size, height: size, pixels: out };
}

export function buildIcoFromPng(pngBuffer, sizes = [16, 32, 48, 256]) {
  const decoded = decodePng(pngBuffer);
  const frames = sizes.map((size) => {
    const img =
      decoded.width === size && decoded.height === size ? decoded : downscaleRgba(decoded, size);
    return { size, png: encodePng(img) };
  });
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const entries = Buffer.alloc(16 * frames.length);
  let offset = 6 + entries.length;
  for (let i = 0; i < frames.length; i += 1) {
    const { size, png } = frames[i];
    const base = i * 16;
    entries[base] = size >= 256 ? 0 : size;
    entries[base + 1] = size >= 256 ? 0 : size;
    entries[base + 2] = 0;
    entries[base + 3] = 0;
    entries.writeUInt16LE(1, base + 4);
    entries.writeUInt16LE(32, base + 6);
    entries.writeUInt32LE(png.length, base + 8);
    entries.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }
  return Buffer.concat([header, entries, ...frames.map((f) => f.png)]);
}

export function buildVersionRc(version, { iconPath = 'icon.ico' } = {}) {
  const v = assertSafeVersion(version);
  const rawIcon = String(iconPath ?? '').trim();
  if (!rawIcon || /[\r\n"]/.test(rawIcon)) {
    throw new Error(`unsafe icon path for rc resource: ${iconPath}`);
  }
  const escapedIcon = rawIcon.replaceAll('\\', '\\\\');
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  const tuple = `${Number(m[1])},${Number(m[2])},${Number(m[3])},0`;
  return [
    '#include <winver.h>',
    '#define IDI_ICON1 1',
    `IDI_ICON1 ICON "${escapedIcon}"`,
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

function resourceCompilerIncludeDirs(rcExe, env, existsFn) {
  const isWinPath = /\\/.test(rcExe) || /^[A-Za-z]:/.test(rcExe);
  const p = isWinPath ? path.win32 : path;
  const normKey = (s) => (isWinPath ? s.toLowerCase() : s);
  const seen = new Set();
  const dirs = [];
  const pushDir = (raw) => {
    const clean = String(raw ?? '')
      .trim()
      .replace(/[\\/]+$/, '');
    if (!clean) return;
    const key = normKey(clean);
    if (seen.has(key)) return;
    if (existsFn(clean)) {
      seen.add(key);
      dirs.push(clean);
    }
  };

  // Standard layout: <sdk>/bin/<version>/x64/rc.exe -> <sdk>/Include/<version>/{um,shared,ucrt}
  const rcDir = p.dirname(rcExe);
  const versionDir = p.dirname(rcDir);
  const binRoot = p.dirname(versionDir);
  const sdkRoot = p.dirname(binRoot);
  const sdkVersion = p.basename(versionDir);
  if (p.basename(binRoot).toLowerCase() === 'bin' && /^\d+\.\d+/.test(sdkVersion)) {
    for (const sub of ['um', 'shared', 'ucrt']) {
      pushDir(p.join(sdkRoot, 'Include', sdkVersion, sub));
    }
  }

  const envVersion = String(env.WindowsSdkVersion || '')
    .trim()
    .replace(/[\\/]+$/, '');
  if (dirs.length === 0 && envVersion) {
    const includeRoot = p.basename(binRoot).toLowerCase() === 'bin' ? sdkRoot : rcDir;
    for (const sub of ['um', 'shared', 'ucrt']) {
      pushDir(p.join(includeRoot, 'Include', envVersion, sub));
    }
  }

  // Also honor explicit INCLUDE entries (semicolon-separated on Windows)
  const envInclude = String(env.INCLUDE || '');
  if (envInclude) {
    for (const part of envInclude.split(/[;]+/)) pushDir(part);
  }
  return dirs;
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

export function compileOuterLauncher({ version, outExe, iconPngPath, deps = {} } = {}) {
  const launcherSrc = path.join(REPO_ROOT, 'apps/nsh/native/launcher/cairn-launcher.rs');
  const sourceIconPng = iconPngPath ?? path.join(REPO_ROOT, 'apps/nsh/assets/icon.png');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-launcher-rc-'));
  try {
    const rcPath = path.join(workDir, 'version.rc');
    const resPath = path.join(workDir, 'version.res');
    const icoPath = path.join(workDir, 'icon.ico');
    fs.writeFileSync(icoPath, buildIcoFromPng(fs.readFileSync(sourceIconPng)));
    fs.writeFileSync(rcPath, buildVersionRc(version, { iconPath: icoPath }), 'utf8');
    const run = deps.execFileSync ?? execFileSync;
    const rcExe = deps.rcExe ?? findResourceCompiler();
    const rustc = deps.rustc ?? 'rustc';
    const includeDirs = resourceCompilerIncludeDirs(
      rcExe,
      deps.env ?? process.env,
      deps.existsSync ?? fs.existsSync,
    );
    const includeArgs = includeDirs.map((dir) => `/i${dir}`);
    runTool(run, rcExe, ['/nologo', ...includeArgs, '/fo', resPath, rcPath]);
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
