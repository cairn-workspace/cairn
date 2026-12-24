import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { agentMemory as agentMemoryTable, project as projectTable } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  memoryScopeRoot,
  writeMemoryDocumentAtomicLayout,
} from '../src/services/memory/memory-file-layout.js';
import {
  decodeProjectedMemoryId,
  listProjectedMemoryFiles,
} from '../src/services/memory/memory-route-projection.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('memory-route-projection service', () => {
  test('projects team and project files, excludes agent and journal files, and decodes stable and legacy ids', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const now = Date.now();
    const projectId = newRecordId();
    const legacyRowId = newRecordId();

    s.db.insert(projectTable).values({ id: projectId, name: 'mem-proj', teamId: s.team.id }).run();

    const teamScope = { teamId: s.team.id };
    const projectScope = { teamId: s.team.id, projectId };
    const agentScope = { teamId: s.team.id, agentId: 'agent-1' };

    writeMemoryDocumentAtomicLayout(s.dataDir, teamScope, 'MEMORY.md', '# Team Index\n\nNotes\n');
    writeMemoryDocumentAtomicLayout(s.dataDir, teamScope, 'journal/2026-12.md', 'Journal\n');
    writeMemoryDocumentAtomicLayout(s.dataDir, agentScope, 'MEMORY.md', '# Agent Only\n');
    writeMemoryDocumentAtomicLayout(s.dataDir, projectScope, 'memory/z-topic.md', '# Z\n');
    writeMemoryDocumentAtomicLayout(s.dataDir, projectScope, 'memory/a-topic.md', '# A\n');

    const olderMtime = new Date(now - 10_000);
    const newerMtime = new Date(now - 2_000);
    const projectRoot = memoryScopeRoot(s.dataDir, projectScope);
    utimesSync(join(projectRoot, 'memory/a-topic.md'), olderMtime, olderMtime);
    utimesSync(join(projectRoot, 'memory/z-topic.md'), newerMtime, newerMtime);

    s.db
      .insert(agentMemoryTable)
      .values({
        id: legacyRowId,
        agentId: s.team.id,
        teamId: s.team.id,
        projectId,
        title: 'Legacy Migrated Note',
        content: 'Migrated from sqlite row',
        layer: 'searchable',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const listed = listProjectedMemoryFiles(s.db, s.dataDir, s.team.id);

    expect(listed.some((rec) => rec.agentId === 'agent-1')).toBe(false);
    expect(listed.some((rec) => rec.content.includes('Journal'))).toBe(false);

    const teamIndex = listed.find((rec) => rec.content.includes('Team Index'));
    expect(teamIndex).toBeDefined();
    expect(teamIndex?.projectId).toBeNull();
    expect(teamIndex?.layer).toBe('core');

    const projectTopics = listed.filter(
      (rec) => rec.projectId === projectId && rec.layer === 'searchable',
    );
    const aIdx = projectTopics.findIndex((rec) => rec.content.includes('# A'));
    const zIdx = projectTopics.findIndex((rec) => rec.content.includes('# Z'));
    expect(zIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBeGreaterThan(zIdx);

    const decodedStable = decodeProjectedMemoryId(s.db, s.dataDir, s.team.id, teamIndex?.id ?? '');
    expect(decodedStable?.file.relPath).toBe('MEMORY.md');
    expect(decodedStable?.scope.projectId ?? null).toBeNull();

    const decodedLegacy = decodeProjectedMemoryId(s.db, s.dataDir, s.team.id, legacyRowId);
    expect(decodedLegacy).not.toBeNull();
    expect(decodedLegacy?.scope.projectId).toBe(projectId);
    expect(decodedLegacy?.file.content).toContain('Migrated from sqlite row');

    writeMemoryDocumentAtomicLayout(
      s.dataDir,
      teamScope,
      decodedLegacy?.file.relPath ?? 'legacy-migrated-note.md',
      '# Team Shadow Copy\n',
    );
    const decodedLegacyWithShadow = decodeProjectedMemoryId(
      s.db,
      s.dataDir,
      s.team.id,
      legacyRowId,
    );
    expect(decodedLegacyWithShadow?.scope.projectId).toBe(projectId);
    expect(decodedLegacyWithShadow?.file.content).toContain('Migrated from sqlite row');

    expect(decodeProjectedMemoryId(s.db, s.dataDir, s.team.id, 'missing-memory-id')).toBeNull();
  });
});
