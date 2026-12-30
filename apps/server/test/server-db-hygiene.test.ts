import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-server-db-hygiene-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('openDbWithHandle parent server.db hygiene', () => {
  it('removes a stale 0-byte parent server.db when opening server/server.db', () => {
    const cairnHome = makeTempDir();
    const strayParentDb = join(cairnHome, 'server.db');
    const realDbPath = join(cairnHome, 'server', 'server.db');
    mkdirSync(join(cairnHome, 'server'), { recursive: true });
    writeFileSync(strayParentDb, '');

    const opened = openDbWithHandle(realDbPath);
    try {
      expect(existsSync(realDbPath)).toBe(true);
      expect(existsSync(strayParentDb)).toBe(false);
    } finally {
      opened.close();
    }
  });
});
