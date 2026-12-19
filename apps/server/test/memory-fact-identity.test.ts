import { expect, test } from 'vitest';
import {
  foldMemoryIndexes,
  memoriesInScope,
  saveMemoryEntry,
} from '../src/services/memory/memory.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();
const scope = () => ({ agentId: AGENT_ID, teamId: H.teamId, projectId: null });
const facts = () => H.s.db.transaction((tx) => memoriesInScope(tx, scope()));
const save = async (title: string, content: string) =>
  saveMemoryEntry(H.s.db, {
    ...scope(),
    title,
    content,
    sourceTodoId: null,
    sourceBuildId: null,
  }) as { id: string };

test.each(['DB：prod', 'two\nlines', 'quotes " and \\ <!-- -->', ''])(
  'titles round-trip for fact comparison: %s',
  async (title) => {
    const saved = await save(title, 'Unique exact content.');
    foldMemoryIndexes(H.s.db);
    expect(facts()).toMatchObject([{ id: saved.id, title, content: 'Unique exact content.' }]);
    expect(await save('same', 'Unique exact content.')).toHaveProperty('id');
  },
);
