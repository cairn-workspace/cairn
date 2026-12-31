import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { scanOutsideUsage } from '../src/usage/outside-usage.js';
import { OutsideUsageCache } from '../src/usage/parse-cache.js';
import { withWalDatabase } from '../src/usage/sqlite-wal.js';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('outside-usage SQLite int64 (> Number.MAX_SAFE_INTEGER) resilience', () => {
  test('OutsideUsageCache.fileState reads NTFS-scale 64-bit inode without RangeError', () => {
    const dir = tempDir('cairn-cache-bigint-');
    const cachePath = join(dir, 'outside-usage.sqlite');
    const cache = new OutsideUsageCache(cachePath);
    cache.close();

    const seed = new DatabaseSync(cachePath);
    seed
      .prepare(
        `INSERT INTO file_state (tool, path, ino, size, mtime, offset, guard_hash, mode, last_total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('codex', '/tmp/rollout.jsonl', 43910096367568488n, 1024, Date.now(), 0, '', 'bytes', 0);
    seed.close();

    const reopened = new OutsideUsageCache(cachePath);
    try {
      const state = reopened.fileState('codex', '/tmp/rollout.jsonl');
      expect(state).not.toBeNull();
      expect(state?.ino).toBe(Number(43910096367568488n));
    } finally {
      reopened.close();
    }
  });

  test('scanOutsideUsage reads Devin SQLite DB with row_id > Number.MAX_SAFE_INTEGER', async () => {
    const home = tempDir('cairn-devin-bigint-');
    const devinDir = join(home, '.local', 'share', 'devin', 'cli');
    mkdirSync(devinDir, { recursive: true });
    const dbPath = join(devinDir, 'sessions.db');
    const now = Date.now();
    const iso = new Date(now).toISOString();

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, model TEXT NOT NULL);
      CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(
      'sess-1',
      join(home, 'work'),
      'swe-2-1-xhigh',
    );
    db.prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?)').run(
      43910096367568488n,
      'sess-1',
      JSON.stringify({
        message_id: 'm1',
        role: 'assistant',
        metadata: {
          request_id: 'req-m1',
          generation_model: 'swe-2-flash-medium',
          created_at: iso,
          metrics: {
            input_tokens: 120,
            output_tokens: 45,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
          },
        },
      }),
      Math.floor(now / 1000),
    );
    db.close();

    const errors: Array<{ tool: string; error: unknown }> = [];
    const rows = await scanOutsideUsage(
      {
        userHome: home,
        cairnDirs: [],
        since: now - 86_400_000,
        cachePath: join(home, 'cache.sqlite'),
      },
      (tool, error) => errors.push({ tool, error }),
    );
    expect(errors).toEqual([]);
    const devinRows = rows.filter((r) => r.tool === 'devin');
    expect(devinRows).toHaveLength(1);
    expect(devinRows[0]).toMatchObject({ tool: 'devin', input: 120, output: 45 });
  });

  test('withWalDatabase reads int64 values > Number.MAX_SAFE_INTEGER without throwing', () => {
    const dir = tempDir('cairn-wal-bigint-');
    const dbPath = join(dir, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
    db.prepare('INSERT INTO items VALUES (?, ?)').run(37717646879415936n, 'ok');
    db.close();

    let seenId: unknown = null;
    withWalDatabase(dbPath, (ro) => {
      const row = ro.prepare('SELECT id, label FROM items').get() as { id: unknown } | undefined;
      seenId = row?.id ?? null;
    });
    expect(seenId).toBe(37717646879415936n);
  });

  test('scanOutsideUsage scans codex jsonl cleanly when cache already holds int64 NTFS inode', async () => {
    const home = tempDir('cairn-codex-bigint-');
    const sessionsDir = join(home, '.codex', 'sessions', '2026', '01', '01');
    mkdirSync(sessionsDir, { recursive: true });
    const rolloutPath = join(sessionsDir, 'rollout-2026-01-01.jsonl');
    const nowIso = new Date().toISOString();
    writeFileSync(
      rolloutPath,
      `${JSON.stringify({
        timestamp: nowIso,
        type: 'token_usage_record',
        payload: {
          response_id: 'resp-bigint-1',
          model: 'gpt-5',
          usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 20 },
        },
      })}\n`,
    );

    const cachePath = join(home, 'outside-usage.sqlite');
    const initCache = new OutsideUsageCache(cachePath);
    initCache.close();
    const seed = new DatabaseSync(cachePath);
    seed
      .prepare(
        `INSERT INTO file_state (tool, path, ino, size, mtime, offset, guard_hash, mode, last_total)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('codex', rolloutPath, 43910096367568488n, 1, 1, 0, '', 'bytes', 0);
    seed.close();

    const errors: Array<{ tool: string; error: unknown }> = [];
    const rows = await scanOutsideUsage(
      {
        userHome: home,
        cairnDirs: [],
        since: Date.now() - 86_400_000,
        cachePath,
      },
      (tool, error) => errors.push({ tool, error }),
    );
    expect(errors).toEqual([]);
    const codexRows = rows.filter((r) => r.tool === 'codex');
    expect(codexRows).toHaveLength(1);
    expect(codexRows[0]).toMatchObject({ tool: 'codex', input: 50, output: 20 });
  });
});
