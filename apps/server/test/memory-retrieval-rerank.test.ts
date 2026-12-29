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
    expect(
      isNonAuthoritativeMemoryDoc(
        'Logged synthetic value 9315 for staging replay.',
        'Harbor 项目的夜间遥测归档存在哪个存储桶里？',
      ),
    ).toBe(true);
    expect(
      isNonAuthoritativeMemoryDoc(
        'Old runbook for qa-sandbox, not production.',
        'Which bucket stores nightly telemetry archives?',
      ),
    ).toBe(true);
    expect(
      isNonAuthoritativeMemoryDoc(
        'Archived snapshot of nightly telemetry bucket.',
        'Which bucket stores nightly telemetry archives?',
      ),
    ).toBe(false);
  });

  test('does not penalize active transitive supersession notes that mention a retired or legacy value', () => {
    expect(
      isNonAuthoritativeMemoryDoc(
        'Switched Coordinator default model to claude-sonnet-5-5 and retired gpt-5-mini.',
      ),
    ).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Migrated auth gateway off legacy-v1 to v2.')).toBe(false);
    expect(
      isNonAuthoritativeMemoryDoc('Rolled back health check port to 9443 and retired 8443.'),
    ).toBe(false);
    expect(
      isNonAuthoritativeMemoryDoc('因旧代理已下线，网关健康检查已回滚至 9443，已废弃 8443。'),
    ).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Legacy gpt-5-mini model is retired.')).toBe(true);

    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };
    const oldDoc = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/model-old.md',
        content: '# e1\n\n[2026-10-15T10:00:00Z] Coordinator default model is set to gpt-5-mini.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    utimesSync(
      oldDoc.document.absPath,
      new Date('2026-10-15T10:00:00Z'),
      new Date('2026-10-15T10:00:00Z'),
    );

    const newDoc = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/model-new.md',
        content:
          '# e2\n\n[2026-11-28T10:00:00Z] Switched Coordinator default model to claude-sonnet-5-5 and retired gpt-5-mini.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );
    utimesSync(
      newDoc.document.absPath,
      new Date('2026-11-28T10:00:00Z'),
      new Date('2026-11-28T10:00:00Z'),
    );

    reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });
    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'What is the current Coordinator default model?',
      limit: 3,
    });
    expect(hits[0]?.relPath).toBe('memory/model-new.md');
  });

  test('retains and ranks same-month sibling events for relative temporal queries', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };
    const entries = [
      {
        relPath: 'memory/ev-anchor.md',
        content:
          '# ev-anchor\n\n[2026-10-08T10:00:00Z] Completed policy review for staging ingress on October 8.\n',
        iso: '2026-10-08T10:00:00Z',
      },
      {
        relPath: 'memory/ev-before.md',
        content:
          '# ev-before\n\n[2026-10-03T10:00:00Z] Completed access key audit for contractors on October 3.\n',
        iso: '2026-10-03T10:00:00Z',
      },
      {
        relPath: 'memory/ev-after.md',
        content:
          '# ev-after\n\n[2026-10-14T10:00:00Z] Completed webhook secret rollover on October 14.\n',
        iso: '2026-10-14T10:00:00Z',
      },
      {
        relPath: 'memory/unrelated-sep.md',
        content:
          '# unrelated-sep\n\n[2026-10-14T06:00:00Z] Regional note (2026-09-07): compliance policy review in west cluster.\n',
        iso: '2026-10-14T06:00:00Z',
      },
    ];
    for (const entry of entries) {
      const written = writeMemoryDocumentAtomic(
        { db, dataDir },
        {
          scope,
          relPath: entry.relPath,
          content: entry.content,
          createOnly: true,
          actor: 'coordinator',
        },
      );
      const dt = new Date(entry.iso);
      utimesSync(written.document.absPath, dt, dt);
    }
    reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });

    const res = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'Which compliance event happened before the October 8 staging policy review?',
      limit: 5,
    });
    const top3Paths = res.hits.slice(0, 3).map((hit) => hit.relPath);
    expect(top3Paths).toContain('memory/ev-anchor.md');
    expect(top3Paths).toContain('memory/ev-before.md');
    expect(top3Paths).toContain('memory/ev-after.md');
  });
});
