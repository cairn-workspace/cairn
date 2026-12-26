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

  test('demotes QA-mirror, decoy, shadow benchmark, and test fixture notes unless explicitly queried', () => {
    const dataDir = makeTempDir();
    const db = openMemoryDb();
    const scope = { teamId: 'team-1' };

    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/deploy-qa-mirror.md',
        content:
          '# Deploy QA Mirror\n\nQA mirror decoy shadow benchmark test fixture deploy cadence deploy cadence is hourly.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );

    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/deploy-prod.md',
        content: '# Deploy\n\nDeploy cadence is weekly on Tuesday.\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );

    reconcileMemoryFts(db, dataDir, scope);
    expect(isNonAuthoritativeMemoryDoc('QA mirror note for deploy cadence')).toBe(true);
    expect(isNonAuthoritativeMemoryDoc('Decoy note for deploy cadence')).toBe(true);
    expect(isNonAuthoritativeMemoryDoc('Shadow benchmark note for deploy cadence')).toBe(true);
    expect(isNonAuthoritativeMemoryDoc('Test fixture note for deploy cadence')).toBe(true);
    expect(
      isNonAuthoritativeMemoryDoc('QA mirror note for deploy cadence', 'qa mirror deploy'),
    ).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('Decoy note for deploy cadence', 'decoy deploy')).toBe(
      false,
    );
    expect(isNonAuthoritativeMemoryDoc('Shadow benchmark note', 'shadow benchmark')).toBe(false);
    expect(isNonAuthoritativeMemoryDoc('QA mirror note', 'canary status')).toBe(false);
    const { hits: prodHits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'deploy cadence',
      limit: 5,
    });
    expect(prodHits[0]?.relPath).toBe('memory/deploy-prod.md');
    expect(prodHits[1]?.relPath).toBe('memory/deploy-qa-mirror.md');

    const { hits: canaryHits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'qa mirror decoy deploy cadence',
      limit: 5,
    });
    expect(canaryHits[0]?.relPath).toBe('memory/deploy-qa-mirror.md');
  });
});
