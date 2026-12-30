import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupStaleEmptyParentServerDb,
  resolveCairnHome,
  resolveServerDataDir,
} from '../src/node/cairn-paths.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-paths-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveCairnHome and resolveServerDataDir', () => {
  it('unifies CLI and desktop cairnHome when desktop appDataDir has an active install', () => {
    const home = makeTempDir();
    const desktopDir = join(home, 'Library', 'Application Support', 'com.xiechimon.cairn');
    mkdirSync(join(desktopDir, 'server'), { recursive: true });
    writeFileSync(join(desktopDir, 'server', 'server.db'), 'sqlite-data');

    const cliResolved = resolveCairnHome({ env: {}, platform: 'darwin', userHome: home });
    const desktopResolved = resolveCairnHome({
      env: { CAIRN_HOME: desktopDir },
      platform: 'darwin',
      userHome: home,
    });

    expect(cliResolved).toBe(resolve(desktopDir));
    expect(desktopResolved).toBe(resolve(desktopDir));
    expect(resolveServerDataDir({ env: {}, platform: 'darwin', userHome: home })).toBe(
      join(resolve(desktopDir), 'server'),
    );
  });

  it('keeps ~/.cairn when no desktop install exists or standalone ~/.cairn/server/server.db exists', () => {
    const home = makeTempDir();
    expect(resolveCairnHome({ env: {}, platform: 'darwin', userHome: home })).toBe(
      resolve(join(home, '.cairn')),
    );

    const desktopDir = join(home, 'Library', 'Application Support', 'com.xiechimon.cairn');
    mkdirSync(join(desktopDir, 'server'), { recursive: true });
    writeFileSync(join(desktopDir, 'server', 'server.db'), 'desktop');
    mkdirSync(join(home, '.cairn', 'server'), { recursive: true });
    writeFileSync(join(home, '.cairn', 'server', 'server.db'), 'standalone');

    expect(resolveCairnHome({ env: {}, platform: 'darwin', userHome: home })).toBe(
      resolve(join(home, '.cairn')),
    );
  });

  it('respects explicitHome and CAIRN_HOME overrides across platforms', () => {
    const home = makeTempDir();
    expect(
      resolveCairnHome({
        env: { CAIRN_HOME: '/tmp/from-env' },
        userHome: home,
        explicitHome: '/tmp/explicit-home',
      }),
    ).toBe(resolve('/tmp/explicit-home'));
    expect(
      resolveCairnHome({
        env: { CAIRN_HOME: '  /tmp/from-env  ' },
        userHome: home,
      }),
    ).toBe(resolve('/tmp/from-env'));
  });

  it('removes a stale 0-byte parent server.db only when no WAL/SHM exists and preserves non-empty files', () => {
    const root = makeTempDir();
    const serverDir = join(root, 'server');
    mkdirSync(serverDir, { recursive: true });
    const realDbPath = join(serverDir, 'server.db');
    const strayParentDb = join(root, 'server.db');

    writeFileSync(strayParentDb, '');
    expect(cleanupStaleEmptyParentServerDb(realDbPath)).toBe(true);
    expect(existsSync(strayParentDb)).toBe(false);

    writeFileSync(strayParentDb, '');
    writeFileSync(`${strayParentDb}-wal`, 'active');
    expect(cleanupStaleEmptyParentServerDb(realDbPath)).toBe(false);
    expect(existsSync(strayParentDb)).toBe(true);
    rmSync(`${strayParentDb}-wal`);

    writeFileSync(strayParentDb, 'non-empty');
    expect(cleanupStaleEmptyParentServerDb(realDbPath)).toBe(false);
    expect(existsSync(strayParentDb)).toBe(true);
  });
});
