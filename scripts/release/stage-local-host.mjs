import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXTERNALS } from '../../apps/daemon/externals.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const serverDir = join(repoRoot, 'apps', 'server');
const daemonDir = join(repoRoot, 'apps', 'daemon');

export const LOCAL_HOST_WINDOWS_EXE = 'cairn-host.exe';

export function localHostNodeFilename(platform) {
  return platform === 'win32' ? LOCAL_HOST_WINDOWS_EXE : 'node';
}

export function brandWindowsHostBinary(exePath, opts = {}) {
  const rceditPath = opts.rceditPath !== undefined ? opts.rceditPath : process.env.CAIRN_RCEDIT_BIN;
  if (!rceditPath) return { branded: false, reason: 'rcedit-unavailable' };
  const args = [
    exePath,
    '--set-version-string',
    'ProductName',
    'Cairn',
    '--set-version-string',
    'FileDescription',
    'Cairn Helper',
    '--set-version-string',
    'OriginalFilename',
    LOCAL_HOST_WINDOWS_EXE,
  ];
  if (opts.version) {
    args.push('--set-file-version', opts.version, '--set-product-version', opts.version);
  }
  const iconApplied = Boolean(opts.iconPath && existsSync(opts.iconPath));
  if (iconApplied) {
    args.push('--set-icon', opts.iconPath);
  }
  const run = opts.runner ?? ((cmd, argv) => execFileSync(cmd, argv, { stdio: 'inherit' }));
  run(rceditPath, args);
  return { branded: true, iconApplied };
}

function toPosix(filePath) {
  return filePath.replaceAll('\\', '/');
}

function isServerDistRuntimeFile(source) {
  const normalized = toPosix(source);
  if (normalized.endsWith('.map')) return false;
  if (normalized.includes('/node_modules/.cache')) return false;
  return true;
}

function isDrizzleRuntimeFile(source) {
  return !toPosix(source).endsWith('_snapshot.json');
}

function isExternalLibRuntimeFile(source) {
  const lower = source.toLowerCase();
  return (
    !lower.endsWith('.map') &&
    !lower.endsWith('.d.ts') &&
    !lower.endsWith('.test.js') &&
    !lower.endsWith('.test.cjs')
  );
}

function isExternalNativeFile(source) {
  const normalized = toPosix(source);
  const lower = normalized.toLowerCase();
  return !lower.endsWith('.pdb') && !normalized.includes('/obj.target');
}

function minifyStagedScripts(dir) {
  const { transformSync } = createRequire(join(serverDir, 'package.json'))('esbuild');
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]js$/.test(entry.name)) continue;
    const file = join(dir, entry.name);
    const { code } = transformSync(readFileSync(file, 'utf8'), {
      format: entry.name.endsWith('.cjs') ? 'cjs' : 'esm',
      platform: 'node',
      target: 'node24',
      minifyWhitespace: true,
      minifySyntax: true,
      logLevel: 'error',
    });
    writeFileSync(file, code);
  }
}

function stripMacNode(node) {
  execFileSync('strip', ['-x', node], { stdio: ['ignore', 'inherit', 'ignore'] });
  execFileSync('codesign', ['--force', '--sign', '-', node], { stdio: 'inherit' });
}

function assertNodeLoadsDatabase(node, serverRoot) {
  const open = "new (require('better-sqlite3'))(':memory:').close()";
  execFileSync(node, ['-e', open], { cwd: serverRoot, stdio: 'inherit' });
}

export function summarizeStagedDir(rootDir) {
  const root = resolve(rootDir);
  if (!existsSync(root)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  }
  return { files, bytes };
}

