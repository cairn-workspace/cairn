#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APPIMAGETOOL_VERSION = '1.9.1';

const asset = (filename, sha256) => ({
  filename,
  sha256,
  url: `https://github.com/AppImage/appimagetool/releases/download/${APPIMAGETOOL_VERSION}/${filename}`,
});

export const APPIMAGETOOL_ASSETS = {
  'linux/x64': asset(
    'appimagetool-x86_64.AppImage',
    'ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0',
  ),
  'linux/arm64': asset(
    'appimagetool-aarch64.AppImage',
    'f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158',
  ),
};

export function selectAppImageToolAsset(platform = process.platform, arch = process.arch) {
  return APPIMAGETOOL_ASSETS[`${platform}/${arch}`] ?? null;
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function parseArgs(argv) {
  let dest = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dest') dest = resolve(argv[++i] ?? '');
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!dest) throw new Error('Missing required --dest <dir>');
  return { dest };
}

export function installAppImageTool({ dest, platform = process.platform, arch = process.arch }) {
  const selected = selectAppImageToolAsset(platform, arch);
  if (!selected) {
    throw new Error(`Unsupported platform/arch for appimagetool: ${platform}/${arch}`);
  }

  mkdirSync(dest, { recursive: true });
  const binPath = join(dest, 'appimagetool');
  const extractedDir = join(dest, 'squashfs-root');
  if (existsSync(binPath) && existsSync(join(extractedDir, 'AppRun'))) {
    return dest;
  }

  const stage = mkdtempSync(join(tmpdir(), 'cairn-appimagetool-'));
  try {
    const appImagePath = join(stage, selected.filename);
    const dl = spawnSync('curl', ['-fsSL', '--retry', '3', '-o', appImagePath, selected.url], {
      encoding: 'utf8',
    });
    if (dl.status !== 0) {
      throw new Error(`Failed to download ${selected.url}: ${dl.stderr || dl.error?.message}`);
    }

    const actual = sha256File(appImagePath);
    if (actual !== selected.sha256) {
      throw new Error(
        `SHA256 mismatch for ${selected.filename}: expected ${selected.sha256}, got ${actual}`,
      );
    }

    chmodSync(appImagePath, 0o755);
    const extract = spawnSync(appImagePath, ['--appimage-extract'], {
      cwd: stage,
      encoding: 'utf8',
    });
    if (extract.status !== 0) {
      throw new Error(
        `Failed to extract ${selected.filename}: ${extract.stderr || extract.stdout}`,
      );
    }

    rmSync(extractedDir, { recursive: true, force: true });
    renameSync(join(stage, 'squashfs-root'), extractedDir);
    const wrapper = `#!/usr/bin/env bash\nexec "${join(extractedDir, 'AppRun')}" "$@"\n`;
    writeFileSync(binPath, wrapper, { mode: 0o755 });
    chmodSync(binPath, 0o755);

    const check = spawnSync(binPath, ['--version'], { encoding: 'utf8' });
    if (check.status !== 0) {
      throw new Error(`Installed appimagetool failed --version: ${check.stderr || check.stdout}`);
    }
    return dest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isMain) {
  try {
    const { dest } = parseArgs(process.argv.slice(2));
    console.log(installAppImageTool({ dest }));
  } catch (err) {
    console.error(
      `[install-appimagetool] ERROR: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
