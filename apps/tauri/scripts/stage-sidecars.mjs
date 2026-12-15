import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tauriDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(tauriDir, '..', '..');
const serverDir = join(repoRoot, 'apps', 'server');
const daemonDir = join(repoRoot, 'apps', 'daemon');
const webDistDir = join(repoRoot, 'apps', 'web', 'dist');
const resourcesDir = join(tauriDir, 'src-tauri', 'resources');

function parsePlatform(argv) {
  const idx = argv.indexOf('--platform');
  const raw =
    idx !== -1 && argv[idx + 1]
      ? argv[idx + 1]
      : (process.env.PLATFORM ?? (process.platform === 'win32' ? 'win32' : 'darwin'));
  if (raw !== 'darwin' && raw !== 'win32') {
    throw new Error(`Unsupported desktop platform "${raw}"; expected darwin or win32.`);
  }
  return raw;
}

function parseArch(argv) {
  const idx = argv.indexOf('--arch');
  const raw = idx !== -1 && argv[idx + 1] ? argv[idx + 1] : (process.env.ARCH ?? process.arch);
  if (raw !== 'arm64' && raw !== 'x64') {
    throw new Error(`Unsupported architecture "${raw}"; expected arm64 or x64.`);
  }
  return raw;
}

function assertBuildArtifacts() {
  const required = [
    [join(serverDir, 'dist', 'index.mjs'), 'pnpm --filter @xiechimon/cairn build'],
    [join(serverDir, 'drizzle', 'meta', '_journal.json'), 'restore apps/server/drizzle'],
    [join(webDistDir, 'index.html'), 'pnpm --filter @cairn/web build'],
    [join(daemonDir, 'dist', 'cli.mjs'), 'pnpm --filter @xiechimon/cairn-cli build'],
  ];
  for (const [path, fix] of required) {
    if (!existsSync(path)) {
      console.error(`Missing required build artifact: ${path}\nRun: ${fix}`);
      process.exit(1);
    }
  }
}

function stageServer(platform, arch) {
  const target = join(resourcesDir, 'server');
  cpSync(join(serverDir, 'dist'), join(target, 'dist'), {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  });
  cpSync(webDistDir, join(target, 'web'), { recursive: true });
  cpSync(join(serverDir, 'drizzle'), join(target, 'drizzle'), { recursive: true });

  const sqliteDir = dirname(
    createRequire(join(serverDir, 'package.json')).resolve('better-sqlite3/package.json'),
  );
  const sqliteTarget = join(target, 'node_modules', 'better-sqlite3');
  const expectedPrefix = `${platform}-${arch}`;
  for (const entry of ['package.json', 'LICENSE', 'lib', 'prebuilds']) {
    const srcEntry = join(sqliteDir, entry);
    if (!existsSync(srcEntry)) continue;
    cpSync(srcEntry, join(sqliteTarget, entry), {
      recursive: true,
      filter: (source) => {
        if (!source.endsWith('.node')) return true;
        return source.includes(expectedPrefix) || basename(source).startsWith(`${platform}-`);
      },
    });
  }
  console.log(`staged server + web + better-sqlite3 (${platform}-${arch}) into ${target}`);
}

function stageRunner(platform, arch) {
  const target = join(resourcesDir, 'runner');
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@xiechimon/cairn-cli',
      'deploy',
      '--prod',
      '--ignore-scripts',
      '--config.node-linker=hoisted',
      '--config.package-import-method=copy',
      `--os=${platform}`,
      `--cpu=${arch}`,
      target,
    ],
    { cwd: tauriDir, stdio: 'inherit', shell: process.platform === 'win32' },
  );

  for (const leftover of ['node_modules/.bin', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    rmSync(join(target, leftover), { recursive: true, force: true });
  }
  const distDir = join(target, 'dist');
  if (existsSync(distDir)) {
    for (const name of readdirSync(distDir)) {
      if (name.endsWith('.map')) rmSync(join(distDir, name));
    }
  }
  console.log(`staged runner (${platform}-${arch}) into ${target}`);
}

function stageNodeBinary(platform, arch) {
  const isWin = platform === 'win32';
  const target = join(resourcesDir, isWin ? 'node.exe' : 'node');
  const explicit = process.env.CAIRN_NODE_BIN;
  if (explicit && existsSync(explicit)) {
    copyFileSync(explicit, target);
    if (!isWin) chmodSync(target, 0o755);
    console.log(`staged Node binary from CAIRN_NODE_BIN into ${target}`);
    return;
  }

  if (
    process.platform === platform &&
    process.arch === arch &&
    process.version.startsWith('v24.')
  ) {
    copyFileSync(process.execPath, target);
    if (!isWin) chmodSync(target, 0o755);
    console.log(
      `staged Node ${process.version} (${platform}-${arch}) from process.execPath into ${target}`,
    );
    return;
  }

  const nodeVersion = process.env.CAIRN_NODE_VERSION ?? 'v24.22.3';
  const cacheDir = join(tauriDir, '.cache');
  mkdirSync(cacheDir, { recursive: true });
  if (isWin) {
    const archiveName = `node-${nodeVersion}-win-${arch}.zip`;
    const url = `https://nodejs.org/dist/${nodeVersion}/${archiveName}`;
    const archivePath = join(cacheDir, archiveName);
    if (!existsSync(archivePath)) {
      console.log(`downloading ${url}...`);
      execFileSync('curl', ['-fsSL', '-o', archivePath, url], { stdio: 'inherit' });
    }
    const extractDir = join(cacheDir, `node-${nodeVersion}-win-${arch}`);
    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xf', archivePath, '-C', extractDir, '--strip-components=1'], {
      stdio: 'inherit',
    });
    copyFileSync(join(extractDir, 'node.exe'), target);
    console.log(`staged Node ${nodeVersion} (win32-${arch}) into ${target}`);
    return;
  }

  const archiveName = `node-${nodeVersion}-darwin-${arch}.tar.gz`;
  const url = `https://nodejs.org/dist/${nodeVersion}/${archiveName}`;
  const archivePath = join(cacheDir, archiveName);
  if (!existsSync(archivePath)) {
    console.log(`downloading ${url}...`);
    execFileSync('curl', ['-fsSL', '-o', archivePath, url], { stdio: 'inherit' });
  }
  const extractDir = join(cacheDir, `node-${nodeVersion}-darwin-${arch}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', archivePath, '-C', extractDir, '--strip-components=1'], {
    stdio: 'inherit',
  });
  copyFileSync(join(extractDir, 'bin', 'node'), target);
  chmodSync(target, 0o755);
  console.log(`staged Node ${nodeVersion} (darwin-${arch}) into ${target}`);
}

const argv = process.argv.slice(2);
const platform = parsePlatform(argv);
const arch = parseArch(argv);
assertBuildArtifacts();
rmSync(resourcesDir, { recursive: true, force: true });
mkdirSync(resourcesDir, { recursive: true });
stageServer(platform, arch);
stageRunner(platform, arch);
stageNodeBinary(platform, arch);
