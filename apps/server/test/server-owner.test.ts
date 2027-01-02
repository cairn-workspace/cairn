import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { clearServerUrlFile, writeServerUrlFile } from '../src/system/server-owner.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('server-url file lifecycle (#9455)', () => {
  test('writes normalized loopback URL atomically and clears only when URL matches', () => {
    const home = makeTestTempDir('cairn-server-url-');
    dirs.push(home);
    const urlPath = join(home, 'server-url');

    expect(clearServerUrlFile(home, 'http://127.0.0.1:8787')).toBe(false);

    const written = writeServerUrlFile(home, '0.0.0.0', 33557, 12345);
    expect(written).toBe('http://127.0.0.1:33557');
    expect(existsSync(urlPath)).toBe(true);
    expect(readFileSync(urlPath, 'utf8')).toBe('http://127.0.0.1:33557\n');
    expect(statSync(urlPath).mode & 0o777).toBe(0o600);

    expect(clearServerUrlFile(home, 'http://127.0.0.1:99999')).toBe(false);
    expect(existsSync(urlPath)).toBe(true);

    expect(clearServerUrlFile(home, written)).toBe(true);
    expect(existsSync(urlPath)).toBe(false);
  });

  test('preserves server-url if overwritten with invalid or newer content', () => {
    const home = makeTestTempDir('cairn-server-url-overwrite-');
    dirs.push(home);
    const urlPath = join(home, 'server-url');

    const written = writeServerUrlFile(home, '::', 8787, 23456);
    expect(written).toBe('http://[::1]:8787');
    writeFileSync(urlPath, 'http://127.0.0.1:44444\n', 'utf8');

    expect(clearServerUrlFile(home, written)).toBe(false);
    expect(readFileSync(urlPath, 'utf8')).toBe('http://127.0.0.1:44444\n');
  });
});
