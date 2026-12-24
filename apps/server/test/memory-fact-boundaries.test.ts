import { expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import {
  foldMemoryIndexes,
  listMemoryEntries,
  MEMORY_VERSION_RETENTION_MS,
  purgeExpiredMemoryVersions,
} from '../src/services/memory/memory.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();
const scope = () => ({ agentId: AGENT_ID, teamId: H.teamId, projectId: null });
function put(id: string, updatedAt: number, projectId: string | null = null, multiline = false) {
  return H.s.db
    .insert(agentMemory)
    .values({
      ...scope(),
      id,
      title: id,
      content: 'x'.repeat(300) + (multiline ? '\nbody' : ''),
      projectId,
      createdAt: updatedAt,
      updatedAt,
      source: 'fixture',
      sourceTodoId: 'source-todo',
      history: [{ title: id, content: 'previous', updatedAt: 0 }],
      lastInjectedAt: 1,
    })
    .returning()
    .get();
}
function _foldAndPurge() {
  foldMemoryIndexes(H.s.db, 10_000);
  purgeExpiredMemoryVersions(H.s.db, 10_001 + MEMORY_VERSION_RETENTION_MS);
}

test('projection preserves fact sources, dates and history instead of document metadata', () => {
  const original = put('fact', 1);
  put('other', 8);
  foldMemoryIndexes(H.s.db);
  expect(listMemoryEntries(H.s.db, scope()).find((r) => r.id === 'fact')).toMatchObject({
    createdAt: original.createdAt,
    updatedAt: original.updatedAt,
    source: original.source,
    sourceTodoId: original.sourceTodoId,
    history: original.history,
    lastInjectedAt: original.lastInjectedAt,
  });
});

test('retention trims fact history inside active documents without losing current content', () => {
  put('fact', 1);
  foldMemoryIndexes(H.s.db, 10_000);
  purgeExpiredMemoryVersions(H.s.db, 10_001 + MEMORY_VERSION_RETENTION_MS);
  expect(listMemoryEntries(H.s.db, scope())[0]).toMatchObject({
    id: 'fact',
    history: [],
    content: 'x'.repeat(300),
  });
});
