import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newChiefThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chief,
  chiefMessage,
  chiefThread,
  machine,
  project,
  provider,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import {
  redispatchCompletedWorkerWithPrompt,
  relayOarWorkerInput,
} from '../src/services/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/services/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function createProject(s: TestServer, name: string): string {
  const id = newUuidv7();
  s.db.insert(project).values({ id, name, teamId: s.team.id }).run();
  return id;
}

function insertWorker(
  s: TestServer,
  input: {
    machineId: string;
    status?: (typeof sessionTable.$inferSelect)['status'];
    runtime?: (typeof sessionTable.$inferSelect)['runtime'];
    runEpoch?: number;
  },
): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: input.runtime ?? 'antigravity',
      machineId: input.machineId,
      status: input.status ?? 'active',
      runEpoch: input.runEpoch ?? 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return id;
}

function seedLinkedTodo(
  s: TestServer,
  input: { sessionId: string; projectId: string; phase?: 'building' | 'done' | 'failed' },
): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId: input.projectId,
      title: 'composer parity task',
      spec: 'composer parity task',
      phase: input.phase ?? 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: input.sessionId,
    })
    .run();
  return id;
}

function seedAttachment(
  s: TestServer,
  input: { fileName: string; mimeType: string; content: Buffer },
): string {
  const id = newRecordId();
  const storageKey = `files/${id}/${input.fileName}`;
  const path = join(s.attachmentsDir, storageKey);
  mkdirSync(join(s.attachmentsDir, 'files', id), { recursive: true });
  writeFileSync(path, input.content);
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.content.byteLength,
      storageKey,
      grantId: `grant-${id}`,
      scope: 'message',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return id;
}

function postJson(
  s: TestServer,
  path: string,
  body: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json' },
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
  );
}

