import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { agentMemory, team as teamTable } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { memoryDocumentVersion } from '../src/services/memory/memory.js';
import { executeMemoryToolForStep } from '../src/services/memory/memory-corrections.js';
import { executeWorkerMemoryTool } from './chief-harness.js';
import { bootServer, type TestServer } from './helpers.js';

const TEAM_B = 'team-b-1497';
const OWNER_ID = 'route-1497';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function world(): TestServer {
  const s = bootServer({ claimHoldMs: 250 });
  servers.push(s);
  s.db.insert(teamTable).values({ id: TEAM_B, name: 'B', createdAt: nowMs() }).run();
  return s;
}

describe('#1497 delete_memory: deletes only own-team entries', () => {
  function insertMemory(
    s: TestServer,
    agentId: string,
    teamId: string,
    independent = false,
  ): string {
    const id = newRecordId();
    s.db
      .insert(agentMemory)
      .values({
        id,
        agentId,
        teamId,
        title: id,
        layer: 'searchable',
        content: 'c',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        independent,
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();
    return id;
  }

  async function chiefDelete(s: TestServer, memoryId: string): Promise<unknown> {
    return executeMemoryToolForStep(
      s.db,
      {
        teamId: s.team.id,
        agentId: OWNER_ID,
        projectId: null,
        source: 'Coordinator',
        sourceBuildId: 'chief-1497',
      },
      undefined,
      'delete_memory',
      {
        scope: 'team',
        file: memoryId,
        baseVersion: memoryDocumentVersion(
          s.db.select().from(agentMemory).where(eq(agentMemory.id, memoryId)).get()!,
        ),
      },
    );
  }

  async function workerDelete(
    s: TestServer,
    memoryId: string,
    teamScoped: boolean,
  ): Promise<unknown> {
    return executeWorkerMemoryTool(
      s.db,
      {
        teamId: s.team.id,
        agentId: OWNER_ID,
        sourceName: 'Session',
        teamScoped,
        todoId: 'todo-1497',
        projectId: null,
        buildId: 'build-1497',
        attachmentsDir: s.attachmentsDir,
      },
      'delete_memory',
      {
        scope: 'team',
        file: memoryId,
        baseVersion: memoryDocumentVersion(
          s.db.select().from(agentMemory).where(eq(agentMemory.id, memoryId)).get()!,
        ),
      },
    ).then(
      () => null,
      (e: unknown) => e,
    );
  }

  function exists(s: TestServer, id: string): boolean {
    return s.db.select().from(agentMemory).where(eq(agentMemory.id, id)).get() !== undefined;
  }

  test('V4 another team and independent memories are not deleted by the chief', async () => {
    const s = world();
    const independent = insertMemory(s, 'reviewer-1497', s.team.id, true);
    const otherTeam = insertMemory(s, OWNER_ID, TEAM_B);
    for (const id of [independent, otherTeam]) {
      const err = await chiefDelete(s, id).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(404);
    }
    expect(exists(s, independent)).toBe(true);
    expect(exists(s, otherTeam)).toBe(true);
  });

  test('V4 an independent worker step: another owner memories -> 404, not deleted', async () => {
    const s = world();
    const otherOwner = insertMemory(s, 'agent-other-1497', s.team.id);
    const err = await workerDelete(s, otherOwner, false);
    expect((err as HttpError).status).toBe(404);
    expect(exists(s, otherOwner)).toBe(true);
  });

  test('V4 a team-scoped worker step: another team memories -> 404, not deleted', async () => {
    const s = world();
    const otherTeam = insertMemory(s, OWNER_ID, TEAM_B);
    const err = await workerDelete(s, otherTeam, true);
    expect((err as HttpError).status).toBe(404);
    expect(exists(s, otherTeam)).toBe(true);
  });

  test('V5 own-team memories are deleted as usual', async () => {
    const s = world();
    const own = insertMemory(s, OWNER_ID, s.team.id);
    await chiefDelete(s, own);
    expect(s.db.select().from(agentMemory).where(eq(agentMemory.id, own)).get()?.invalidAt).toEqual(
      expect.any(Number),
    );
  });
});
