import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OUTSIDE_USAGE_RETENTION_DAYS,
  OUTSIDE_USAGE_RETENTION_MS,
  OutsideUsageCache,
} from '../src/usage/parse-cache.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-outside-usage-retention-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('OutsideUsageCache retention and incremental auto_vacuum', () => {
  it('enables PRAGMA auto_vacuum = INCREMENTAL on new cache databases', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'outside-usage-cache.db');
    const cache = new OutsideUsageCache(dbPath);
    cache.close();

    const raw = new DatabaseSync(dbPath);
    try {
      const row = raw.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined;
      expect(row?.auto_vacuum).toBe(2);
    } finally {
      raw.close();
    }
  });

  it('migrates an existing auto_vacuum = NONE cache database to INCREMENTAL', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'outside-usage-cache.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA auto_vacuum = NONE;
      CREATE TABLE file_state (
        tool TEXT NOT NULL, path TEXT NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL,
        mtime REAL NOT NULL, offset INTEGER NOT NULL, guard_hash TEXT NOT NULL,
        mode TEXT NOT NULL, last_total INTEGER NOT NULL, PRIMARY KEY (tool, path)
      ) WITHOUT ROWID;
      CREATE TABLE usage_records (
        tool TEXT NOT NULL, dedupe_key TEXT NOT NULL, file TEXT NOT NULL, at INTEGER NOT NULL,
        model TEXT NOT NULL, folder TEXT NOT NULL, provider TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '', input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL NOT NULL DEFAULT 0,
        thinking INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0,
        cache_write_1h INTEGER NOT NULL DEFAULT 0, speed TEXT NOT NULL DEFAULT '',
        service_tier TEXT NOT NULL DEFAULT '', PRIMARY KEY (tool, dedupe_key)
      );
      PRAGMA user_version = 3;
    `);
    legacy.close();

    const cache = new OutsideUsageCache(dbPath);
    cache.close();

    const raw = new DatabaseSync(dbPath);
    try {
      const row = raw.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined;
      expect(row?.auto_vacuum).toBe(2);
    } finally {
      raw.close();
    }
  });

  it('prunes records older than the 30-day retention cutoff while keeping recent rows and file_state', () => {
    expect(OUTSIDE_USAGE_RETENTION_DAYS).toBe(30);
    expect(OUTSIDE_USAGE_RETENTION_MS).toBe(30 * 24 * 60 * 60 * 1000);

    const dir = makeTempDir();
    const dbPath = join(dir, 'outside-usage-cache.db');
    const cache = new OutsideUsageCache(dbPath);
    const now = Date.parse('2026-12-30T12:00:00Z');
    const cutoff = now - OUTSIDE_USAGE_RETENTION_MS;

    cache.saveFileState({
      tool: 'claude',
      path: '/tmp/old-log.jsonl',
      ino: 1,
      size: 100,
      mtime: cutoff - 1000,
      offset: 100,
      guardHash: 'abc',
      mode: 'jsonl',
      lastTotal: 10,
    });
    cache.putRecord({
      tool: 'claude',
      dedupeKey: 'expired-1',
      file: '/tmp/old-log.jsonl',
      at: cutoff - 1,
      model: 'claude-sonnet-4',
      folder: '/tmp/proj',
      provider: 'anthropic',
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
    });
    cache.putRecord({
      tool: 'claude',
      dedupeKey: 'fresh-1',
      file: '/tmp/new-log.jsonl',
      at: cutoff,
      model: 'claude-sonnet-4',
      folder: '/tmp/proj',
      provider: 'anthropic',
      input: 200,
      output: 80,
      cacheRead: 0,
      cacheWrite: 0,
    });

    const deleted = cache.pruneOlderThan(cutoff);
    expect(deleted).toBe(1);
    const remaining = cache.rowsSince(0);
    expect(remaining.map((r) => r.dedupeKey)).toEqual(['fresh-1']);
    expect(cache.fileState('claude', '/tmp/old-log.jsonl')).not.toBeNull();
    cache.close();
  });
});
