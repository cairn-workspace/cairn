import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findServerPackageVersionFrom,
  readGitHeadCommit,
  readServerVersionInfo,
} from '../src/services/system/server-version.js';

describe('s154 server version lookup from bundled dist path', () => {
  const tempDirs: string[] = [];

  function makeTempMonorepo(serverPkg: Record<string, unknown>, rootPkg?: Record<string, unknown>) {
    const root = mkdtempSync(join(tmpdir(), 'cairn-s154-ver-'));
    tempDirs.push(root);
    if (rootPkg !== undefined) {
      writeFileSync(join(root, 'package.json'), JSON.stringify(rootPkg), 'utf8');
    }
    const serverDir = join(root, 'apps', 'server');
    const srcServicesDir = join(serverDir, 'src', 'services');
    const distDir = join(serverDir, 'dist');
    const distChunksDir = join(distDir, 'chunks');
    mkdirSync(srcServicesDir, { recursive: true });
    mkdirSync(distChunksDir, { recursive: true });
    writeFileSync(join(serverDir, 'package.json'), JSON.stringify(serverPkg), 'utf8');
    return { root, serverDir, srcServicesDir, distDir, distChunksDir };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('resolves apps/server/package.json from both src/services and bundled dist directories', () => {
    const { distDir, distChunksDir, srcServicesDir } = makeTempMonorepo(
      { name: '@xiechimon/cairn', version: '0.4.7' },
      { name: 'cairn-monorepo', private: true, version: '0.0.0' },
    );

    const legacyFromDistEntry = resolve(join(distDir, 'index.mjs'), '../../..');
    expect(existsSync(join(legacyFromDistEntry, 'package.json'))).toBe(false);

    expect(findServerPackageVersionFrom(srcServicesDir)).toBe('0.4.7');
    expect(findServerPackageVersionFrom(distDir)).toBe('0.4.7');
    expect(findServerPackageVersionFrom(distChunksDir)).toBe('0.4.7');
  });

  it('ignores 0.0.0 placeholder versions', () => {
    const { distDir } = makeTempMonorepo({ name: '@xiechimon/cairn', version: '0.0.0' });
    expect(findServerPackageVersionFrom(distDir)).toBeNull();
  });

  it('never falls into unknown version when package.json or git HEAD is available', () => {
    const info = readServerVersionInfo({
      env: {},
      deployRecordPath: join(tmpdir(), 'non-existent-deploy-status-s154.json'),
      execPath: '/usr/local/bin/node',
      allowGitFallback: true,
    });
    expect(info.version).not.toBeNull();
    const head = readGitHeadCommit();
    if (head !== null) {
      expect(head).toMatch(/^[0-9a-f]{7}$/i);
      expect(info.commit).toBe(head);
    }
  });
});
