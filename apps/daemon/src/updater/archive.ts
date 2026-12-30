import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { nodeExecPath } from '@cairn/shared/node-exec-path';

const execFileAsync = promisify(execFile);

function assertSafeArchiveEntry(entryName: string, extractRoot: string): string {
  const normalized = entryName.replaceAll('\\', '/');
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    throw new Error(`unsafe archive entry path: ${entryName}`);
  }
  const resolvedEntry = resolve(extractRoot, normalized);
  const rel = relative(extractRoot, resolvedEntry);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`archive entry escapes destination: ${entryName}`);
  }
  return resolvedEntry;
}

async function verifyTarSafety(archivePath: string, extractRoot: string): Promise<void> {
  const { stdout } = await execFileAsync('tar', ['-tvzf', archivePath], {
    maxBuffer: 8 * 1024 * 1024,
  });
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const parts = line.split(/\s+/);
    const mode = parts[0] ?? '';
    const arrowIndex = line.indexOf(' -> ');
    const entryName =
      arrowIndex !== -1
        ? (line.slice(0, arrowIndex).split(/\s+/).at(-1) ?? '')
        : (parts.at(-1) ?? '');
    const resolvedEntry = assertSafeArchiveEntry(entryName, extractRoot);
    if (mode.startsWith('l') && arrowIndex !== -1) {
      const linkTarget = line.slice(arrowIndex + 4).trim();
      if (isAbsolute(linkTarget)) {
        throw new Error(`absolute symlink target in archive: ${linkTarget}`);
      }
      const resolvedLink = resolve(dirname(resolvedEntry), linkTarget);
      const linkRel = relative(extractRoot, resolvedLink);
      if (linkRel.startsWith('..') || isAbsolute(linkRel)) {
        throw new Error(`symlink target escapes destination: ${linkTarget}`);
      }
    }
  }
}

export async function extractRunnerArchive(archivePath: string, extractDir: string): Promise<void> {
  if (archivePath.endsWith('.tar.gz')) {
    await verifyTarSafety(archivePath, extractDir);
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir]);
    return;
  }
  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      '$z = [System.IO.Compression.ZipFile]::OpenRead($env:ARCHIVE_SRC);',
      'try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }',
    ].join(' ');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        env: { ...process.env, ARCHIVE_SRC: archivePath },
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    for (const rawLine of stdout.split(/\r?\n/)) {
      const entry = rawLine.trim();
      if (entry !== '') assertSafeArchiveEntry(entry, extractDir);
    }
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:ARCHIVE_SRC -DestinationPath $env:ARCHIVE_DST -Force',
      ],
      { env: { ...process.env, ARCHIVE_SRC: archivePath, ARCHIVE_DST: extractDir } },
    );
    return;
  }
  const { stdout } = await execFileAsync('unzip', ['-Z1', archivePath], {
    maxBuffer: 8 * 1024 * 1024,
  });
  for (const rawLine of stdout.split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (entry !== '') assertSafeArchiveEntry(entry, extractDir);
  }
  if (process.platform === 'darwin') {
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', archivePath, extractDir]);
  } else {
    await execFileAsync('unzip', ['-q', archivePath, '-d', extractDir]);
  }
}

export function readSlotVerifiedMarker(
  slotDir: string,
): { version: string; sha256: string } | null {
  const markerPath = join(slotDir, '.verified.json');
  if (!existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      version?: unknown;
      sha256?: unknown;
    };
    if (typeof parsed.version === 'string' && typeof parsed.sha256 === 'string') {
      return { version: parsed.version, sha256: parsed.sha256 };
    }
    return null;
  } catch {
    return null;
  }
}

export async function downloadAndVerifyArchive(opts: {
  url: string;
  size: number;
  sha256: string;
  destPath: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<void> {
  const res = await opts.fetchImpl(opts.url, {
    headers: { 'User-Agent': 'Cairn-Runner' },
    signal: opts.signal,
  });
  if (!res.ok || res.body === null) {
    throw new Error(`download failed HTTP ${res.status}`);
  }
  const hash = createHash('sha256');
  const file = createWriteStream(opts.destPath, { mode: 0o600 });
  let streamError: Error | null = null;
  let drainReject: ((err: Error) => void) | null = null;
  const onFileError = (err: Error) => {
    if (streamError === null) streamError = err;
    drainReject?.(err);
  };
  file.on('error', onFileError);
  const closed = new Promise<void>((resolve) => {
    if (file.closed) {
      resolve();
      return;
    }
    file.once('close', () => {
      drainReject?.(streamError ?? new Error('archive write stream closed unexpectedly'));
      resolve();
    });
  });
  let bytes = 0;
  let finished = false;
  try {
    for await (const chunk of res.body) {
      if (streamError !== null) throw streamError;
      hash.update(chunk);
      bytes += chunk.byteLength;
      if (!file.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          if (streamError !== null) {
            reject(streamError);
            return;
          }
          if (file.closed) {
            reject(new Error('archive write stream closed unexpectedly'));
            return;
          }
          const onDrain = () => {
            drainReject = null;
            resolve();
          };
          drainReject = (err: Error) => {
            file.off('drain', onDrain);
            drainReject = null;
            reject(err);
          };
          file.once('drain', onDrain);
        });
      }
    }
    if (streamError !== null) throw streamError;
    await new Promise<void>((resolveEnd, rejectEnd) => {
      if (streamError !== null) {
        rejectEnd(streamError);
        return;
      }
      if (file.closed) {
        rejectEnd(new Error('archive write stream closed unexpectedly'));
        return;
      }
      const onEndErr = (err: Error) => {
        file.off('finish', onFinish);
        file.off('close', onPrematureClose);
        rejectEnd(err);
      };
      const onFinish = () => {
        file.off('error', onEndErr);
        file.off('close', onPrematureClose);
        resolveEnd();
      };
      const onPrematureClose = () => {
        file.off('error', onEndErr);
        file.off('finish', onFinish);
        rejectEnd(streamError ?? new Error('archive write stream closed unexpectedly'));
      };
      file.once('error', onEndErr);
      file.once('finish', onFinish);
      file.once('close', onPrematureClose);
      file.end();
    });
    finished = true;
  } finally {
    if (!finished && !file.destroyed) {
      file.destroy();
    }
    await closed;
  }
  if (bytes !== opts.size || hash.digest('hex') !== opts.sha256) {
    const err = new Error('checksum-mismatch');
    err.name = 'ChecksumMismatchError';
    throw err;
  }
}

export async function smokeTestSlot(cliPath: string): Promise<void> {
  try {
    await execFileAsync(nodeExecPath(), [cliPath, '--version'], {
      timeout: 10_000,
      env: { ...process.env, CAIRN_SELF_UPDATE_CHILD: '1' },
    });
  } catch (error) {
    const err = new Error(
      `smoke test failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    err.name = 'SmokeTestFailedError';
    throw err;
  }
}
