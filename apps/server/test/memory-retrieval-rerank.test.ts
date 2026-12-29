import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory/memory-files.js';
import { reconcileMemoryFts, searchMemoryFts } from '../src/services/memory/memory-index.js';
import { isNonAuthoritativeMemoryDoc } from '../src/services/memory/memory-stale-rules.js';
import { executeMemorySearchTool } from '../src/services/memory/memory-tools-vnext.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-mem-rerank-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('memory retrieval rerank and bi-temporal search metadata', () => {
  test('ranks higher unique query-token coverage above repeated single-token distractors', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/distractor.md',
        content: '# Distractor\n\nBuild build build pipeline notes for general build tasks.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/target.md',
        content: '# Nimbus Build\n\nThe Nimbus project runs release builds on mac-studio-02.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );

    reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });
    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'Which machine should run builds for the Nimbus project?',
    });

    expect(hits[0]?.relPath).toBe('memory/target.md');
  });

  test('penalizes superseded documents and prefers fresher active documents', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    const oldDoc = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/port-old.md',
        content: '# Gateway Port\n\n[superseded] Gateway health check listens on port 8080.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    const oldDate = new Date('2026-01-10T00:00:00Z');
    utimesSync(oldDoc.document.absPath, oldDate, oldDate);

    const newDoc = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/port-new.md',
        content: '# Gateway Port\n\nGateway health check now listens on port 9090.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    const newDate = new Date('2026-03-15T00:00:00Z');
    utimesSync(newDoc.document.absPath, newDate, newDate);

    reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });
    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'gateway health check port',
    });

    expect(hits[0]?.relPath).toBe('memory/port-new.md');
    expect(hits[0]?.superseded).toBe(false);
    expect(hits[1]?.relPath).toBe('memory/port-old.md');
    expect(hits[1]?.superseded).toBe(true);
  });

  test('surfaces updatedDate, superseded, multi-hit guidance, and zero-hit bilingual hint', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    const doc1 = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/office-old.md',
        content: '# Office\n\n[superseded] Studio address was 100 Old St.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    const d1 = new Date('2026-01-05T00:00:00Z');
    utimesSync(doc1.document.absPath, d1, d1);

    const doc2 = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/office-new.md',
        content: '# Office\n\nStudio address moved to 200 New Ave.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    const d2 = new Date('2026-03-20T00:00:00Z');
    utimesSync(doc2.document.absPath, d2, d2);

    const multi = executeMemorySearchTool(
      { db, dataDir, teamId: 'team-1' },
      { action: 'search', query: 'studio address' },
    ) as {
      results: Array<{ path: string; updatedDate: string; superseded: boolean }>;
      guidance?: string;
    };
    expect(multi.results[0]?.path).toBe('memory/office-new.md');
    expect(multi.results[0]?.updatedDate).toBe('2026-03-20');
    expect(multi.results[0]?.superseded).toBe(false);
    expect(multi.results[1]?.superseded).toBe(true);
    expect(typeof multi.guidance).toBe('string');
    expect(multi.guidance?.length).toBeGreaterThan(10);

    const empty = executeMemorySearchTool(
      { db, dataDir, teamId: 'team-1' },
      { action: 'search', query: 'zzznonexistenttoken999' },
    ) as { results: unknown[]; hint?: string };
    expect(empty.results).toHaveLength(0);
    expect(typeof empty.hint).toBe('string');
    expect(empty.hint?.length).toBeGreaterThan(10);
  });

  test('does not hardcode benchmark decoy vocabulary in production non-authoritative rules', () => {
    expect(isNonAuthoritativeMemoryDoc('QA mirror note for deploy cadence')).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Decoy note for deploy cadence')).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Shadow benchmark note for deploy cadence')).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Test fixture note for deploy cadence')).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Sandbox note for deploy cadence')).toBe(true);
    expect(isNonAuthoritativeMemoryDoc('Sandbox note for deploy cadence', 'sandbox deploy')).toBe(
      false,
    );
  });

  test('preserves temporal-period siblings and avoids tail-pruning on relational temporal queries', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    const seed = [
      {
        relPath: 'memory/anchor.md',
        ts: '2026-06-12T10:00:00Z',
        content: '# Anchor\n\nCompleted DNSSEC rollover for prod edge on June 12.\n',
      },
      {
        relPath: 'memory/earlier.md',
        ts: '2026-06-04T10:00:00Z',
        content: '# Earlier\n\nCompleted bastion host audit on June 4.\n',
      },
      {
        relPath: 'memory/later.md',
        ts: '2026-06-19T10:00:00Z',
        content: '# Later\n\nCompleted API token rotation on June 19.\n',
      },
      {
        relPath: 'memory/distractor.md',
        ts: '2026-06-20T10:00:00Z',
        content: '# Checklist\n\nOps note (2026-05-01): rollover security checklist.\n',
      },
    ];
    for (const item of seed) {
      const written = writeMemoryDocumentAtomic(
        { db, dataDir },
        {
          scope,
          relPath: item.relPath,
          content: item.content,
          createOnly: true,
          actor: 'coordinator',
        },
      );
      const d = new Date(item.ts);
      utimesSync(written.document.absPath, d, d);
    }

    reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });
    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'Which security event happened before the June 12 prod edge DNSSEC rollover?',
      limit: 5,
    });

    const top3 = hits.slice(0, 3).map((h) => h.relPath);
    expect(top3).toContain('memory/anchor.md');
    expect(top3).toContain('memory/earlier.md');
    expect(top3).toContain('memory/later.md');
  });

  test('expands temporally adjacent neighbors around the anchor when a relational query omits dates', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    const seed = [
      {
        relPath: 'memory/failover.md',
        ts: '2026-07-10T10:00:00Z',
        content: '# Failover\n\nCompleted database primary failover drill.\n',
      },
      {
        relPath: 'memory/backup.md',
        ts: '2026-07-07T10:00:00Z',
        content: '# Backup\n\nFinished backup restore verification.\n',
      },
      {
        relPath: 'memory/old-note.md',
        ts: '2026-01-15T10:00:00Z',
        content: '# Old\n\nUpdated office Wi-Fi guest credentials.\n',
      },
    ];
    for (const item of seed) {
      const written = writeMemoryDocumentAtomic(
        { db, dataDir },
        {
          scope,
          relPath: item.relPath,
          content: item.content,
          createOnly: true,
          actor: 'coordinator',
        },
      );
      const d = new Date(item.ts);
      utimesSync(written.document.absPath, d, d);
    }

    reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });
    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'What happened before the database primary failover drill?',
      limit: 5,
    });

    const paths = hits.map((h) => h.relPath);
    expect(paths[0]).toBe('memory/failover.md');
    expect(paths).toContain('memory/backup.md');
    expect(paths).not.toContain('memory/old-note.md');
  });

  test('surfaces full updatedAtIso timestamps and chronological comparison guidance in memory_search', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    const startDoc = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/inc-start.md',
        content: '# Outage Start\n\nOutage INC-900 started at 09:15 UTC.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    utimesSync(
      startDoc.document.absPath,
      new Date('2026-08-05T09:15:00Z'),
      new Date('2026-08-05T09:15:00Z'),
    );

    const endDoc = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/inc-end.md',
        content: '# Outage End\n\nOutage INC-900 resolved at 10:40 UTC.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    utimesSync(
      endDoc.document.absPath,
      new Date('2026-08-05T10:40:00Z'),
      new Date('2026-08-05T10:40:00Z'),
    );

    const res = executeMemorySearchTool(
      { db, dataDir, teamId: 'team-1' },
      { action: 'search', query: 'How long did outage INC-900 last?' },
    ) as {
      results: Array<{ path: string; updatedDate: string; updatedAtIso: string }>;
      guidance?: string;
    };

    expect(res.results).toHaveLength(2);
    const byPath = new Map(res.results.map((r) => [r.path, r]));
    expect(byPath.get('memory/inc-start.md')?.updatedDate).toBe('2026-08-05');
    expect(byPath.get('memory/inc-start.md')?.updatedAtIso).toBe('2026-08-05T09:15:00.000Z');
    expect(byPath.get('memory/inc-end.md')?.updatedAtIso).toBe('2026-08-05T10:40:00.000Z');
    expect(res.guidance).toContain('updatedDate');
    expect(res.guidance).toContain('updatedAtIso');
    expect(res.guidance?.toLowerCase()).toContain('chronological');
  });
});
