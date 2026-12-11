import { MEMORY_INDEX_TITLE } from '@cairn/shared';
import { expect, test } from 'vitest';
import {
  foldMemoryIndexes,
  listStoredMemoryEntries,
  MEMORY_VERSION_RETENTION_MS,
  memoriesInScope,
  purgeExpiredMemoryVersions,
  saveMemoryEntry,
} from '../src/services/memory.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();
const scope = () => ({ agentId: AGENT_ID, teamId: H.teamId, projectId: null });
const update = async (params: { memoryId: string; content: string }) =>
  updateMemoryEntry(H.s.db, { ...scope(), ...params });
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


test('forgetting a retained fact removes only that fact after its original row has been purged', async () => {
  const first = await save('release', 'Squash only.');
  const second = await save('proof', 'Attach evidence.');
  foldMemoryIndexes(H.s.db, 10_000);
  purgeExpiredMemoryVersions(H.s.db, 10_001 + MEMORY_VERSION_RETENTION_MS);
  expect((await req(H.s.app, 'DELETE', `/api/teams/${H.teamId}/memories/${first.id}`)).status).toBe(
    204,
  );
  expect(facts()).toMatchObject([{ id: second.id, content: 'Attach evidence.' }]);
  expect(facts()).toHaveLength(1);
});

