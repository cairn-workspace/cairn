import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  brandWindowsHostBinary,
  localHostNodeFilename,
  stageRunner,
  stageServer,
  summarizeStagedDir,
} from './stage-local-host.mjs';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const DAEMON_DIR = join(REPO_ROOT, 'apps', 'daemon');
const DAEMON_PKG = JSON.parse(
  await import('node:fs/promises').then((m) =>
    m.readFile(join(DAEMON_DIR, 'package.json'), 'utf8'),
  ),
);

function walkFiles(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else files.push(full);
    }
  }
  return files;
}

test('stageRunner stages only dist + node-pty runtime files without bloat or pdb symbols', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cairn-stage-runner-win-'));
  const fakeDaemon = join(tempRoot, 'daemon');
  const fakeRes = join(tempRoot, 'resources');
  try {
    mkdirSync(join(fakeDaemon, 'dist'), { recursive: true });
    writeFileSync(join(fakeDaemon, 'dist', 'cli.mjs'), 'export {};\n');
    writeFileSync(join(fakeDaemon, 'dist', 'cli.mjs.map'), '{}');
    writeFileSync(
      join(fakeDaemon, 'package.json'),
      JSON.stringify({
        name: DAEMON_PKG.name,
        version: DAEMON_PKG.version,
        dependencies: DAEMON_PKG.dependencies,
      }),
    );
    const summary = stageRunner('win32', 'x64', {
      daemonDir: fakeDaemon,
      resourcesDir: fakeRes,
      resolveFromDir: DAEMON_DIR,
    });
    const stagedRunner = join(fakeRes, 'runner');
    const files = walkFiles(stagedRunner);
    assert.ok(files.length < 100, `expected <100 runner files, got ${files.length}`);
    assert.equal(summary.files, files.length);
    assert.ok(existsSync(join(stagedRunner, 'dist', 'cli.mjs')));
    assert.ok(!existsSync(join(stagedRunner, 'dist', 'cli.mjs.map')));
    assert.ok(existsSync(join(stagedRunner, 'package.json')));
    assert.ok(
      existsSync(
        join(stagedRunner, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'pty.node'),
      ),
    );
    assert.ok(!files.some((f) => f.toLowerCase().endsWith('.pdb')));
    assert.ok(!files.some((f) => f.includes('darwin-') || f.includes('win32-arm64')));
    assert.ok(!existsSync(join(stagedRunner, 'node_modules', 'openai')));
    assert.ok(!existsSync(join(stagedRunner, 'node_modules', '@botiverse')));
    assert.ok(!existsSync(join(stagedRunner, 'node_modules', '@earendil-works')));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('stageRunner stages darwin-arm64 executable spawn-helper without win32 binaries', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cairn-stage-runner-mac-'));
  const fakeDaemon = join(tempRoot, 'daemon');
  const fakeRes = join(tempRoot, 'resources');
  try {
    mkdirSync(join(fakeDaemon, 'dist'), { recursive: true });
    writeFileSync(join(fakeDaemon, 'dist', 'cli.mjs'), 'export {};\n');
    writeFileSync(
      join(fakeDaemon, 'package.json'),
      JSON.stringify({
        name: DAEMON_PKG.name,
        version: DAEMON_PKG.version,
        dependencies: DAEMON_PKG.dependencies,
      }),
    );
    stageRunner('darwin', 'arm64', {
      daemonDir: fakeDaemon,
      resourcesDir: fakeRes,
      resolveFromDir: DAEMON_DIR,
    });
    const stagedRunner = join(fakeRes, 'runner');
    const files = walkFiles(stagedRunner);
    const helper = join(
      stagedRunner,
      'node_modules',
      'node-pty',
      'prebuilds',
      'darwin-arm64',
      'spawn-helper',
    );
    assert.ok(
      existsSync(
        join(stagedRunner, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'pty.node'),
      ),
    );
    assert.ok(existsSync(helper));
    assert.notEqual(statSync(helper).mode & 0o111, 0);
    assert.ok(!files.some((f) => f.includes('win32-')));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('stageServer skips drizzle snapshot json, source maps, cache dirs, and non-target sqlite binaries', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cairn-stage-server-'));
  const fakeServer = join(tempRoot, 'server');
  const fakeRes = join(tempRoot, 'resources');
  try {
    mkdirSync(join(fakeServer, 'dist', 'node_modules', '.cache', 'jiti'), { recursive: true });
    mkdirSync(join(fakeServer, 'drizzle', 'meta'), { recursive: true });
    writeFileSync(
      join(fakeServer, 'package.json'),
      readFileSync(join(REPO_ROOT, 'apps', 'server', 'package.json')),
    );
    writeFileSync(join(fakeServer, 'dist', 'index.mjs'), 'export {};\n');
    writeFileSync(join(fakeServer, 'dist', 'index.mjs.map'), '{}');
    writeFileSync(join(fakeServer, 'dist', 'node_modules', '.cache', 'jiti', 'cached.json'), '{}');
    writeFileSync(join(fakeServer, 'drizzle', '0000_init.sql'), 'CREATE TABLE x (id TEXT);\n');
    writeFileSync(join(fakeServer, 'drizzle', 'meta', '_journal.json'), '{"entries":[]}');
    writeFileSync(join(fakeServer, 'drizzle', 'meta', '0000_snapshot.json'), '{"tables":{}}');
    const summary = stageServer('win32', 'x64', {
      serverDir: fakeServer,
      resourcesDir: fakeRes,
      resolveFromDir: join(REPO_ROOT, 'apps', 'server'),
    });
    const stagedServer = join(fakeRes, 'server');
    const files = walkFiles(stagedServer);
    assert.deepEqual(summary, summarizeStagedDir(stagedServer));
    assert.ok(existsSync(join(stagedServer, 'drizzle', 'meta', '_journal.json')));
    assert.ok(existsSync(join(stagedServer, 'drizzle', '0000_init.sql')));
    assert.ok(!existsSync(join(stagedServer, 'drizzle', 'meta', '0000_snapshot.json')));
    assert.ok(!files.some((f) => f.endsWith('.map')));
    assert.ok(!files.some((f) => f.includes('.cache')));
    const nodeBins = files.filter((f) => f.endsWith('.node'));
    assert.deepEqual(nodeBins, [
      join(stagedServer, 'node_modules', 'better-sqlite3', 'prebuilds', 'win32-x64.node'),
    ]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('staged real daemon cli runs --version and --help without workspace node_modules', () => {
  const realCli = join(DAEMON_DIR, 'dist', 'cli.mjs');
  if (!existsSync(realCli)) return;
  const tempRoot = mkdtempSync(join(tmpdir(), 'cairn-stage-smoke-'));
  const fakeRes = join(tempRoot, 'resources');
  try {
    stageRunner(
      process.platform === 'win32' ? 'win32' : 'darwin',
      process.arch === 'arm64' ? 'arm64' : 'x64',
      {
        daemonDir: DAEMON_DIR,
        resourcesDir: fakeRes,
      },
    );
    const stagedCli = join(fakeRes, 'runner', 'dist', 'cli.mjs');
    const ver = spawnSync(process.execPath, [stagedCli, '--version'], { encoding: 'utf8' });
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), DAEMON_PKG.version);
    const help = spawnSync(process.execPath, [stagedCli, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes('Usage:'));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('staged scripts are smaller, still run, and keep function names', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cairn-stage-minify-'));
  const fakeDaemon = join(tempRoot, 'daemon');
  try {
    mkdirSync(join(fakeDaemon, 'dist'), { recursive: true });
    const source =
      '#!/usr/bin/env node\nimport { sep } from "node:path";\n\nfunction readableName(value) {\n      const spaced = value;\n      return spaced;\n}\n\nconsole.log(readableName.name, readableName(1), typeof sep);\n';
    writeFileSync(join(fakeDaemon, 'dist', 'cli.mjs'), source);
    writeFileSync(join(fakeDaemon, 'package.json'), '{}');
    stageRunner('darwin', 'arm64', {
      daemonDir: fakeDaemon,
      resourcesDir: join(tempRoot, 'resources'),
      resolveFromDir: DAEMON_DIR,
    });
    const staged = join(tempRoot, 'resources', 'runner', 'dist', 'cli.mjs');
    assert.ok(statSync(staged).size < source.length);
    assert.equal(
      spawnSync(process.execPath, [staged], { encoding: 'utf8' }).stdout,
      'readableName 1 string\n',
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('localHostNodeFilename brands Windows runtime as cairn-host.exe and keeps node on darwin', () => {
  assert.equal(localHostNodeFilename('win32'), 'cairn-host.exe');
  assert.equal(localHostNodeFilename('darwin'), 'node');
});

test('brandWindowsHostBinary invokes rcedit with Cairn PE metadata and icon when available', () => {
  const calls = [];
  const dir = mkdtempSync(join(tmpdir(), 'cairn-rcedit-'));
  try {
    const exe = join(dir, 'cairn-host.exe');
    const ico = join(dir, 'cairn.ico');
    writeFileSync(exe, 'mz');
    writeFileSync(ico, 'ico');
    const result = brandWindowsHostBinary(exe, {
      rceditPath: 'rcedit-x64.exe',
      iconPath: ico,
      version: '0.2.0',
      runner: (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.deepEqual(result, { branded: true, iconApplied: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'rcedit-x64.exe');
    assert.ok(calls[0].args.includes('ProductName') && calls[0].args.includes('Cairn'));
    assert.ok(calls[0].args.includes('FileDescription') && calls[0].args.includes('Cairn Helper'));
    assert.ok(
      calls[0].args.includes('OriginalFilename') && calls[0].args.includes('cairn-host.exe'),
    );
    assert.ok(calls[0].args.includes('--set-icon') && calls[0].args.includes(ico));

    const skipped = brandWindowsHostBinary(exe, { rceditPath: null });
    assert.deepEqual(skipped, { branded: false, reason: 'rcedit-unavailable' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
