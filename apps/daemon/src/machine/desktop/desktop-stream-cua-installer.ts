import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
  safeFetch,
} from '../../backend/managed-runtime.js';
import { ensurePrivateDir } from '../private-fs.js';
import {
  type CuaReleaseAsset,
  cuaBinaryNameFor,
  cuaInstallStagingParent,
  findExtractedFile,
  isExecutable,
  LSREGISTER_PATH,
  toolInstallRoot,
} from './desktop-stream-types.js';

export async function downloadAndInstallCuaRelease(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly cairnHome: string;
  readonly release: CuaReleaseAsset;
  readonly fetchImpl: typeof fetch;
  readonly execCmd: (
    command: string,
    args: readonly string[],
  ) => Promise<{ readonly stdout: string }>;
  readonly closeMcpClient: () => Promise<void>;
  readonly resolveBinary: () => string | null;
}): Promise<void> {
  const { platform, arch, cairnHome, release, fetchImpl, execCmd, closeMcpClient, resolveBinary } =
    input;
  const staging = mkdtempSync(
    join(cuaInstallStagingParent(platform, cairnHome), '.cairn-cua-install-'),
  );
  try {
    const parsedUrl = new URL(release.url);
    const allowLoopbackHttp =
      parsedUrl.protocol === 'http:' &&
      (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
    const downloaded = await safeFetch(fetchImpl, release.url, {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      maxBytes: MAX_DOWNLOAD_BYTES,
      allowLoopbackHttp,
    });
    if (!downloaded.ok) {
      throw new Error(`cua-driver download failed (HTTP ${downloaded.status})`);
    }
    const actualSha = createHash('sha256').update(downloaded.bytes).digest('hex');
    if (actualSha !== release.sha256) {
      throw new Error(
        `cua-driver archive checksum mismatch (expected ${release.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
      );
    }

    const isZip =
      release.archiveFormat === 'zip' || parsedUrl.pathname.toLowerCase().endsWith('.zip');
    const archivePath = join(staging, isZip ? 'cua-driver.zip' : 'cua-driver.tar.gz');
    const unpacked = join(staging, 'unpacked');
    writeFileSync(archivePath, downloaded.bytes);
    mkdirSync(unpacked, { recursive: true });
    if (isZip) {
      if (platform === 'win32') {
        await execCmd('tar', ['-xf', archivePath, '-C', unpacked]);
      } else {
        await execCmd('unzip', ['-q', archivePath, '-d', unpacked]);
      }
    } else {
      await execCmd('tar', ['-xzf', archivePath, '-C', unpacked]);
    }

    await closeMcpClient();

    if (platform === 'darwin') {
      const srcApp = findExtractedFile(unpacked, 'CuaDriver.app');
      if (srcApp === null) {
        throw new Error('downloaded macOS archive does not contain CuaDriver.app');
      }
      await execCmd('codesign', ['--verify', '--deep', '--strict', srcApp]);
      const oldBin = resolveBinary();
      if (oldBin !== null) {
        await execCmd(oldBin, ['stop']).catch(() => {});
      }
      let appDest = '/Applications/CuaDriver.app';
      try {
        accessSync('/Applications', constants.W_OK);
      } catch {
        const userApps = join(homedir(), 'Applications');
        mkdirSync(userApps, { recursive: true });
        appDest = join(userApps, 'CuaDriver.app');
      }
      const backup = `${appDest}.cairn-backup-${process.pid}`;
      rmSync(backup, { recursive: true, force: true });
      const hadExisting = existsSync(appDest);
      if (hadExisting) renameSync(appDest, backup);
      try {
        await execCmd('ditto', [srcApp, appDest]);
        await execCmd('codesign', ['--verify', '--deep', '--strict', appDest]);
        if (isExecutable(LSREGISTER_PATH)) {
          await execCmd(LSREGISTER_PATH, ['-f', appDest]).catch(() => {});
        }
        rmSync(backup, { recursive: true, force: true });
      } catch (err) {
        rmSync(appDest, { recursive: true, force: true });
        if (hadExisting && existsSync(backup)) renameSync(backup, appDest);
        throw err;
      }
    } else {
      const binaryName = cuaBinaryNameFor(platform);
      const srcBin = findExtractedFile(unpacked, binaryName);
      if (srcBin === null) {
        throw new Error(`downloaded archive does not contain ${binaryName} binary`);
      }
      const root = toolInstallRoot(cairnHome, 'cua-driver');
      ensurePrivateDir(root);
      const releasesDir = join(root, 'releases');
      ensurePrivateDir(releasesDir);
      const versionDir = join(releasesDir, `${release.version}-${platform}-${arch}`);
      rmSync(versionDir, { recursive: true, force: true });
      mkdirSync(versionDir, { recursive: true });
      const destBin = join(versionDir, binaryName);
      renameSync(srcBin, destBin);
      if (platform !== 'win32') chmodSync(destBin, 0o755);

      const themeName = platform === 'win32' ? 'cua-cursor-theme.exe' : 'cua-cursor-theme';
      const themeSrc = findExtractedFile(unpacked, themeName);
      if (themeSrc !== null) {
        const destTheme = join(versionDir, themeName);
        renameSync(themeSrc, destTheme);
        if (platform !== 'win32') chmodSync(destTheme, 0o755);
      }

      const { stdout } = await execCmd(destBin, ['--version']);
      if (!stdout.includes(release.version)) {
        throw new Error(`cua-driver validation failed: ${stdout.trim().slice(0, 120)}`);
      }

      const currentLink = join(root, 'current');
      const tmpLink = join(root, `.current-${process.pid}`);
      rmSync(tmpLink, { recursive: true, force: true });
      symlinkSync(versionDir, tmpLink, platform === 'win32' ? 'junction' : 'dir');
      try {
        renameSync(tmpLink, currentLink);
      } catch {
        rmSync(currentLink, { recursive: true, force: true });
        renameSync(tmpLink, currentLink);
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
