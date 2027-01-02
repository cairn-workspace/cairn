import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OAR_SESSION_PREFIX, REPORT_EXPIRED } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment, chiefMessage, chiefThread, todo } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  REPORT_RETENTION_DAYS,
  sweepAttachmentBatches,
  teamAttachmentBytes,
} from '../src/runtime/conversations/attachment-gc.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, req, type TestServer } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

function boot(): TestServer {
  const s = bootServer();
  disposables.push(() => s.dispose());
  return s;
}

function sweep(s: TestServer) {
  const batches = sweepAttachmentBatches({
    db: s.db,
    attachmentsDir: s.attachmentsDir,
    logger: { info: () => {}, debug: () => {} },
  });
  let result = batches.next();
  while (!result.done) result = batches.next();
  return result.value;
}

function putTask(s: TestServer, archivedDaysAgo: number | null): string {
  const { id } = createTodo(s.svc, {
    teamId: s.team.id,
    projectId: null,
    title: 'report task',
    spec: 'x',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  s.db
    .update(todo)
    .set({ archivedAt: archivedDaysAgo === null ? null : Date.now() - archivedDaysAgo * DAY })
    .where(eq(todo.id, id))
    .run();
  return id;
}

function putThread(s: TestServer): string {
  const threadId = newRecordId();
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: s.team.id,
      chiefId: threadId,
      userId: s.user.id,
      title: 'reports',
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return threadId;
}

function putFile(s: TestServer, todoId: string, fileName: string, createdBy?: string) {
  const id = newRecordId();
  const storageKey = `${s.team.id}/${id}.${fileName.split('.').pop()}`;
  const path = join(s.attachmentsDir, storageKey);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '<p>hello</p>');
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      todoId,
      createdBy: createdBy ?? `${OAR_SESSION_PREFIX}worker-1`,
      fileName,
      mimeType: 'text/html',
      sizeBytes: 12,
      storageKey,
      grantId: newRecordId(),
      scope: 'message',
      status: 'ready',
      createdAt: Date.now() - 90 * DAY,
    })
    .run();
  const threadId = putThread(s);
  s.db
    .insert(chiefMessage)
    .values({
      id: `worker-attach-${id}`,
      threadId,
      role: 'assistant',
      content: `![${fileName}](attachment:${storageKey})`,
      createdAt: Date.now() - 90 * DAY,
    })
    .run();
  return { id, path };
}

describe('reports of archived tasks', () => {
  test('a report goes 30 days after the archive, its link says so, and its space is free', async () => {
    const s = boot();
    const report = putFile(s, putTask(s, REPORT_RETENTION_DAYS + 1), 'fix-acceptance.html');
    expect(sweep(s).expired).toBe(1);
    expect(existsSync(report.path)).toBe(false);
    expect(teamAttachmentBytes(s.db, s.team.id)).toBe(0);
    const answer = await req(s.app, 'GET', `/api/attachments/${report.id}`);
    expect(answer.status).toBe(410);
    expect(((await answer.json()) as { reason: string }).reason).toBe(REPORT_EXPIRED);
    expect(sweep(s)).toMatchObject({ expired: 0, pending: 0, orphan: 0 });
    expect((await req(s.app, 'GET', `/api/attachments/${report.id}`)).status).toBe(410);
  });

  test.each([
    ['the task is not archived', null, 'fix-report.html', undefined],
    ['the task was archived 29 days ago', REPORT_RETENTION_DAYS - 1, 'fix-report.html', undefined],
    ['a prototype', 90, 'sidebar-prototype.html', undefined],
    ['a picture', 90, 'report.png', undefined],
    ['a page the owner saved', 90, 'fix-report.html', 'user-1'],
  ])('kept: %s', (_label, archivedDaysAgo, fileName, createdBy) => {
    const s = boot();
    const file = putFile(s, putTask(s, archivedDaysAgo), fileName, createdBy);
    expect(sweep(s)).toMatchObject({ expired: 0, pending: 0, orphan: 0 });
    expect(existsSync(file.path)).toBe(true);
  });
});
