import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { sqliteClientOf } from '../src/db/client.js';
import { agentMemory, memoryFtsMeta } from '../src/db/schema.js';
import { searchCjkDualFts, upsertCjkDualFts } from '../src/memory/cjk-fts5.js';
import { deleteProject } from '../src/state/projects/projects.js';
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

test('deleting a project removes project-scoped CJK dual-FTS5 rows while keeping team-scoped rows', () => {
  const teamDocKey = `${H.teamId}::team::team-note.md`;
  const projectDocKey = `${H.teamId}::project:${H.projectId}::project-note.md`;
  H.s.db
    .insert(memoryFtsMeta)
    .values([
      {
        docKey: teamDocKey,
        teamId: H.teamId,
        projectId: null,
        scope: 'team',
        relPath: 'team-note.md',
        sha256: 'sha-team',
        updatedAt: 1,
        mtimeMs: 1,
        size: 16,
      },
      {
        docKey: projectDocKey,
        teamId: H.teamId,
        projectId: H.projectId,
        scope: `project:${H.projectId}`,
        relPath: 'project-note.md',
        sha256: 'sha-proj',
        updatedAt: 2,
        mtimeMs: 2,
        size: 16,
      },
    ])
    .run();
  upsertCjkDualFts(sqliteClientOf(H.s.db), {
    docKey: teamDocKey,
    title: '团队部署规范',
    content: '团队级联清理策略',
  });
  upsertCjkDualFts(sqliteClientOf(H.s.db), {
    docKey: projectDocKey,
    title: '项目专属部署',
    content: '项目独有暗色主题配置',
  });

  expect(deleteProject({ db: H.s.db, reposDir: H.s.reposDir }, H.projectId)).toBe(true);

  const orphanHits = searchCjkDualFts(sqliteClientOf(H.s.db), '项目独有暗色主题配置');
  expect(orphanHits).toEqual([]);
  const docmapRow = sqliteClientOf(H.s.db)
    .prepare('SELECT docKey FROM memory_fts_docmap WHERE docKey = ?')
    .get(projectDocKey);
  expect(docmapRow).toBeUndefined();

  const teamHits = searchCjkDualFts(sqliteClientOf(H.s.db), '团队级联清理策略');
  expect(teamHits.map((h) => h.docKey)).toEqual([teamDocKey]);
});
