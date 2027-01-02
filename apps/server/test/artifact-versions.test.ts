import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
} from '../src/runtime/tasks/artifact-versions.js';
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

function post(s: TestServer, base: string, fileName: string, body: Record<string, string>) {
  return s.app.request(`${base}/${encodeURIComponent(fileName)}/versions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function save(
  s: TestServer,
  base: string,
  fileName: string,
  content: string,
  sessionVersionId?: string,
) {
  return post(s, base, fileName, {
    content,
    ...(sessionVersionId === undefined ? {} : { sessionVersionId }),
  });
}

async function saved(res: Response): Promise<DesignVersionRecord> {
  expect(res.status).toBe(201);
  return (await res.json()) as DesignVersionRecord;
}

async function elementIds(s: TestServer, version: DesignVersionRecord): Promise<string[]> {
  const file = await s.app.request(`/api/attachments/${version.attachmentId}`);
  expect(file.status).toBe(200);
  return (JSON.parse(await file.text()) as { elements: { id: string }[] }).elements.map(
    (element) => element.id,
  );
}

function storedFile(s: TestServer, attachmentId: string): string | undefined {
  const row = s.db.select().from(attachment).where(eq(attachment.id, attachmentId)).get();
  return row === undefined ? undefined : join(s.attachmentsDir, row.storageKey);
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

  test('one editing session keeps one version, and the file it replaced is gone', async () => {
    const s = bootServer();
    const todoId = seedTodo(s);
    deliver(s, { todoId }, BOARD, scene(['box-1']));
    const base = `/api/todos/${todoId}/design`;

    const first = await saved(await save(s, base, BOARD, scene(['box-1', 'box-2'])));
    const firstFile = storedFile(s, first.attachmentId);
    const second = await saved(
      await save(s, base, BOARD, scene(['box-1', 'box-2', 'box-3']), first.id),
    );

    expect(second).toMatchObject({ id: first.id, seq: 2, source: 'user' });
    expect(listDesignVersions(s.db, s.team.id, todoId, BOARD).map((v) => v.seq)).toEqual([2, 1]);
    expect(await elementIds(s, second)).toEqual(['box-1', 'box-2', 'box-3']);
    expect(storedFile(s, first.attachmentId)).toBeUndefined();
    expect(firstFile !== undefined && existsSync(firstFile)).toBe(false);
  });

  test('a session whose version is no longer the newest saves after the newer one', async () => {
    const s = bootServer();
    const todoId = seedTodo(s);
    deliver(s, { todoId }, BOARD, scene(['box-1']));
    const base = `/api/todos/${todoId}/design`;
    const mine = await saved(await save(s, base, BOARD, scene(['box-1', 'mine'])));
    deliver(s, { todoId }, BOARD, scene(['agent']));

    const next = await saved(await save(s, base, BOARD, scene(['box-1', 'mine', 'more']), mine.id));

    expect(next).toMatchObject({ seq: 4, source: 'user' });
    expect(next.id).not.toBe(mine.id);
    const versions = listDesignVersions(s.db, s.team.id, todoId, BOARD);
    expect(versions.map((v) => [v.seq, v.source])).toEqual([
      [4, 'user'],
      [3, 'agent'],
      [2, 'user'],
      [1, 'agent'],
    ]);
    expect(await elementIds(s, versions[1]!)).toEqual(['agent']);
    expect(await elementIds(s, versions[2]!)).toEqual(['box-1', 'mine']);
  });

  test('an older version comes back as the newest, marked as restored from it', async () => {
    const s = bootServer();
    const todoId = seedTodo(s);
    deliver(s, { todoId }, BOARD, scene(['box-1']));
    const base = `/api/todos/${todoId}/design`;
    const [original] = listDesignVersions(s.db, s.team.id, todoId, BOARD);
    await saved(await save(s, base, BOARD, scene(['box-1', 'box-2'])));

    const restored = await saved(
      await post(s, base, BOARD, { restoredFromVersionId: original!.id }),
    );

    expect(restored).toMatchObject({ seq: 3, source: 'restore', restoredFromSeq: 1 });
    expect(await elementIds(s, restored)).toEqual(['box-1']);
    expect((await post(s, base, BOARD, { restoredFromVersionId: 'missing-version' })).status).toBe(
      404,
    );
  });

  test.each([
    ['a task', (s: TestServer) => ({ todoId: seedTodo(s) })],
    ['a Coordinator thread', (s: TestServer) => ({ threadId: seedThread(s) })],
  ])(
    'an older HTML page version in %s restores as newest while raw content saves stay refused',
    async (_, seed) => {
      const s = bootServer();
      const scope = seed(s);
      const fileName = 'report.html';
      const v1Html = '<h1>v1</h1>';
      const v2Html = '<h1>v2</h1>';
      deliver(s, scope, fileName, v1Html);
      deliver(s, scope, fileName, v2Html);
      const versions = listDesignVersions(s.db, s.team.id, artifactScopeKey(scope), fileName);
      const v1 = versions.find((v) => v.seq === 1)!;
      const base =
        'todoId' in scope
          ? `/api/todos/${scope.todoId}/design`
          : `/api/threads/${scope.threadId}/design`;

      expect((await save(s, base, fileName, '<h1>overwrite</h1>')).status).toBe(400);
      expect((await post(s, base, fileName, { restoredFromVersionId: 'missing' })).status).toBe(
        404,
      );

      const restored = await saved(await post(s, base, fileName, { restoredFromVersionId: v1.id }));
      expect(restored).toMatchObject({ fileName, seq: 3, source: 'restore', restoredFromSeq: 1 });

      const pageRes = await s.app.request(`/api/attachments/${restored.attachmentId}`);
      expect(pageRes.status).toBe(200);
      expect(await pageRes.text()).toBe(v1Html);

      if ('todoId' in scope) {
        s.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, scope.todoId)).run();
        expect((await post(s, base, fileName, { restoredFromVersionId: v1.id })).status).toBe(409);
      }
    },
  );

  test('GET /api/todos/:id/design returns 404 when the task does not exist', async () => {
    const s = bootServer();
    for (const id of [
      'missing-task-999',
      encodeURIComponent('../../../etc/passwd'),
      encodeURIComponent('中文任务ID'),
    ]) {
      const res = await s.app.request(`/api/todos/${id}/design`);
      expect(res.status).toBe(404);
    }
  });
});