describe('task composer parity', () => {
  test('(a) task attachments are readable only after a human grants them, with bare or decorated ids', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 's110-attachments' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const textId = seedAttachment(s, {
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      content: Buffer.from('hello from a person', 'utf8'),
    });
    const imageId = seedAttachment(s, {
      fileName: 'pixel.png',
      mimeType: 'image/png',
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });

    const read = (attachmentId: string) =>
      postJson(
        s,
        '/api/machine/oar/attachments/read',
        { sessionId, runEpoch: 1, attachmentId },
        machineHeaders(token),
      );

    expect((await read(textId)).status).toBe(403);

    const relay = await postJson(s, `/api/oar/sessions/${sessionId}/input`, {
      text: `See [notes](attachment:${s.team.id}/${textId}.txt) and the picture.`,
      attachmentIds: [imageId],
    });
    expect(relay.status).toBe(200);
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.grantedAttachmentIds).toEqual(
      expect.arrayContaining([textId, imageId]),
    );

    const bare = await read(textId);
    expect(bare.status).toBe(200);
    expect(await bare.json()).toMatchObject({
      id: textId,
      filename: 'notes.txt',
      mimeType: 'text/plain',
      encoding: 'utf8',
      content: 'hello from a person',
    });

    const decorated = await read(`${s.team.id}/${textId}.txt`);
    expect(decorated.status).toBe(200);
    expect(await decorated.json()).toMatchObject({ id: textId, encoding: 'utf8' });

    const image = await read(imageId);
    expect(image.status).toBe(200);
    expect(await image.json()).toMatchObject({
      id: imageId,
      mimeType: 'image/png',
      encoding: 'base64',
    });

    const foreign = newRecordId();
    s.db
      .insert(attachment)
      .values({
        id: foreign,
        teamId: s.team.id,
        createdBy: s.user.id,
        fileName: 'foreign.txt',
        mimeType: 'text/plain',
        sizeBytes: 1,
        storageKey: 'files/foreign/foreign.txt',
        grantId: 'grant-foreign',
        scope: 'message',
        status: 'ready',
        createdAt: nowMs(),
      })
      .run();
    expect((await read(foreign)).status).toBe(403);
  });

  test('(b) owner stop aborts the live turn, settles the task as stopped, and stays idempotent', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 's110-stop' });
    const projectId = createProject(s, 's110-stop-project');
    const sessionId = insertWorker(s, { machineId });
    const todoId = seedLinkedTodo(s, { sessionId, projectId, phase: 'building' });
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) =>
      events.push(event as Record<string, unknown>),
    );

    const response = await postJson(s, `/api/oar/sessions/${sessionId}/stop`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      aborted: true,
      status: 'failed',
    });
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('failed');
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase).toBe('stopped');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'oar.worker.abort', reason: 'owner_abort' }),
    );
    expect(
      oarStreamStoreOf(s.ctx)
        .readAll(sessionId)
        .some(
          (record) =>
            record.kind === 'lifecycle' &&
            (record.payload as { event?: unknown }).event === 'turn_aborted',
        ),
    ).toBe(true);

    const again = await postJson(s, `/api/oar/sessions/${sessionId}/stop`, {});
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, aborted: false, status: 'failed' });
  });

  test('(c) a per-task model override sticks to the settled session and drives the next run', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 's110-model' });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const projectId = createProject(s, 's110-model-project');
    const sessionId = insertWorker(s, { machineId, status: 'completed', runtime: 'pi' });
    const todoId = seedLinkedTodo(s, { sessionId, projectId, phase: 'done' });
    s.db
      .insert(provider)
      .values({
        id: 'prov-openrouter',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'openrouter',
        label: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'acme-1', name: 'Acme One' }],
        apiKeyCipher: s.secretBox.seal('test-key'),
        createdBy: s.user.id,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const put = await s.app.request(`/api/todos/${todoId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'openrouter', modelId: 'acme-1', thinkingLevel: null },
      }),
    });
    expect(put.status).toBe(200);
    expect(
      s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.routeOverride?.model,
    ).toMatchObject({ provider: 'openrouter', modelId: 'acme-1' });
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.model).toBe('openrouter/acme-1');

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) =>
      events.push(event as Record<string, unknown>),
    );
    redispatchCompletedWorkerWithPrompt(oarWorkerDispatchOf(s.ctx), {
      sessionId,
      prompt: 'continue with the picked model',
      clientMessageId: 's110-model-run',
    });
    const next = events.find((event) => event.type === 'oar.worker');
    expect(next?.model).toBe('openrouter/acme-1');
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.model).toBe('openrouter/acme-1');
  });

  test('(d) composer history includes owner task follow-ups but not Coordinator steering', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 's110-history' });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const sessionId = insertWorker(s, { machineId });

    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    const threadId = newChiefThreadId(newUuidv7());
    const at = nowMs();
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        createdAt: at,
      })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'home',
        createdAt: at,
        updatedAt: at,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: at,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'm-history-home',
        threadId,
        role: 'user',
        origin: 'user',
        content: 'fix the login page',
        createdAt: 1_000,
      })
      .run();

    expect(
      (await postJson(s, `/api/oar/sessions/${sessionId}/input`, { text: 'also add tests' }))
        .status,
    ).toBe(200);
    await relayOarWorkerInput(
      oarWorkerDispatchOf(s.ctx),
      sessionId,
      { text: 'coordinator-only steering' },
      { origin: 'coordinator' },
    );

    const history = await s.app.request(`/api/teams/${s.team.id}/composer-history`);
    expect(history.status).toBe(200);
    const { entries } = (await history.json()) as { entries: string[] };
    expect(entries).toContain('also add tests');
    expect(entries).toContain('fix the login page');
    expect(entries).not.toContain('coordinator-only steering');
    expect(entries.indexOf('also add tests')).toBeLessThan(entries.indexOf('fix the login page'));
  });

  test('(e) mentions resolve skills, projects and machines for the calling worker', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 's110-mentions' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, { machineId });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});

    const skillDir = join(s.skillsDir, 'demo-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n',
    );
    writeFileSync(join(skillDir, 'notes.txt'), 'notes');
    const projectId = newUuidv7();
    s.db
      .insert(project)
      .values({
        id: projectId,
        name: 'Mentioned project',
        teamId: s.team.id,
        description: 'Project description',
        githubRepo: 'acme/mentioned',
        localPath: '/srv/mentioned',
      })
      .run();

    const resolve = (ref: string) =>
      postJson(
        s,
        '/api/machine/oar/mentions/read',
        { sessionId, runEpoch: 1, ref },
        machineHeaders(token),
      );

    const skill = await resolve('skill:demo-skill');
    expect(skill.status).toBe(200);
    expect(await skill.json()).toMatchObject({
      kind: 'skill',
      id: 'demo-skill',
      name: 'demo-skill',
      description: 'Demo skill',
      files: expect.arrayContaining(['SKILL.md', 'notes.txt']),
    });

    const projectRes = await resolve(`project:${projectId}`);
    expect(projectRes.status).toBe(200);
    expect(await projectRes.json()).toMatchObject({
      kind: 'project',
      id: projectId,
      name: 'Mentioned project',
      repoUrl: 'acme/mentioned',
      localPath: '/srv/mentioned',
    });

    const machineRes = await resolve(`machine:${machineId}`);
    expect(machineRes.status).toBe(200);
    expect(await machineRes.json()).toMatchObject({
      kind: 'machine',
      id: machineId,
      name: 's110-mentions',
      online: true,
    });

    expect((await resolve('skill:../../etc')).status).toBe(404);

    const retiredId = insertMachine(s, { name: 'retired-box' });
    s.db.update(machine).set({ retiredAt: nowMs() }).where(eq(machine.id, retiredId)).run();
    expect((await resolve(`machine:${retiredId}`)).status).toBe(404);
    expect((await resolve('machine:retired-box')).status).toBe(404);
  });
});
