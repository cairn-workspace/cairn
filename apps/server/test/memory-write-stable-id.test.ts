import { afterEach, expect, test } from 'vitest';
import {
  executeMemoryWriteTool,
  memoryDocumentStableId,
} from '../src/services/memory/memory-tools-vnext.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

test('memory_write returns stable memoryId for inline undo deletion', () => {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const scope = { teamId: s.team.id, projectId: null, agentId: null };
  const deps = {
    db: s.db,
    dataDir: s.dataDir,
    teamId: s.team.id,
    projectId: null,
  };

  const created = executeMemoryWriteTool(deps, {
    op: 'create_file',
    path: 'memory/preferences.md',
    text: 'Always use pnpm instead of npm.',
    actor: 'coordinator',
  }) as Record<string, unknown>;

  const expectedId = memoryDocumentStableId(scope, 'memory/preferences.md');
  expect(created.memoryId).toBe(expectedId);

  const appended = executeMemoryWriteTool(deps, {
    op: 'append',
    path: 'memory/preferences.md',
    text: '\nPrefer concise replies.',
    baseVersion: created.version,
    actor: 'coordinator',
  }) as Record<string, unknown>;
  expect(appended.memoryId).toBe(expectedId);
});
