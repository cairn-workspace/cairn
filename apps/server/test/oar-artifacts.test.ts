import { readFileSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread,
  designVersion,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { attachCoordinatorFile, attachOarWorkerFile } from '../src/services/agent-attachments.js';
import {
  artifactScopeKey,
  listDesignPages,
  listDesignVersions,
  listThreadDesignPages,
  listThreadDesignVersions,
  recordDesignVersion,
} from '../src/services/artifact-versions.js';
import { bootServer } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

const PAGE_NAME = 'dashboard.html';
const PAGE_V1 = Buffer.from('<html><body>v1</body></html>', 'utf8');
const PAGE_V2 = Buffer.from('<html><body>v2</body></html>', 'utf8');

function seedTodo(s: TestServer): typeof todo.$inferSelect {
  const projectId = newRecordId();
  const todoId = newRecordId();
  const at = nowMs();
  s.db.insert(project).values({ id: projectId, name: 'artifact-test', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: 'deliver a page',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
    })
    .run();
  const row = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
  if (row === undefined) throw new Error('missing seeded todo');
  return row;
}

function seedSession(s: TestServer, todoId: string): typeof session.$inferSelect {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(session)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  s.db.update(todo).set({ latestBuildId: id }).where(eq(todo.id, todoId)).run();
  const row = s.db.select().from(session).where(eq(session.id, id)).get();
  if (row === undefined) throw new Error('missing seeded session');
  return row;
}

function seedThread(s: TestServer): typeof chiefThread.$inferSelect {
  const chiefId = newRecordId();
  const threadId = newRecordId();
  const at = nowMs();
  s.db
    .insert(chiefTable)
    .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: at })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'coordinator delivery',
      createdAt: at,
      updatedAt: at,
      sessionId: threadId,
      sessionOpenedAt: at,
    })
    .run();
  const row = s.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (row === undefined) throw new Error('missing seeded thread');
  return row;
}

function versionsFor(s: TestServer, scopeKey: string, fileName: string) {
  return s.db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.scopeKey, scopeKey), eq(designVersion.fileName, fileName)))
    .orderBy(designVersion.seq)
    .all();
}

describe('OAR Artifacts single-tool loop', () => {
  test('worker attach_file records v1/v2 by SHA-256 and dedupes identical content', () => {
    const s = bootServer();
    const todoRow = seedTodo(s);
    const sessionRow = seedSession(s, todoRow.id);
    const deps = { db: s.db, attachmentsDir: s.attachmentsDir, convHub: s.convHub };

    const first = attachOarWorkerFile(deps, {
      sessionId: sessionRow.id,
      requestId: 'artifact-v1',
      todoId: todoRow.id,
      fileName: PAGE_NAME,
      contentBase64: PAGE_V1.toString('base64'),
    });
    const second = attachOarWorkerFile(deps, {
      sessionId: sessionRow.id,
      requestId: 'artifact-v2',
      todoId: todoRow.id,
      fileName: PAGE_NAME,
      contentBase64: PAGE_V2.toString('base64'),
    });
    const duplicate = attachOarWorkerFile(deps, {
      sessionId: sessionRow.id,
      requestId: 'artifact-v2',
      todoId: todoRow.id,
      fileName: PAGE_NAME,
      contentBase64: PAGE_V2.toString('base64'),
    });

    expect(first.sha256).not.toBe(second.sha256);
    expect(duplicate.sha256).toBe(second.sha256);
    const rows = versionsFor(s, todoRow.id, PAGE_NAME);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(rows[0]?.todoId).toBe(todoRow.id);
    expect(rows[0]?.threadId).toBeNull();
    expect(listDesignPages(s.db, s.team.id, todoRow.id)[0]?.versionCount).toBe(2);
    expect(listDesignVersions(s.db, s.team.id, todoRow.id, PAGE_NAME)).toHaveLength(2);
    const stored = readFileSync(`${s.attachmentsDir}/${second.key}`);
    expect(stored.toString('utf8')).toBe(PAGE_V2.toString('utf8'));
  });

  test('coordinator attach_file records thread-scoped artifacts visible through thread routes', () => {
    const s = bootServer();
    const threadRow = seedThread(s);
    const deps = {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    };
    const stepRow = {
      id: newRecordId(),
      buildId: threadRow.id,
      status: 'claimed',
      scopeProjectId: null,
      prompt: null,
    };

    attachCoordinatorFile(deps, stepRow, threadRow, {
      fileName: PAGE_NAME,
      bytes: PAGE_V1,
    });
    attachCoordinatorFile(deps, stepRow, threadRow, {
      fileName: PAGE_NAME,
      bytes: PAGE_V2,
    });

    const scopeKey = `thread:${threadRow.id}`;
    expect(artifactScopeKey({ threadId: threadRow.id })).toBe(scopeKey);
    const rows = versionsFor(s, scopeKey, PAGE_NAME);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(rows[0]?.todoId).toBeNull();
    expect(rows[0]?.threadId).toBe(threadRow.id);
    expect(listThreadDesignPages(s.db, s.team.id, threadRow.id)).toEqual([
      { fileName: PAGE_NAME, versionSeq: 2, versionCount: 2, openComments: 0 },
    ]);
    expect(listThreadDesignVersions(s.db, s.team.id, threadRow.id, PAGE_NAME)).toHaveLength(2);
  });

  test('legacy todo-scoped recordDesignVersion still works', () => {
    const s = bootServer();
    const todoRow = seedTodo(s);
    const row = recordDesignVersion(s.db, {
      teamId: s.team.id,
      todoId: todoRow.id,
      fileName: PAGE_NAME,
      attachmentId: newRecordId(),
      sha256: 'abc',
      createdBy: 'test',
      createdAt: nowMs(),
    });
    expect(row?.scopeKey).toBe(todoRow.id);
    expect(row?.seq).toBe(1);
  });
});
