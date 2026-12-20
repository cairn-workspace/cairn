import { todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build as buildTable, chiefThread, todo as todoTable } from '../src/db/schema.js';
import { svcOf } from '../src/routes/helpers.js';
import { setTaskModel } from '../src/services/conversations/conversation-model.js';
import { stoppedBuildModel } from '../src/services/providers/model-pick.js';
import { queueTaskMessage } from '../src/services/tasks/task-message-queue.js';
import { bootServer, postProject, req } from './helpers.js';

async function setupArchivedProjectChannel() {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const chanRes = await req(
    s.app,
    'POST',
    `/api/teams/${s.ctx.team.id}/chief/channels/${projectId}`,
  );
  expect(chanRes.status).toBe(201);
  const chan = (await chanRes.json()) as { id: string };
  const archiveRes = await req(s.app, 'POST', `/api/projects/${projectId}/archive`);
  expect(archiveRes.status).toBe(200);
  return { s, projectId, threadId: chan.id };
}

describe('archived project & thread write guards (#5663)', () => {
  test('PUT /api/teams/:id/chief/threads/:tid/model rejects archived project thread with 409', async () => {
    const { s, threadId } = await setupArchivedProjectChannel();
    const res = await req(
      s.app,
      'PUT',
      `/api/teams/${s.ctx.team.id}/chief/threads/${threadId}/model`,
      { model: null },
    );
    expect(res.status).toBe(409);
  });

  test('PUT /api/teams/:id/chief/threads/:tid/model rejects archived thread with 409', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app);
    const chanRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.ctx.team.id}/chief/channels/${projectId}`,
    );
    const chan = (await chanRes.json()) as { id: string };
    s.db
      .update(chiefThread)
      .set({ archivedAt: Date.now() })
      .where(eq(chiefThread.id, chan.id))
      .run();
    const res = await req(
      s.app,
      'PUT',
      `/api/teams/${s.ctx.team.id}/chief/threads/${chan.id}/model`,
      { model: null },
    );
    expect(res.status).toBe(409);
  });

  test('POST /api/teams/:id/chief/threads/:tid/side-question rejects archived project thread with 409', async () => {
    const { s, threadId } = await setupArchivedProjectChannel();
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.ctx.team.id}/chief/threads/${threadId}/side-question`,
      { question: 'hello' },
    );
    expect(res.status).toBe(409);
  });

  test('POST /api/teams/:id/chief/threads/:tid/model rejects archived project thread with project archived 409', async () => {
    const { s, threadId } = await setupArchivedProjectChannel();
    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.ctx.team.id}/chief/threads/${threadId}/model`,
      { provider: 'openai', modelId: 'gpt-5', thinkingLevel: null },
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toMatch(/archived/i);
  });

  test('setTaskModel, queueTaskMessage, and stoppedBuildModel reject todo in archived project with 409', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app);
    const created = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
          title: 'archived-task-guard',
          spec: 'repro',
        })
      ).json(),
    );
    const buildId = 'bld_archived_guard_5663';
    s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId: created.id,
        withPlan: false,
        triggerSource: 'user',
        createdAt: Date.now(),
      })
      .run();
    s.db
      .update(todoTable)
      .set({ latestBuildId: buildId, archivedAt: null })
      .where(eq(todoTable.id, created.id))
      .run();

    const archiveRes = await req(s.app, 'POST', `/api/projects/${projectId}/archive`);
    expect(archiveRes.status).toBe(200);

    const svc = svcOf(s.ctx);
    expect(() => setTaskModel(svc, s.ctx.team.id, created.id, null)).toThrow(/archived/i);
    await expect(
      queueTaskMessage(svc, buildId, 'follow up', false, 'cm_archived_5663'),
    ).rejects.toThrow(/archived/i);
    expect(() => stoppedBuildModel(s.db, buildId)).toThrow(/archived/i);
  });
});
