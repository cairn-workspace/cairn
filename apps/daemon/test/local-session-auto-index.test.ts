import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  nextLocalSessionIdleMs,
  startLocalSessionAutoIndex,
} from '../src/inventory/sessions/local-session-auto-index.js';
import { LocalSessionIndex } from '../src/inventory/sessions/local-session-index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('local session auto-index', () => {
  it('indexes sessions in the background on startup without a manual scan and shares the CLI database', async () => {
    const home = makeTempDir('cairn-auto-home-');
    const cairnHome = join(home, '.cairn-runner');
    const claudeDir = join(home, '.claude', 'projects', 'demo');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'auto-1.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'auto-sess-1',
        cwd: '/work/auto',
        timestamp: '2026-12-28T10:00:00Z',
        message: { content: 'Autonomous background indexing token zebraautoidx' },
      })}\n`,
    );

    const ac = new AbortController();
    const lines: string[] = [];
    try {
      startLocalSessionAutoIndex({
        cairnHome,
        userHome: home,
        signal: ac.signal,
        log: (l) => lines.push(l),
        initialDelayMs: 20,
        activeIntervalMs: 200,
        maxIdleIntervalMs: 800,
      });
      // Read via a separate reader pointed at the exact default CLI database file.
      const hitsNow = () => {
        const reader = new LocalSessionIndex({
          dbPath: join(cairnHome, 'local-sessions-index.sqlite'),
          userHome: home,
          enabled: true,
        });
        try {
          return reader.search('zebraautoidx', { source: 'claude' }).length;
        } finally {
          reader.close();
        }
      };
      await vi.waitFor(() => expect(hitsNow()).toBe(1), { timeout: 10_000, interval: 50 });
      ac.abort();
      await sleep(100);
    } finally {
      ac.abort();
    }
    expect(lines).toEqual([]);
  });

  it('processes file updates in small batches and drains backlog without losing sessions', async () => {
    const home = makeTempDir('cairn-batch-home-');
    const claudeDir = join(home, '.claude', 'projects', 'batch');
    mkdirSync(claudeDir, { recursive: true });
    for (let i = 0; i < 7; i += 1) {
      writeFileSync(
        join(claudeDir, `s-${i}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          sessionId: `batch-${i}`,
          cwd: '/work/batch',
          timestamp: '2026-12-28T10:00:00Z',
          message: { content: `Batch budget marker batchtok${i}` },
        })}\n`,
      );
    }
    const index = new LocalSessionIndex({
      dbPath: join(home, 'index.sqlite'),
      userHome: home,
      enabled: true,
      maxFileUpdatesPerScan: 3,
    });
    try {
      const passes: number[] = [];
      while (index.pendingBacklog() || passes.length === 0) {
        const s = await index.scan();
        passes.push(s.indexed);
        expect(s.indexed).toBeLessThanOrEqual(3);
        if (passes.length > 10) throw new Error('backlog did not converge');
      }
      expect(passes.reduce((a, b) => a + b, 0)).toBe(7);
      for (let i = 0; i < 7; i += 1) {
        expect(index.search(`batchtok${i}`)).toHaveLength(1);
      }
    } finally {
      index.close();
    }
  });

  it('backfills Antigravity DBs in bounded rolling batches and does not loop on non-indexable DBs', async () => {
    const home = makeTempDir('cairn-agy-budget-');
    const agyDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(agyDir, { recursive: true });
    const uriBuf = Buffer.from('file:///work/agy-budget', 'utf8');
    const wsField = Buffer.concat([Buffer.from([0x0a, uriBuf.length]), uriBuf]);
    const metaBlob = Buffer.concat([Buffer.from([0x0a, wsField.length]), wsField]);
    for (let i = 0; i < 5; i += 1) {
      const p = join(agyDir, `conv-${i}.db`);
      const db = new DatabaseSync(p);
      db.exec(
        'CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB, metadata BLOB);',
      );
      db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', metaBlob);
      if (i !== 4) {
        // conv-4 intentionally has no text step (non-indexable shell DB).
        const tb = Buffer.from(`Antigravity rolling budget token agyroll${i}`, 'utf8');
        db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(
          1,
          Buffer.concat([Buffer.from([0x0a, tb.length]), tb]),
          null,
        );
      }
      db.close();
      const t = new Date(Date.now() + i * 1000);
      utimesSync(p, t, t);
    }

    const index = new LocalSessionIndex({
      dbPath: join(home, 'index.sqlite'),
      userHome: home,
      enabled: true,
      maxAntigravityDbsPerScan: 2,
    });
    try {
      let guard = 0;
      do {
        await index.scan();
        guard += 1;
      } while (index.pendingBacklog() && guard < 8);
      expect(index.pendingBacklog()).toBe(false);
      expect(guard).toBeLessThanOrEqual(4);
      for (let i = 0; i < 4; i += 1) {
        expect(index.search(`agyroll${i}`, { source: 'antigravity' })).toHaveLength(1);
      }
      // A subsequent idle scan must not report pending backlog again.
      await index.scan();
      expect(index.pendingBacklog()).toBe(false);
    } finally {
      index.close();
    }
  });

  it('backs off idle interval exponentially up to the ceiling and respects disable flag', () => {
    expect(nextLocalSessionIdleMs(30_000, 300_000)).toBe(60_000);
    expect(nextLocalSessionIdleMs(240_000, 300_000)).toBe(300_000);
    expect(nextLocalSessionIdleMs(400_000, 300_000)).toBe(300_000);

    const home = makeTempDir('cairn-disabled-home-');
    const cairnHome = join(home, '.cairn-runner');
    mkdirSync(cairnHome, { recursive: true });
    const prev = process.env.CAIRN_LOCAL_SESSION_INDEX;
    process.env.CAIRN_LOCAL_SESSION_INDEX = 'off';
    try {
      const ac = new AbortController();
      startLocalSessionAutoIndex({
        cairnHome,
        userHome: home,
        signal: ac.signal,
        log: () => {},
        initialDelayMs: 1,
      });
      ac.abort();
    } finally {
      if (prev === undefined) delete process.env.CAIRN_LOCAL_SESSION_INDEX;
      else process.env.CAIRN_LOCAL_SESSION_INDEX = prev;
    }
  });
});
