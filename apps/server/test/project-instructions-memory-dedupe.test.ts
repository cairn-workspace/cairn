import { WORKSPACE_MARKERS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project as projectTable } from '../src/db/schema.js';
import { readMemoryDocument, writeMemoryDocumentAtomic } from '../src/memory/memory-files.js';
import { executeMemoryWriteTool } from '../src/memory/memory-tools-vnext.js';
import { dedupeAllProjectMemoriesAgainstInstructions } from '../src/memory/project-instruction-dedupe.js';
import {
  COORDINATOR_MEMORY_FLUSH_PROMPT,
  COORDINATOR_PROTOCOL_PROMPT,
} from '../src/prompts/coordinator.js';
import { invokeCoordinatorUpdateProject } from '../src/runtime/coordinator/coordinator-update-project.js';
import { projectTurnContextTraced } from '../src/state/projects/project-instructions.js';
import { updateProject } from '../src/state/projects/projects.js';
import { bootServer, type TestServer } from './helpers.js';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

async function createTestProject(s: TestServer, name = 'Helium Repo', instructions?: string) {
  const res = await s.app.request('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  const created = (await res.json()) as { id: string; name: string; instructions: string | null };
  if (instructions !== undefined) {
    const updated = await updateProject(
      { db: s.db, box: s.secretBox, dataDir: s.dataDir },
      created.id,
      { instructions },
    );
    expect(updated?.instructions).toBeTruthy();
    return { id: created.id, name: created.name, instructions: updated?.instructions ?? null };
  }
  return created;
}

describe('project instructions and MEMORY.md single-home deduplication (#9373)', () => {
  test('coordinator prompts assign standing project rules to update_project and learned work facts to MEMORY.md', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('One home per fact');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('standing project rules');
    expect(COORDINATOR_MEMORY_FLUSH_PROMPT).toContain('update_project');
    expect(COORDINATOR_MEMORY_FLUSH_PROMPT).toContain('MEMORY.md');
  });

  test('memory_write skips entries already standing in project instructions', async () => {
    const s = bootServer({});
    server = s;
    const proj = await createTestProject(
      s,
      'Helium Repo',
      'Tasks of this repository use Gemini Helium.\nAlways run pnpm typecheck before opening a PR.',
    );
    const deps = { db: s.db, dataDir: s.dataDir, teamId: s.team.id, projectId: proj.id };

    const dupOnly = executeMemoryWriteTool(deps, {
      op: 'append_index',
      text: '- tasks of this repository use Gemini Helium',
      actor: 'coordinator',
    }) as { changed?: boolean; skippedAlreadyInInstructions?: string[] };

    expect(dupOnly.changed).toBe(false);
    expect(dupOnly.skippedAlreadyInInstructions).toEqual([
      '- tasks of this repository use Gemini Helium',
    ]);
    const docAfterDup = readMemoryDocument(
      s.dataDir,
      { teamId: s.team.id, projectId: proj.id },
      WORKSPACE_MARKERS.memoryIndex,
    );
    expect(docAfterDup?.content ?? '').toBe('');

    const mixed = executeMemoryWriteTool(deps, {
      op: 'append_index',
      text: [
        '- 2026-12-30: Tasks of this repository use Gemini Helium',
        '- CI runner caches pnpm store at /tmp/.pnpm-store',
      ].join('\n'),
      actor: 'coordinator',
    }) as { skippedAlreadyInInstructions?: string[] };

    expect(mixed.skippedAlreadyInInstructions).toEqual([
      '- 2026-12-30: Tasks of this repository use Gemini Helium',
    ]);
    const docAfterMixed = readMemoryDocument(
      s.dataDir,
      { teamId: s.team.id, projectId: proj.id },
      WORKSPACE_MARKERS.memoryIndex,
    );
    expect(docAfterMixed?.content).toContain('CI runner caches pnpm store at /tmp/.pnpm-store');
    expect(docAfterMixed?.content).not.toContain('Gemini Helium');
  });

  test('memory_write deduplicates CJK standing rules and does not affect team MEMORY.md', async () => {
    const s = bootServer({});
    server = s;
    const proj = await createTestProject(s, 'CJK Repo', '本仓库任务一律使用 Gemini Helium。');
    const res = executeMemoryWriteTool(
      { db: s.db, dataDir: s.dataDir, teamId: s.team.id, projectId: proj.id },
      {
        op: 'create_file',
        path: WORKSPACE_MARKERS.memoryIndex,
        text: '- 本仓库任务一律使用 Gemini Helium\n- 构建产物输出在 dist/',
        actor: 'coordinator',
      },
    ) as { skippedAlreadyInInstructions?: string[] };

    expect(res.skippedAlreadyInInstructions).toEqual(['- 本仓库任务一律使用 Gemini Helium']);
    const projDoc = readMemoryDocument(
      s.dataDir,
      { teamId: s.team.id, projectId: proj.id },
      WORKSPACE_MARKERS.memoryIndex,
    );
    expect(projDoc?.content).toContain('构建产物输出在 dist/');
    expect(projDoc?.content).not.toContain('Gemini Helium');

    executeMemoryWriteTool(
      { db: s.db, dataDir: s.dataDir, teamId: s.team.id, projectId: null },
      { op: 'append_index', text: '- 本仓库任务一律使用 Gemini Helium', actor: 'coordinator' },
    );
    const teamDoc = readMemoryDocument(
      s.dataDir,
      { teamId: s.team.id, projectId: null },
      WORKSPACE_MARKERS.memoryIndex,
    );
    expect(teamDoc?.content).toContain('Gemini Helium');
  });

  test('updating project instructions removes existing duplicate rules from project MEMORY.md', async () => {
    const s = bootServer({});
    server = s;
    const proj = await createTestProject(s, 'Helium Repo');
    const scope = { teamId: s.team.id, projectId: proj.id };

    writeMemoryDocumentAtomic(
      { db: s.db, dataDir: s.dataDir },
      {
        scope,
        relPath: WORKSPACE_MARKERS.memoryIndex,
        content:
          '- Tasks of this repository use Gemini Helium\n- CI runner caches pnpm store at /tmp/.pnpm-store\n',
        createOnly: true,
        actor: 'owner',
      },
    );

    const updated = await updateProject(
      { db: s.db, box: s.secretBox, dataDir: s.dataDir },
      proj.id,
      {
        instructions:
          'Tasks of this repository use Gemini Helium.\nTasks of this repository use Gemini Helium',
      },
    );

    expect(updated?.instructions).toBe('Tasks of this repository use Gemini Helium.');
    const docAfter = readMemoryDocument(s.dataDir, scope, WORKSPACE_MARKERS.memoryIndex);
    expect(docAfter?.content).not.toContain('Gemini Helium');
    expect(docAfter?.content).toContain('CI runner caches pnpm store at /tmp/.pnpm-store');
  });

  test('coordinator update_project removes duplicate rule from MEMORY.md and projectTurnContextTraced avoids double emission', async () => {
    const s = bootServer({});
    server = s;
    const proj = await createTestProject(s, 'Helium Repo');
    const scope = { teamId: s.team.id, projectId: proj.id };

    writeMemoryDocumentAtomic(
      { db: s.db, dataDir: s.dataDir },
      {
        scope,
        relPath: WORKSPACE_MARKERS.memoryIndex,
        content:
          '- Tasks of this repository use Gemini Helium\n- Local integration tests need CAIRN_LOCAL_HEAVY=1\n',
        createOnly: true,
        actor: 'coordinator',
      },
    );

    const toolRes = await invokeCoordinatorUpdateProject(
      {
        db: s.db,
        secretBox: s.secretBox,
        attachmentsDir: s.dataDir,
        dataDir: s.dataDir,
        teamId: s.team.id,
      },
      { projectId: proj.id, instructions: 'Tasks of this repository use Gemini Helium' },
    );
    expect(toolRes.ok).toBe(true);

    const docAfter = readMemoryDocument(s.dataDir, scope, WORKSPACE_MARKERS.memoryIndex);
    expect(docAfter?.content).not.toContain('Gemini Helium');
    expect(docAfter?.content).toContain('CAIRN_LOCAL_HEAVY=1');

    s.db
      .update(projectTable)
      .set({ instructions: 'Tasks of this repository use Gemini Helium' })
      .where(eq(projectTable.id, proj.id))
      .run();
    writeMemoryDocumentAtomic(
      { db: s.db, dataDir: s.dataDir },
      {
        scope,
        relPath: WORKSPACE_MARKERS.memoryIndex,
        content:
          '- Tasks of this repository use Gemini Helium\n- Local integration tests need CAIRN_LOCAL_HEAVY=1\n',
        actor: 'migration',
      },
    );

    const ctx = projectTurnContextTraced(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId: proj.id,
      dataDir: s.dataDir,
    });
    expect(ctx?.text).toContain('Helium Repo');
    expect(ctx?.text).toContain('CAIRN_LOCAL_HEAVY=1');
    const occurrences = ctx?.text.match(/Tasks of this repository use Gemini Helium/g) ?? [];
    expect(occurrences).toHaveLength(1);

    const migrated = dedupeAllProjectMemoriesAgainstInstructions({ db: s.db, dataDir: s.dataDir });
    expect(migrated).toEqual({ projectsUpdated: 1, removedLines: 1 });
    const afterMig = readMemoryDocument(s.dataDir, scope, WORKSPACE_MARKERS.memoryIndex);
    expect(afterMig?.content).not.toContain('Gemini Helium');
    expect(afterMig?.content).toContain('CAIRN_LOCAL_HEAVY=1');
  });
});
