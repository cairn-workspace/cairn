import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  activeManagedBin,
  antigravityInstallRoot,
  insidePath,
  isLinuxNoexecMount,
  sha256File,
  unsafeManagedVersion,
  verifiedManagedBin,
  verifiedManagedBins,
} from '../src/node/managed-bin.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-managed-bin-'));
  tempDirs.push(dir);
  return dir;
}

function writeInstalledVersion(
  root: string,
  version: string,
  content: string,
  options?: { binRelPath?: string; overrideSha?: string; args?: unknown },
): string {
  const versionDir = join(root, 'versions', version);
  const binRelPath = options?.binRelPath ?? 'bin/tool';
  const binPath = join(versionDir, binRelPath);
  mkdirSync(join(versionDir, 'bin'), { recursive: true });
  writeFileSync(binPath, content, { mode: 0o755 });
  const binSha256 = options?.overrideSha ?? sha256File(binPath);
  writeFileSync(
    join(versionDir, '.install-complete'),
    JSON.stringify({
      binRelPath,
      binSha256,
      ...(options?.args !== undefined ? { args: options.args } : {}),
    }),
    'utf8',
  );
  return versionDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('managed-bin', () => {
  test('isLinuxNoexecMount picks longest matching mount point and unescapes spaces', () => {
    const mounts = [
      '/dev/sda1 / ext4 rw,relatime 0 0',
      'tmpfs /home/user/my\\040home tmpfs rw,nosuid,noexec 0 0',
      'tmpfs /home/user/my\\040home/exec-ok tmpfs rw,nosuid 0 0',
    ].join('\n');

    expect(isLinuxNoexecMount('/var/lib/cairn', mounts)).toBe(false);
    expect(isLinuxNoexecMount('/home/user/my home/tools/agy', mounts)).toBe(true);
    expect(isLinuxNoexecMount('/home/user/my home/exec-ok/agy', mounts)).toBe(false);
  });

  test('antigravityInstallRoot relocates to XDG_CACHE_HOME when preferred dir is on noexec Linux mount', () => {
    const mounts = ['/dev/sda1 / ext4 rw 0 0', 'tmpfs /noexec-home tmpfs rw,noexec 0 0'].join('\n');

    expect(
      antigravityInstallRoot(
        '/noexec-home/.cairn',
        { XDG_CACHE_HOME: '/var/cache' },
        'darwin',
        mounts,
      ),
    ).toBe(join('/noexec-home/.cairn', 'tools', 'antigravity'));

    expect(
      antigravityInstallRoot(
        '/noexec-home/.cairn',
        { XDG_CACHE_HOME: '/var/cache' },
        'linux',
        mounts,
      ),
    ).toBe(join('/var/cache', 'cairn', 'tools', 'antigravity'));

    expect(
      antigravityInstallRoot(
        '/noexec-home/.cairn',
        { XDG_CACHE_HOME: '/noexec-home/cache' },
        'linux',
        mounts,
      ),
    ).toBe(join('/noexec-home/.cairn', 'tools', 'antigravity'));
  });

  test('insidePath and unsafeManagedVersion reject traversal and dot-prefixed names', () => {
    expect(insidePath('/a/b', '/a/b')).toBe(true);
    expect(insidePath('/a/b', '/a/b/c')).toBe(true);
    expect(insidePath('/a/b', '/a/bc')).toBe(false);
    expect(insidePath('/a/b', '/a/c')).toBe(false);

    expect(unsafeManagedVersion('')).toBe(true);
    expect(unsafeManagedVersion('.hidden')).toBe(true);
    expect(unsafeManagedVersion('../1.0.0')).toBe(true);
    expect(unsafeManagedVersion('1.0\\0')).toBe(true);
    expect(unsafeManagedVersion('1.6.7')).toBe(false);
  });

  test('verifiedManagedBin validates sha256, rejects traversal/symlinks, and preserves string args', () => {
    const root = makeTempDir();
    const okDir = writeInstalledVersion(root, '1.6.7', 'binary-payload', { args: ['acp'] });
    const ok = verifiedManagedBin(okDir);
    expect(ok).toEqual({ command: join(okDir, 'bin/tool'), args: ['acp'] });

    const badShaDir = writeInstalledVersion(root, '1.6.8', 'payload', {
      overrideSha: '0'.repeat(64),
    });
    expect(verifiedManagedBin(badShaDir)).toBeNull();

    const traversalDir = join(root, 'versions', '1.6.9');
    mkdirSync(traversalDir, { recursive: true });
    writeFileSync(
      join(traversalDir, '.install-complete'),
      JSON.stringify({
        binRelPath: '../1.6.7/bin/tool',
        binSha256: sha256File(join(okDir, 'bin/tool')),
      }),
      'utf8',
    );
    expect(verifiedManagedBin(traversalDir)).toBeNull();

    if (process.platform !== 'win32') {
      const outside = join(root, 'outside-bin');
      writeFileSync(outside, 'outside-payload', { mode: 0o755 });
      const symDir = join(root, 'versions', '1.6.10');
      mkdirSync(join(symDir, 'bin'), { recursive: true });
      symlinkSync(outside, join(symDir, 'bin/tool'));
      writeFileSync(
        join(symDir, '.install-complete'),
        JSON.stringify({ binRelPath: 'bin/tool', binSha256: sha256File(outside) }),
        'utf8',
      );
      expect(verifiedManagedBin(symDir)).toBeNull();
    }
  });

  test('verifiedManagedBins sorts descending and activeManagedBin honors current.json with fallback', () => {
    const root = makeTempDir();
    const v1 = writeInstalledVersion(root, '1.5.0', 'v1');
    const v2 = writeInstalledVersion(root, '1.6.7', 'v2');
    writeInstalledVersion(root, '1.7.0', 'v3', { overrideSha: 'f'.repeat(64) });

    const all = verifiedManagedBins(join(root, 'versions'), ['1.5.0', '1.7.0', '1.6.7']);
    expect(all.map((b) => b.command)).toEqual([join(v2, 'bin/tool'), join(v1, 'bin/tool')]);

    writeFileSync(join(root, 'current.json'), JSON.stringify({ version: '1.5.0' }), 'utf8');
    expect(activeManagedBin(root)?.version).toBe('1.5.0');

    writeFileSync(join(root, 'current.json'), JSON.stringify({ version: '1.7.0' }), 'utf8');
    expect(activeManagedBin(root)?.version).toBe('1.6.7');

    expect(activeManagedBin(makeTempDir())).toBeNull();
  });
});
