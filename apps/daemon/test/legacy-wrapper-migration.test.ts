import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { migrateLegacyRunnerWrapper } from '../src/machine/legacy-wrapper.js';
import { testTempDir } from './test-temp-dir.js';

const wrapperBody =
  '#!/bin/sh\nCAIRN_UPDATE_FEED_URL=https://feed.example.test/runner-feed\nexport CAIRN_UPDATE_FEED_URL\nexec node "$HOME/.cairn-runner/dist/cli.mjs" "$@"\n';

function binDir(home: string): string {
  const dir = join(home, '.local', 'bin');
  mkdirSync(dir, { recursive: true });
  return dir;
}

const savedHome = process.env.HOME;
afterEach(() => {
  process.env.HOME = savedHome;
});

describe('migrateLegacyRunnerWrapper', () => {
  test('moves our legacy wrapper to cairn-runner preserving its content', () => {
    const home = testTempDir('cairn-legacy-wrapper-');
    const dir = binDir(home);
    const legacy = join(dir, 'cairn');
    writeFileSync(legacy, wrapperBody);
    chmodSync(legacy, 0o755);

    expect(migrateLegacyRunnerWrapper(home)).toBe(true);

    const target = join(dir, 'cairn-runner');
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe(wrapperBody);
    expect(lstatSync(target).mode & 0o111).not.toBe(0);
  });

  test('leaves a symlink named cairn alone even when it points at our wrapper', () => {
    const home = testTempDir('cairn-legacy-symlink-');
    const dir = binDir(home);
    const real = join(home, 'real-wrapper');
    writeFileSync(real, wrapperBody);
    symlinkSync(real, join(dir, 'cairn'));

    expect(migrateLegacyRunnerWrapper(home)).toBe(false);

    expect(lstatSync(join(dir, 'cairn')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, 'cairn-runner'))).toBe(false);
    expect(readFileSync(real, 'utf8')).toBe(wrapperBody);
  });

  test('leaves a foreign regular file named cairn alone', () => {
    const home = testTempDir('cairn-legacy-foreign-');
    const dir = binDir(home);
    const foreign = '#!/bin/sh\nexec node /app/dist/index.mjs "$@"\n';
    writeFileSync(join(dir, 'cairn'), foreign);

    expect(migrateLegacyRunnerWrapper(home)).toBe(false);

    expect(readFileSync(join(dir, 'cairn'), 'utf8')).toBe(foreign);
    expect(existsSync(join(dir, 'cairn-runner'))).toBe(false);
  });

  test('does nothing when there is no legacy wrapper or bin directory', () => {
    const home = testTempDir('cairn-legacy-none-');
    expect(migrateLegacyRunnerWrapper(home)).toBe(false);
    expect(existsSync(join(home, '.local', 'bin', 'cairn-runner'))).toBe(false);
  });
});
