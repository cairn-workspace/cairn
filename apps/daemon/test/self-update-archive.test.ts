import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadAndVerifyArchive,
  extractRunnerArchive,
  readSlotVerifiedMarker,
} from '../src/updater/archive.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('self-update archive helpers', () => {
  it('extracts a safe tar.gz archive including an in-root relative symlink', async () => {
    const work = makeTempDir('cairn-arch-safe-');
    const src = join(work, 'src');
    const dst = join(work, 'dst');
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, 'hello.txt'), 'ok', 'utf8');
    symlinkSync('hello.txt', join(src, 'link.txt'));
    const tgz = join(work, 'safe.tar.gz');
    execFileSync('tar', ['-czf', tgz, '-C', src, 'hello.txt', 'link.txt']);

    await extractRunnerArchive(tgz, dst);
    expect(readFileSync(join(dst, 'hello.txt'), 'utf8')).toBe('ok');
  });

  it('rejects a tar.gz archive containing a symlink that escapes extractDir', async () => {
    const work = makeTempDir('cairn-arch-esc-');
    const src = join(work, 'src');
    const dst = join(work, 'dst');
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    symlinkSync('../../outside.txt', join(src, 'bad-link'));
    const tgz = join(work, 'escape-link.tar.gz');
    execFileSync('tar', ['-czf', tgz, '-C', src, 'bad-link']);

    await expect(extractRunnerArchive(tgz, dst)).rejects.toThrow(
      /symlink target escapes destination/,
    );
  });

  it('rejects a tar.gz archive with path traversal entry', async () => {
    const work = makeTempDir('cairn-arch-trav-');
    const nested = join(work, 'a', 'b');
    const dst = join(work, 'dst');
    mkdirSync(nested, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(work, 'a', 'parent.txt'), 'x', 'utf8');
    const tgz = join(work, 'trav.tar.gz');
    execFileSync('tar', ['-cPzf', tgz, '-C', nested, '../parent.txt']);

    await expect(extractRunnerArchive(tgz, dst)).rejects.toThrow(/unsafe archive entry path/);

    const absTgz = join(work, 'abs.tar.gz');
    execFileSync('tar', ['-cPzf', absTgz, join(work, 'a', 'parent.txt')]);
    await expect(extractRunnerArchive(absTgz, dst)).rejects.toThrow(/unsafe archive entry path/);
  });

  it('reads valid verified markers and returns null for missing or malformed markers', () => {
    const dir = makeTempDir('cairn-arch-marker-');
    expect(readSlotVerifiedMarker(dir)).toBeNull();

    writeFileSync(
      join(dir, '.verified.json'),
      JSON.stringify({ version: '1.2.3', sha256: 'deadbeef' }),
      'utf8',
    );
    expect(readSlotVerifiedMarker(dir)).toEqual({ version: '1.2.3', sha256: 'deadbeef' });

    writeFileSync(
      join(dir, '.verified.json'),
      JSON.stringify({ version: 123, sha256: 'deadbeef' }),
      'utf8',
    );
    expect(readSlotVerifiedMarker(dir)).toBeNull();
  });

  it('downloads and verifies archive bytes and rejects null body or hash mismatch', async () => {
    const dir = makeTempDir('cairn-arch-dl-');
    const payload = Buffer.from('runner-archive-bytes');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const destPath = join(dir, 'runner.tar.gz');

    await downloadAndVerifyArchive({
      url: 'https://example.invalid/runner.tar.gz',
      size: payload.byteLength,
      sha256,
      destPath,
      fetchImpl: async () => new Response(payload, { status: 200 }),
    });
    expect(readFileSync(destPath)).toEqual(payload);

    await expect(
      downloadAndVerifyArchive({
        url: 'https://example.invalid/empty.tar.gz',
        size: 0,
        sha256,
        destPath: join(dir, 'empty.tar.gz'),
        fetchImpl: async () => new Response(null, { status: 200 }),
      }),
    ).rejects.toThrow(/download failed HTTP 200/);

    await expect(
      downloadAndVerifyArchive({
        url: 'https://example.invalid/bad.tar.gz',
        size: payload.byteLength,
        sha256: '0'.repeat(64),
        destPath: join(dir, 'bad.tar.gz'),
        fetchImpl: async () => new Response(payload, { status: 200 }),
      }),
    ).rejects.toThrow();
  });

  it('extracts a safe zip archive on non-win32 platforms', async () => {
    const work = makeTempDir('cairn-arch-zip-');
    const src = join(work, 'src');
    const dst = join(work, 'dst');
    mkdirSync(src, { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, 'payload.txt'), 'zip-ok', 'utf8');
    const zipPath = join(work, 'safe.zip');
    execFileSync('python3', [
      '-c',
      'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); z.write(sys.argv[2], "payload.txt"); z.close()',
      zipPath,
      join(src, 'payload.txt'),
    ]);

    await extractRunnerArchive(zipPath, dst);
    expect(readFileSync(join(dst, 'payload.txt'), 'utf8')).toBe('zip-ok');
  });

  it('rejects a zip archive containing a zip-slip traversal entry before extraction', async () => {
    const work = makeTempDir('cairn-arch-zipslip-');
    const dst = join(work, 'dst');
    mkdirSync(dst, { recursive: true });
    const zipPath = join(work, 'slip.zip');
    execFileSync('python3', [
      '-c',
      'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); z.writestr("../escape.txt", "pwned"); z.close()',
      zipPath,
    ]);

    await expect(extractRunnerArchive(zipPath, dst)).rejects.toThrow(/unsafe archive entry path/);
    expect(existsSync(join(work, 'escape.txt'))).toBe(false);
  });

  it('propagates write-stream errors when destPath is an existing directory', async () => {
    const dir = makeTempDir('cairn-arch-eisdir-');
    const payload = Buffer.from('archive-bytes', 'utf8');
    await expect(
      downloadAndVerifyArchive({
        url: 'https://example.invalid/eisdir.tar.gz',
        size: payload.byteLength,
        sha256: createHash('sha256').update(payload).digest('hex'),
        destPath: dir,
        fetchImpl: async () => new Response(payload, { status: 200 }),
      }),
    ).rejects.toThrow(/EISDIR|illegal operation on a directory|EPERM|EACCES/i);
  });
});
