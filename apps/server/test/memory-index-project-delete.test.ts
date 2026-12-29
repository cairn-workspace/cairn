import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { saveMemoryEntry } from '../src/services/memory/memory.js';
import { deleteProject } from '../src/services/projects/projects.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';
import { listStoredMemoryEntries } from './memory-corrections-harness.js';

registerChiefHarness();

test('deleting a project removes project-scoped legacy agent_memory rows without mutating team memory', async () => {
  saveMemoryEntry(H.s.db, {
    agentId: AGENT_ID,
    teamId: H.teamId,
    projectId: null,
    sourceTodoId: null,
    sourceBuildId: null,
    title: 'team fact',
    content: '- 团队：一条',
  });
  saveMemoryEntry(H.s.db, {
    agentId: AGENT_ID,
    teamId: H.teamId,
    sourceTodoId: null,
    sourceBuildId: null,
    title: 'project fact',
    content: '- 项目：一条',
    projectId: H.projectId,
  });

  expect(deleteProject({ db: H.s.db, reposDir: H.s.reposDir }, H.projectId)).toBe(true);

  const remainingProjectRows = H.s.db
    .select()
    .from(agentMemory)
    .where(eq(agentMemory.projectId, H.projectId))
    .all();
  expect(remainingProjectRows).toHaveLength(0);
  expect(
    listStoredMemoryEntries(H.s.db, { agentId: AGENT_ID, teamId: H.teamId }).map(
      (row) => row.content,
    ),
  ).toEqual(['- 团队：一条']);
});
