import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesignVersionRecord } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { attachment, chief as chiefTable, chiefThread, project, todo } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  artifactScopeKey,
  listDesignVersions,
  recordDesignVersion,
} from '../src/services/tasks/artifact-versions.js';
import { bootServer } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

const BOARD = 'flow.excalidraw';

function scene(ids: readonly string[]): string {
  return JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: ids.map((id, index) => ({ id, type: 'rectangle', x: index * 10, y: 0 })),
    appState: {},
    files: {},
  });
}

function seedTodo(s: TestServer): string {
  const projectId = newRecordId();
  const todoId = newRecordId();
  const at = nowMs();
  s.db.insert(project).values({ id: projectId, name: 'board', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: 'draw the flow',
      phase: 'done',
      phaseAt: at,
      seqNum: 1,
    })
    .run();
  return todoId;
}

function seedThread(s: TestServer): string {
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
      title: 'draw the flow',
      createdAt: at,
      updatedAt: at,
      sessionId: threadId,
      sessionOpenedAt: at,
    })
    .run();
  return threadId;
}

function deliver(
  s: TestServer,
  scope: { todoId?: string; threadId?: string },
  fileName: string,
  content: string,
): void {
  const id = newRecordId();
  const storageKey = `${s.team.id}/${id}`;
  mkdirSync(join(s.attachmentsDir, s.team.id), { recursive: true });
  writeFileSync(join(s.attachmentsDir, storageKey), content);
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      todoId: scope.todoId ?? null,
      sha256: null,
      createdBy: s.user.id,
      fileName,
      mimeType: 'text/plain',
      sizeBytes: content.length,
      storageKey,
      grantId: newRecordId(),
      scope: 'deliverable',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  recordDesignVersion(s.db, {
    teamId: s.team.id,
    ...scope,
    fileName,
    attachmentId: id,
    sha256: null,
    createdBy: 'agent',
    createdAt: nowMs(),
  });
}

function save(s: TestServer, base: string, fileName: string, content: string) {
  return s.app.request(`${base}/${encodeURIComponent(fileName)}/versions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

describe('saving a whiteboard edited in the artifact panel', () => {
  test.each([
    ['a task', (s: TestServer) => ({ todoId: seedTodo(s) })],
    ['a Coordinator thread', (s: TestServer) => ({ threadId: seedThread(s) })],
  ])('a drawing delivered in %s saves as the next version and reads back', async (_, seed) => {
    const s = bootServer();
    const scope = seed(s);
    deliver(s, scope, BOARD, scene(['box-1']));
    const base =
      'todoId' in scope
        ? `/api/todos/${scope.todoId}/design`
        : `/api/threads/${scope.threadId}/design`;

    const res = await save(s, base, BOARD, scene(['box-1', 'box-2']));

    expect(res.status).toBe(201);
    const saved = (await res.json()) as DesignVersionRecord;
    expect(saved).toMatchObject({ fileName: BOARD, seq: 2, source: 'user' });
    const versions = listDesignVersions(s.db, s.team.id, artifactScopeKey(scope), BOARD);
    expect(versions.map((version) => version.seq)).toEqual([2, 1]);
    const file = await s.app.request(`/api/attachments/${saved.attachmentId}`);
    expect(file.status).toBe(200);
    expect(JSON.parse(await file.text()).elements).toHaveLength(2);
  });

  test('refuses content that is not a drawing, a file that is not a whiteboard, and an archived task', async () => {
    const s = bootServer();
    const todoId = seedTodo(s);
    deliver(s, { todoId }, BOARD, scene(['box-1']));
    deliver(s, { todoId }, 'page.html', '<p>hi</p>');
    const base = `/api/todos/${todoId}/design`;

    expect((await save(s, base, BOARD, '{"type":"not-a-scene"}')).status).toBe(400);
    expect((await save(s, base, 'page.html', scene(['box-1']))).status).toBe(400);
    expect((await save(s, base, 'missing.excalidraw', scene(['box-1']))).status).toBe(404);
    s.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, todoId)).run();
    expect((await save(s, base, BOARD, scene(['box-1', 'box-2']))).status).toBe(409);
    expect(listDesignVersions(s.db, s.team.id, todoId, BOARD)).toHaveLength(1);
  });
});
