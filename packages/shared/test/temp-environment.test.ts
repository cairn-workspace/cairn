import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createTempEnvironment } from '../src/node/temp-environment.js';

const tempDirs: string[] = [];

function makeBaseDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-temp-env-base-'));
  tempDirs.push(dir);
  return dir;
}

describe('createTempEnvironment', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('creates isolated temp root with lease and removes it on cleanup', () => {
    const base = makeBaseDir();
    const env = createTempEnvironment({
      CAIRN_TEST_TEMP_ROOT: base,
      CAIRN_HEAVY_SLOTS_DIR: '/custom/slots',
    });
    try {
      expect(env.root.startsWith(base)).toBe(true);
      expect(env.env.TMPDIR).toBe(join(env.root, 'tmp'));
      expect(env.env.CAIRN_RUNTIME_TEMP_ROOT).toBe(join(env.root, 'tmp'));
      expect(env.env.CAIRN_TEST_TEMP_ROOT).toBe(env.root);
      expect(env.env.CAIRN_HEAVY_SLOTS_DIR).toBe('/custom/slots');
      expect(existsSync(join(env.env.TMPDIR, '.lease'))).toBe(true);
    } finally {
      env.cleanup();
    }
    expect(existsSync(env.root)).toBe(false);
  });

  test('nests inside matching CAIRN_RUNTIME_TEMP_ROOT and uses default heavy slots dir when unset', () => {
    const base = makeBaseDir();
    const runtimeRoot = join(base, 'tmp');
    const env = createTempEnvironment({
      CAIRN_TEST_TEMP_ROOT: base,
      CAIRN_RUNTIME_TEMP_ROOT: runtimeRoot,
    });
    try {
      expect(env.root.startsWith(runtimeRoot)).toBe(true);
      if (process.platform === 'linux') {
        expect(env.env.CAIRN_HEAVY_SLOTS_DIR).toBe('/tmp/cairn-heavy-slots');
      } else {
        expect(env.env.CAIRN_HEAVY_SLOTS_DIR.length).toBeGreaterThan(0);
      }
    } finally {
      env.cleanup();
    }
    expect(existsSync(env.root)).toBe(false);
  });

  test('defaults temp root under HOME/.cache/lane-tmp when CAIRN_TEST_TEMP_ROOT is unset', () => {
    const base = makeBaseDir();
    const env = createTempEnvironment({
      HOME: base,
      CAIRN_HEAVY_SLOTS_DIR: '/custom/slots',
    });
    try {
      expect(env.root.startsWith(join(base, '.cache', 'lane-tmp'))).toBe(true);
    } finally {
      env.cleanup();
    }
    expect(existsSync(env.root)).toBe(false);
  });
});
