import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isWithinRoot } from '@cairn/shared/path-boundary';
import { afterEach, describe, expect, test } from 'vitest';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('isWithinRoot', () => {
  test('allows descendant paths inside root', () => {
    expect(isWithinRoot('/srv/root', '/srv/root/a')).toBe(true);
    expect(isWithinRoot('/srv/root', '/srv/root/a/b/c.txt')).toBe(true);
    expect(isWithinRoot('/srv/root/', '/srv/root/a')).toBe(true);
    expect(isWithinRoot('/srv/root', '/srv/root/a/../b')).toBe(true);
  });

  test('respects allowRoot for self-equality', () => {
    expect(isWithinRoot('/srv/root', '/srv/root')).toBe(true);
    expect(isWithinRoot('/srv/root/', '/srv/root')).toBe(true);
    expect(isWithinRoot('/srv/root', '/srv/root/.')).toBe(true);

    expect(isWithinRoot('/srv/root', '/srv/root', { allowRoot: false })).toBe(false);
    expect(isWithinRoot('/srv/root/', '/srv/root', { allowRoot: false })).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root/.', { allowRoot: false })).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root/child', { allowRoot: false })).toBe(true);
  });

  test('rejects parent traversal and sibling prefix collisions', () => {
    expect(isWithinRoot('/srv/root', '/srv/root/..')).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root/../etc/passwd')).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root/a/b/../../../outside')).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root-other/file.txt')).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root2')).toBe(false);
  });

  test('allows legitimate double-dot-prefixed names inside root', () => {
    expect(isWithinRoot('/srv/root', '/srv/root/..foo')).toBe(true);
    expect(isWithinRoot('/srv/root', '/srv/root/..config/AGENTS.md')).toBe(true);
    expect(isWithinRoot('/srv/root', '/srv/root/..config/AGENTS.md', { allowRoot: false })).toBe(
      true,
    );
  });

  test('handles filesystem root cleanly', () => {
    expect(isWithinRoot('/', '/etc/passwd')).toBe(true);
    expect(isWithinRoot('/', '/')).toBe(true);
    expect(isWithinRoot('/', '/', { allowRoot: false })).toBe(false);
  });

  test('rejects empty strings and null bytes', () => {
    expect(isWithinRoot('', '/srv/root')).toBe(false);
    expect(isWithinRoot('/srv/root', '')).toBe(false);
    expect(isWithinRoot('/srv/root', '/srv/root/a\0b')).toBe(false);
    expect(isWithinRoot('/srv/root\0', '/srv/root/a')).toBe(false);
  });

  test('enforces case sensitivity on POSIX platforms', () => {
    if (process.platform === 'win32') return;
    expect(isWithinRoot('/srv/Root', '/srv/root/file.txt')).toBe(false);
    expect(isWithinRoot('/srv/root/Sub', '/srv/root/sub/file.txt')).toBe(false);
  });

  test('enforces symlink containment after realpath resolution', () => {
    const base = makeTempDir('cairn-path-boundary-');
    const root = join(base, 'root');
    const outside = join(base, 'outside');
    mkdirSync(join(root, 'nested'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const outsideFile = join(outside, 'secret.txt');
    const insideFile = join(root, 'nested', 'ok.txt');
    writeFileSync(outsideFile, 'secret');
    writeFileSync(insideFile, 'ok');

    const escapeLink = join(root, 'escape.txt');
    const insideLink = join(root, 'inside.txt');
    const rootLink = join(root, 'self');
    symlinkSync(outsideFile, escapeLink);
    symlinkSync(insideFile, insideLink);
    symlinkSync(root, rootLink);

    const realRoot = realpathSync(root);
    expect(isWithinRoot(realRoot, realpathSync(escapeLink))).toBe(false);
    expect(isWithinRoot(realRoot, realpathSync(insideLink))).toBe(true);
    expect(isWithinRoot(realRoot, realpathSync(insideLink), { allowRoot: false })).toBe(true);
    expect(isWithinRoot(realRoot, realpathSync(rootLink))).toBe(true);
    expect(isWithinRoot(realRoot, realpathSync(rootLink), { allowRoot: false })).toBe(false);
  });
});
