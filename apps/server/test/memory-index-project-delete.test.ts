import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentMemory } from '../src/db/schema.js';
import { deleteProject } from '../src/services/projects/projects.js';
import { AGENT_ID, H, registerChiefHarness } from './chief-harness.js';
import { listStoredMemoryEntries } from './memory-corrections-harness.js';

registerChiefHarness();

test('deleting a project removes project-scoped legacy agent_memory rows without mutating team memory', async () => {
  H.s.db
    .insert(agentMemory)
    .values([
      {
        id: 'mem-team-fact',
        agentId: AGENT_ID,
        teamId: H.teamId,
        projectId: null,
        title: 'team fact',
        content: '- 团队：一条',
        layer: 'searchable',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'mem-project-fact',
        agentId: AGENT_ID,
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'project fact',
        content: '- 项目：一条',
        layer: 'searchable',
        createdAt: 2,
        updatedAt: 2,
      },
    ])
    .run();
  expect(deleteProject({ db: H.s.db, reposDir: H.s.reposDir }, H.projectId)).toBe(true);
  expect(
    H.s.db.select().from(agentMemory).where(eq(agentMemory.projectId, H.projectId)).all(),
  ).toHaveLength(0);
  expect(
    listStoredMemoryEntries(H.s.db, { agentId: AGENT_ID, teamId: H.teamId }).map(
      (row) => row.content,
    ),
  ).toEqual(['- 团队：一条']);
});
