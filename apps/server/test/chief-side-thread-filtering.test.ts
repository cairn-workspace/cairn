import {
  type ChiefThread,
  chiefBackgroundThreadId,
  chiefDigestThreadId,
  chiefMemoryThreadId,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefMessage, chiefThread } from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { channelMessages, MAIN_CHANNEL } from '../src/services/coordinator/coordinator-history.js';
import {
  chiefRowOf,
  existingCoordinatorThread,
} from '../src/services/coordinator/coordinator-rows.js';
import { listChiefThreads } from '../src/services/coordinator/service.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

function insertThread(opts: {
  id: string;
  title: string;
  projectId: string | null;
  createdAt: number;
}) {
  H.s.db
    .insert(chiefThread)
    .values({
      id: opts.id,
      chiefId: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      projectId: opts.projectId,
      title: opts.title,
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: opts.createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

test('listChiefThreads and GET /chief/threads exclude background, digest, and memory side threads', async () => {
  const now = nowMs();
  const bgId = chiefBackgroundThreadId(H.chiefId, H.projectId);
  insertThread({
    id: bgId,
    title: 'Background summaries',
    projectId: null,
    createdAt: now - 10_000,
  });
  insertThread({
    id: chiefDigestThreadId(H.chiefId),
    title: 'Digest',
    projectId: null,
    createdAt: now - 20_000,
  });
  insertThread({
    id: chiefMemoryThreadId(H.chiefId),
    title: 'Memory',
    projectId: null,
    createdAt: now - 30_000,
  });

  const direct = listChiefThreads(toolDeps(), H.teamId);
  expect(direct.map((row) => row.id)).toEqual([H.threadId]);

  const res = await req(H.s.app, 'GET', `/api/teams/${H.teamId}/chief/threads`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as ChiefThread[];
  expect(body.map((row) => row.id)).toEqual([H.threadId]);
});

test('existingCoordinatorThread ignores background side threads even with earlier createdAt or when no main thread exists', () => {
  const now = nowMs();
  const chiefRow = chiefRowOf(toolDeps(), H.teamId);
  expect(chiefRow).toBeDefined();
  const bgId = chiefBackgroundThreadId(H.chiefId, 'scope-1');
  insertThread({
    id: bgId,
    title: 'Background summaries',
    projectId: null,
    createdAt: now - 60_000,
  });

  expect(existingCoordinatorThread({ db: H.s.db }, chiefRow!, null)?.id).toBe(H.threadId);

  H.s.db.delete(chiefThread).where(eq(chiefThread.id, H.threadId)).run();
  expect(existingCoordinatorThread({ db: H.s.db }, chiefRow!, null)).toBeUndefined();
});

test('channelMessages for main channel never resolves to a background side thread', async () => {
  const now = nowMs();
  const projThreadId = `chief-${newUuidv7()}`;
  const bgId = chiefBackgroundThreadId(H.chiefId, 'scope-bg');
  insertThread({ id: projThreadId, title: 'demo', projectId: H.projectId, createdAt: now });
  insertThread({
    id: bgId,
    title: 'Background summaries',
    projectId: null,
    createdAt: now - 60_000,
  });
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'bg-msg-1',
      threadId: bgId,
      role: 'assistant',
      content: '{"edits":[]}',
      createdAt: now - 59_000,
    })
    .run();
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'main-msg-1',
      threadId: H.threadId,
      role: 'user',
      content: '主对话真实消息',
      createdAt: now,
    })
    .run();

  const scope = { userId: H.userId, teamId: H.teamId, threadId: projThreadId };
  const fromProject = await channelMessages(H.s.db, scope, { channel: MAIN_CHANNEL });
  expect(fromProject.opened).toBe(true);
  expect(JSON.stringify(fromProject.messages)).toContain('主对话真实消息');
  expect(JSON.stringify(fromProject.messages)).not.toContain('{"edits":[]}');

  H.s.db.delete(chiefThread).where(eq(chiefThread.id, H.threadId)).run();
  const withoutMain = await channelMessages(H.s.db, scope, { channel: MAIN_CHANNEL });
  expect(withoutMain.opened).toBe(false);
  expect(withoutMain.messages).toEqual([]);
});
