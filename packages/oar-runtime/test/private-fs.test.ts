import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensurePrivateDir } from '../src/mcp/private-fs.js';

describe('ensurePrivateDir', () => {
  it('creates nested directories recursively with 0o700 permissions', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-private-fs-'));
    try {
      const nested = join(root, 'level-1', 'level-2', 'secrets');
      ensurePrivateDir(nested);

      expect(existsSync(nested)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(nested).mode & 0o777).toBe(0o700);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('tightens permissions of an existing looser directory to 0o700', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-private-fs-existing-'));
    try {
      const target = join(root, 'existing');
      mkdirSync(target, { mode: 0o755 });
      if (process.platform !== 'win32') {
        chmodSync(target, 0o755);
        expect(statSync(target).mode & 0o777).toBe(0o755);
      }

      ensurePrivateDir(target);

      if (process.platform !== 'win32') {
        expect(statSync(target).mode & 0o777).toBe(0o700);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
