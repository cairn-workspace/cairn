import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeProjectsDirs,
  codexSessionDirs,
  count,
  devinDbFiles,
  openCodeDbPaths,
  parsed,
  piSessionDirs,
  recentFiles,
  record,
  sameFingerprint,
  scanAppendableFile,
  settled,
  text,
  uniqueExistingPaths,
  VOLATILE_MTIME_MS,
} from '../src/usage/outside-usage-files.js';
import { OutsideUsageCache, type OutsideUsageFileState } from '../src/usage/parse-cache.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-outside-usage-files-'));
  tempDirs.push(dir);
  return dir;
}

function setSettledMtime(filePath: string, offsetMs = VOLATILE_MTIME_MS + 10_000): void {
  const past = new Date(Date.now() - offsetMs);
  utimesSync(filePath, past, past);
}

describe('outside-usage-files helpers', () => {
  it('normalizes counts, JSON lines, records, and strings safely', () => {
    expect(count(12.6)).toBe(13);
    expect(count(0)).toBe(0);
    expect(count(-5)).toBe(0);
    expect(count(Number.NaN)).toBe(0);
    expect(count(Number.POSITIVE_INFINITY)).toBe(0);
    expect(count('42')).toBe(0);
    expect(parsed('{"a":1}')).toEqual({ a: 1 });
    expect(parsed('not-json')).toBeNull();
    const obj = { k: 'v' };
    expect(record(obj)).toBe(obj);
    expect(record(null)).toEqual({});
    expect(record('str')).toEqual({});
    expect(text('hello')).toBe('hello');
    expect(text(123)).toBe('');
  });

  it('compares inode/size/mtimeMs in sameFingerprint and checks settled threshold', () => {
    const dir = makeTempDir();
    const file = join(dir, 'sample.jsonl');
    writeFileSync(file, '{"a":1}\n');
    expect(settled(statSync(file))).toBe(false);
    setSettledMtime(file);
    const old = statSync(file);
    expect(settled(old)).toBe(true);
    const state: OutsideUsageFileState = {
      tool: 'pi',
      path: file,
      ino: Number(old.ino),
      size: old.size,
      mtime: old.mtimeMs,
      offset: old.size,
      guardHash: 'h',
      mode: '',
      lastTotal: 0,
    };
    expect(sameFingerprint(state, old)).toBe(true);
    expect(sameFingerprint({ ...state, size: old.size + 1 }, old)).toBe(false);
    expect(sameFingerprint({ ...state, ino: state.ino + 1 }, old)).toBe(false);
    expect(sameFingerprint({ ...state, mtime: old.mtimeMs - 1 }, old)).toBe(false);
  });

  it('filters recentFiles recursively by suffix and mtime', async () => {
    const dir = makeTempDir();
    expect(await recentFiles(join(dir, 'missing'), '.jsonl', 0)).toEqual([]);
    const nested = join(dir, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    const keepJsonl = join(nested, 'keep.jsonl');
    const keepLog = join(dir, 'keep.log');
    const staleJsonl = join(dir, 'stale.jsonl');
    writeFileSync(keepJsonl, '1\n');
    writeFileSync(keepLog, '2\n');
    writeFileSync(staleJsonl, '3\n');
    writeFileSync(join(dir, 'ignore.txt'), '4\n');
    const cutoff = Date.now() - 60_000;
    const ancient = new Date(cutoff - 60_000);
    utimesSync(staleJsonl, ancient, ancient);
    expect(await recentFiles(dir, '.jsonl', cutoff)).toEqual([keepJsonl]);
    expect((await recentFiles(dir, ['.jsonl', '.log'], cutoff)).sort()).toEqual(
      [keepJsonl, keepLog].sort(),
    );
  });

  it('deduplicates uniqueExistingPaths by realpath and discovers tool paths with env overrides', () => {
    const home = makeTempDir();
    const real = join(home, 'real-dir');
    const link = join(home, 'link-dir');
    mkdirSync(real);
    symlinkSync(real, link);
    expect(uniqueExistingPaths([join(home, 'missing'), real, link])).toHaveLength(1);

    const extraClaude = join(home, 'custom-claude');
    const extraCodex = join(home, 'custom-codex');
    const extraPi = join(home, 'custom-pi');
    const extraXdg = join(home, 'custom-xdg');
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(extraClaude, 'projects'), { recursive: true });
    mkdirSync(join(home, '.codex', 'sessions'), { recursive: true });
    mkdirSync(join(extraCodex, 'archived_sessions'), { recursive: true });
    mkdirSync(join(home, '.pi', 'agent', 'sessions'), { recursive: true });
    mkdirSync(join(extraPi, 'sessions'), { recursive: true });
    mkdirSync(join(home, '.local', 'share', 'devin', 'cli'), { recursive: true });
    writeFileSync(join(home, '.local', 'share', 'devin', 'cli', 'sessions.db'), '');
    mkdirSync(join(extraXdg, 'devin', 'cli'), { recursive: true });
    writeFileSync(join(extraXdg, 'devin', 'cli', 'sessions.db'), '');
    mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true });
    writeFileSync(join(home, '.local', 'share', 'opencode', 'opencode.db'), '');
    mkdirSync(join(home, '.local', 'share', 'opencode-alt', 'opencode'), { recursive: true });
    writeFileSync(join(home, '.local', 'share', 'opencode-alt', 'opencode', 'opencode.db'), '');
    mkdirSync(join(home, '.local', 'share', 'opencode-flat'), { recursive: true });
    writeFileSync(join(home, '.local', 'share', 'opencode-flat', 'opencode.db'), '');
    mkdirSync(join(home, '.local', 'share', 'unrelated'), { recursive: true });
    writeFileSync(join(home, '.local', 'share', 'unrelated', 'opencode.db'), '');
    mkdirSync(join(extraXdg, 'opencode'), { recursive: true });
    writeFileSync(join(extraXdg, 'opencode', 'opencode.db'), '');

    expect(claudeProjectsDirs(home, { CLAUDE_CONFIG_DIR: '   ' })).toHaveLength(1);
    expect(claudeProjectsDirs(home, { CLAUDE_CONFIG_DIR: extraClaude })).toHaveLength(2);
    expect(codexSessionDirs(home, { CODEX_HOME: extraCodex })).toHaveLength(2);
    expect(piSessionDirs(home, { PI_CODING_AGENT_DIR: extraPi })).toHaveLength(2);
    expect(devinDbFiles(home, { XDG_DATA_HOME: extraXdg })).toHaveLength(2);
    expect(openCodeDbPaths(home, { XDG_DATA_HOME: extraXdg })).toHaveLength(4);
  });
});