function parsePlatform(argv) {
  const idx = argv.indexOf('--platform');
  const raw =
    idx !== -1 && argv[idx + 1]
      ? argv[idx + 1]
      : (process.env.PLATFORM ?? (process.platform === 'win32' ? 'win32' : 'darwin'));
  if (raw !== 'darwin' && raw !== 'win32' && raw !== 'linux') {
    throw new Error(`Unsupported desktop platform "${raw}"; expected darwin, win32, or linux.`);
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

function parseOut(argv) {
  const idx = argv.indexOf('--out');
  const raw = idx === -1 ? undefined : argv[idx + 1];
  if (!raw || raw.startsWith('--')) throw new Error('Missing --out <directory>.');
  return resolve(raw);
}

function assertBuildArtifacts() {
  const required = [
    [join(serverDir, 'dist', 'index.mjs'), 'pnpm --filter @xiechimon/cairn build'],
    [join(serverDir, 'drizzle', 'meta', '_journal.json'), 'restore apps/server/drizzle'],
    [join(daemonDir, 'dist', 'cli.mjs'), 'pnpm --filter @xiechimon/cairn-cli build'],
  ];
  for (const [path, fix] of required) {
    if (!existsSync(path)) {
      console.error(`Missing required build artifact: ${path}\nRun: ${fix}`);
      process.exit(1);
    }
  }
}

export function stageServer(platform, arch, opts) {
  const srcServerDir = opts.serverDir ?? serverDir;
  const target = join(opts.resourcesDir, 'server');
  mkdirSync(target, { recursive: true });
  cpSync(join(srcServerDir, 'dist'), join(target, 'dist'), {
    recursive: true,
    filter: isServerDistRuntimeFile,
  });
  minifyStagedScripts(join(target, 'dist'));
  cpSync(join(srcServerDir, 'drizzle'), join(target, 'drizzle'), {
    recursive: true,
    filter: isDrizzleRuntimeFile,
  });

  const sqliteDir = dirname(
    createRequire(join(opts.resolveFromDir ?? srcServerDir, 'package.json')).resolve(
      'better-sqlite3/package.json',
    ),
  );
  const sqliteTarget = join(target, 'node_modules', 'better-sqlite3');
  const expectedPrefix = `${platform}-${arch}`;
  for (const entry of ['package.json', 'LICENSE', 'lib', 'prebuilds']) {
    const srcEntry = join(sqliteDir, entry);
    if (!existsSync(srcEntry)) continue;
    cpSync(srcEntry, join(sqliteTarget, entry), {
      recursive: true,
      filter: (source) => {
        if (source.toLowerCase().endsWith('.pdb')) return false;
        if (!source.endsWith('.node')) return true;
        return toPosix(source).includes(expectedPrefix);
      },
    });
  }
  const summary = summarizeStagedDir(target);
  console.log(
    `staged server + better-sqlite3 (${platform}-${arch}) into ${target}: ${summary.files} files (${(summary.bytes / 1048576).toFixed(2)} MB)`,
  );
  return summary;
}

export function stageRunner(platform, arch, opts) {
  const srcDaemonDir = opts.daemonDir ?? daemonDir;
  const target = join(opts.resourcesDir, 'runner');
  mkdirSync(target, { recursive: true });
  cpSync(join(srcDaemonDir, 'dist'), join(target, 'dist'), {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  });
  minifyStagedScripts(join(target, 'dist'));
  copyFileSync(join(srcDaemonDir, 'package.json'), join(target, 'package.json'));

  const daemonRequire = createRequire(join(opts.resolveFromDir ?? srcDaemonDir, 'package.json'));
  const targetPrebuild = join('prebuilds', `${platform}-${arch}`);
  for (const pkgName of EXTERNALS) {
    const pkgDir = dirname(daemonRequire.resolve(`${pkgName}/package.json`));
    const pkgTarget = join(target, 'node_modules', ...pkgName.split('/'));
    mkdirSync(pkgTarget, { recursive: true });
    for (const file of ['package.json', 'LICENSE']) {
      const srcFile = join(pkgDir, file);
      if (existsSync(srcFile)) copyFileSync(srcFile, join(pkgTarget, file));
    }
    const libDir = join(pkgDir, 'lib');
    if (existsSync(libDir)) {
      cpSync(libDir, join(pkgTarget, 'lib'), {
        recursive: true,
        filter: isExternalLibRuntimeFile,
      });
    }
    const prebuildSrc = join(pkgDir, targetPrebuild);
    if (existsSync(prebuildSrc)) {
      const prebuildDst = join(pkgTarget, targetPrebuild);
      cpSync(prebuildSrc, prebuildDst, {
        recursive: true,
        filter: isExternalNativeFile,
      });
      if (platform === 'darwin') {
        const spawnHelper = join(prebuildDst, 'spawn-helper');
        if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755);
      }
    } else {
      const releaseDir = join(pkgDir, 'build', 'Release');
      if (existsSync(releaseDir)) {
        cpSync(releaseDir, join(pkgTarget, 'build', 'Release'), {
          recursive: true,
          filter: isExternalNativeFile,
        });
      }
    }
  }
  const summary = summarizeStagedDir(target);
  console.log(
    `staged runner (${platform}-${arch}) into ${target}: ${summary.files} files (${(summary.bytes / 1048576).toFixed(2)} MB)`,
  );
  return summary;
}

function stageNodeBinary(platform, arch, resourcesDir) {
  const isWin = platform === 'win32';
  const target = join(resourcesDir, localHostNodeFilename(platform));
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
  const cacheDir = join(repoRoot, 'node_modules', '.cache', 'cairn-node');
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

  const archiveName = `node-${nodeVersion}-${platform}-${arch}.tar.gz`;
  const url = `https://nodejs.org/dist/${nodeVersion}/${archiveName}`;
  const archivePath = join(cacheDir, archiveName);
  if (!existsSync(archivePath)) {
    console.log(`downloading ${url}...`);
    execFileSync('curl', ['-fsSL', '-o', archivePath, url], { stdio: 'inherit' });
  }
  const extractDir = join(cacheDir, `node-${nodeVersion}-${platform}-${arch}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', archivePath, '-C', extractDir, '--strip-components=1'], {
    stdio: 'inherit',
  });
  copyFileSync(join(extractDir, 'bin', 'node'), target);
  chmodSync(target, 0o755);
  console.log(`staged Node ${nodeVersion} (${platform}-${arch}) into ${target}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const platform = parsePlatform(argv);
  const arch = parseArch(argv);
  const resourcesDir = parseOut(argv);
  assertBuildArtifacts();
  rmSync(resourcesDir, { recursive: true, force: true });
  mkdirSync(resourcesDir, { recursive: true });
  stageServer(platform, arch, { resourcesDir });
  stageRunner(platform, arch, { resourcesDir });
  stageNodeBinary(platform, arch, resourcesDir);
  if (platform === 'darwin') stripMacNode(join(resourcesDir, 'node'));
  if (platform === 'win32') {
    brandWindowsHostBinary(join(resourcesDir, LOCAL_HOST_WINDOWS_EXE), {
      iconPath: process.env.CAIRN_WINDOWS_ICON_PATH,
      version: process.env.CAIRN_BUILD_VERSION,
    });
  }
  if (platform === process.platform && arch === process.arch) {
    const node = join(resourcesDir, localHostNodeFilename(platform));
    assertNodeLoadsDatabase(node, join(resourcesDir, 'server'));
  }
  const total = summarizeStagedDir(resourcesDir);
  console.log(`staged total: ${total.files} files (${(total.bytes / 1048576).toFixed(2)} MB)`);
}
