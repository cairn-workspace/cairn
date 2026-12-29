import { expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { foldMemoryIndexes } from '../src/services/memory/memory.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';
import { listStoredMemoryEntries } from './memory-corrections-harness.js';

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
test('projection preserves fact sources, dates and history instead of document metadata', () => {
  const original = put('fact', 1);
  put('other', 8);
  foldMemoryIndexes(H.s.db);
  const index = listStoredMemoryEntries(H.s.db, scope()).find((r) => r.title === 'MEMORY.md');
  const facts = (index?.content ?? '')
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
  expect(facts.find((r) => r.id === 'fact')).toMatchObject({
    createdAt: original.createdAt,
    updatedAt: original.updatedAt,
    source: original.source,
    sourceTodoId: original.sourceTodoId,
    history: original.history,
    lastInjectedAt: original.lastInjectedAt,
  });
});