describe('scanAppendableFile', () => {
  it('caches settled files, skips unchanged fingerprints, and resumes incremental appends', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'events.jsonl');
    writeFileSync(file, 'line1\nline2\n');
    setSettledMtime(file);

    const cache = new OutsideUsageCache(':memory:');
    try {
      const seenPass1: string[] = [];
      let prevPass1: OutsideUsageFileState | null | undefined;
      await scanAppendableFile('pi', file, cache, (prev) => {
        prevPass1 = prev;
        return {
          line: (l) => seenPass1.push(l),
          finish: () => ({ mode: 'delta', lastTotal: 2 }),
        };
      });
      expect(prevPass1).toBeNull();
      expect(seenPass1).toEqual(['line1', 'line2']);
      expect(cache.fileState('pi', file)?.offset).toBe(Buffer.byteLength('line1\nline2\n'));

      let calledOnUnchanged = false;
      await scanAppendableFile('pi', file, cache, () => {
        calledOnUnchanged = true;
        return { line: () => {}, finish: () => ({ mode: 'delta', lastTotal: 2 }) };
      });
      expect(calledOnUnchanged).toBe(false);

      appendFileSync(file, 'line3\n');
      setSettledMtime(file, VOLATILE_MTIME_MS + 5_000);
      const seenPass3: string[] = [];
      let prevPass3: OutsideUsageFileState | null = null;
      await scanAppendableFile('pi', file, cache, (prev) => {
        prevPass3 = prev;
        return {
          line: (l) => seenPass3.push(l),
          finish: () => ({ mode: 'delta', lastTotal: 3 }),
        };
      });
      expect(prevPass3).not.toBeNull();
      expect(seenPass3).toEqual(['line3']);
      expect(cache.fileState('pi', file)?.lastTotal).toBe(3);
    } finally {
      cache.close();
    }
  });

  it('visits unterminated trailing line without advancing offset until newline arrives', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'partial.jsonl');
    writeFileSync(file, 'first\npartial');
    setSettledMtime(file);

    const cache = new OutsideUsageCache(':memory:');
    try {
      const seen1: string[] = [];
      await scanAppendableFile('pi', file, cache, () => ({
        line: (l) => seen1.push(l),
        finish: () => ({ mode: '', lastTotal: 0 }),
      }));
      expect(seen1).toEqual(['first', 'partial']);
      expect(cache.fileState('pi', file)?.offset).toBe(Buffer.byteLength('first\n'));

      appendFileSync(file, '-done\n');
      setSettledMtime(file, VOLATILE_MTIME_MS + 4_000);
      const seen2: string[] = [];
      await scanAppendableFile('pi', file, cache, () => ({
        line: (l) => seen2.push(l),
        finish: () => ({ mode: '', lastTotal: 0 }),
      }));
      expect(seen2).toEqual(['partial-done']);
      expect(cache.fileState('pi', file)?.offset).toBe(Buffer.byteLength('first\npartial-done\n'));
    } finally {
      cache.close();
    }
  });

  it('resets when prefix changes, skips saving volatile state, and rolls back on error', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'rewritten.jsonl');
    writeFileSync(file, 'aaaa\nbbbb\n');
    setSettledMtime(file);

    const cache = new OutsideUsageCache(':memory:');
    try {
      await scanAppendableFile('pi', file, cache, () => ({
        line: () => {
          cache.putRecord({
            tool: 'pi',
            dedupeKey: 'rec-1',
            file,
            at: Date.now(),
            model: 'm',
            folder: dir,
            provider: 'p',
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
          });
        },
        finish: () => ({ mode: '', lastTotal: 1 }),
      }));

      writeFileSync(file, 'xxxx\nyyyy\nzzzz\n');
      setSettledMtime(file, VOLATILE_MTIME_MS + 3_000);
      let prevOnRewrite: OutsideUsageFileState | null | undefined;
      const seen: string[] = [];
      await scanAppendableFile('pi', file, cache, (prev) => {
        prevOnRewrite = prev;
        return {
          line: (l) => seen.push(l),
          finish: () => ({ mode: '', lastTotal: 3 }),
        };
      });
      expect(prevOnRewrite).toBeNull();
      expect(seen).toEqual(['xxxx', 'yyyy', 'zzzz']);
      expect(cache.rowsSince(0)).toHaveLength(0);

      const volatileFile = join(dir, 'volatile.jsonl');
      writeFileSync(volatileFile, 'fresh\n');
      await scanAppendableFile('pi', volatileFile, cache, () => ({
        line: () => {},
        finish: () => ({ mode: '', lastTotal: 1 }),
      }));
      expect(cache.fileState('pi', volatileFile)).toBeNull();

      const brokenFile = join(dir, 'broken.jsonl');
      writeFileSync(brokenFile, 'boom\n');
      setSettledMtime(brokenFile);
      await expect(
        scanAppendableFile('pi', brokenFile, cache, () => ({
          line: () => {
            throw new Error('collector failure');
          },
          finish: () => ({ mode: '', lastTotal: 0 }),
        })),
      ).rejects.toThrow('collector failure');
      expect(cache.fileState('pi', brokenFile)).toBeNull();
    } finally {
      cache.close();
    }
  });
});
