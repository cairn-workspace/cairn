import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chiefMessage,
  machine,
  project,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { recordDesignVersion } from '../src/services/tasks/artifact-versions.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const OWNER = { authorization: 'Bearer owner-tok', 'content-type': 'application/json' };

function seedTask(s: TestServer) {
  seedRoute(s, 'coordinator', { id: 'agent-notes', provider: 'stub-gw', modelId: 'stub-model' });
  const machineId = insertMachine(s, { name: 'mac-notes' });
  const runnerToken = `tok-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(runnerToken) })
    .where(eq(machine.id, machineId))
    .run();
  const projectId = newRecordId();
  s.db
    .insert(project)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 'cairn',
      repoKind: 'local',
      baseBranch: 'main',
    })
    .run();
  const ts = nowMs();
  const sessionId = newRecordId();
  const todoId = newRecordId();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId,
      projectId,
      status: 'active',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      seqNum: 1,
      title: 'Composer glass prototypes',
      spec: 'Two composer directions',
      phase: 'building',
      phaseAt: ts,
      latestBuildId: sessionId,
      createdBy: s.user.id,
      ownerId: s.user.id,
    })
    .run();
  return { runnerToken, sessionId, todoId };
}

function seedImage(s: TestServer, id: string, fileName: string): string {
  const storageKey = `${s.team.id}/${id}.png`;
  const abs = join(s.attachmentsDir, storageKey);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, PNG_BYTES);
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName,
      mimeType: fileName.endsWith('.html') ? 'text/html' : 'image/png',
      sizeBytes: PNG_BYTES.length,
      storageKey,
      grantId: `grant-${id}`,
      scope: 'message',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return storageKey;
}

function deliver(
  s: TestServer,
  todoId: string,
  fileName: string,
  attachmentId: string,
  at: number,
) {
  seedImage(s, attachmentId, fileName);
  recordDesignVersion(s.db, {
    teamId: s.team.id,
    todoId,
    fileName,
    attachmentId,
    sha256: attachmentId,
    createdBy: s.user.id,
    createdAt: at,
  });
}

async function pinNote(s: TestServer, body: Record<string, unknown>) {
  return s.app.request(`/api/teams/${s.team.id}/artifact-notes`, {
    method: 'POST',
    headers: OWNER,
    body: JSON.stringify(body),
  });
}

async function statuses(s: TestServer): Promise<Record<number, string>> {
  const res = await s.app.request(`/api/teams/${s.team.id}/artifact-notes`, { headers: OWNER });
  expect(res.status).toBe(200);
  const notes = (await res.json()) as { n: number; status: string }[];
  return Object.fromEntries(notes.map((note) => [note.n, note.status]));
}

async function waitForQuestion(s: TestServer, sessionId: string) {
  for (let i = 0; i < 40; i++) {
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    if (row?.status === 'waiting_question') return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the worker question never reached the owner');
}

describe('artifact notes live on the server and follow the owner reply', () => {
  test('notes pinned on a prototype element and a PNG ride the 方案 A answer to the task, then show 已处理 after the rework', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const { runnerToken, sessionId, todoId } = seedTask(s);
    const before = nowMs() - 60_000;
    deliver(s, todoId, 'prototypes.html', 'proto-v1', before);
    deliver(s, todoId, 'composer.png', 'shot-v1', before);
    const elementKey = seedImage(s, 'note-crop-1', '批注-1.png');
    const pointKey = seedImage(s, 'note-crop-2', '批注-2.png');
    const elementToken = `![批注 1 · prototypes.html 第 1 版 · 按钮「发送」：发送按钮再大一点](attachment:${elementKey})`;
    const pointToken = `![批注 2 · composer.png 第 1 版 · 图上 40%, 60%：这里的阴影太重](attachment:${pointKey})`;

    const element = await pinNote(s, {
      scopeKey: todoId,
      fileName: 'prototypes.html',
      versionLabel: '第 1 版',
      n: 1,
      anchor: {
        kind: 'element',
        selector: 'button.send',
        elementId: '',
        label: 'button',
        name: '发送',
        text: '发送',
        state: ['方案：A'],
      },
      body: '发送按钮再大一点',
      token: elementToken,
      route: { kind: 'question', requestId: 'req-glass', step: 0 },
    });
    expect(element.status).toBe(201);
    const point = await pinNote(s, {
      scopeKey: todoId,
      fileName: 'composer.png',
      versionLabel: '第 1 版',
      n: 2,
      anchor: { kind: 'point', x: 0.4, y: 0.6 },
      body: '这里的阴影太重',
      token: pointToken,
      route: { kind: 'question', requestId: 'req-glass', step: 0 },
    });
    expect(point.status).toBe(201);
    expect(await statuses(s)).toEqual({ 1: 'draft', 2: 'draft' });

    const asked = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: { authorization: `Bearer ${runnerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-glass',
        questions: [
          {
            header: '主输入框玻璃方案',
            question: '选哪一版？',
            options: [{ label: '方案 A：液态悬浮胶囊' }, { label: '方案 B：磨砂底栏' }],
          },
        ],
      }),
    });
    await waitForQuestion(s, sessionId);
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-glass')).get();
    expect(card).toBeTruthy();
    const answered = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${card?.threadId}/questions/req-glass/answer`,
      {
        method: 'POST',
        headers: OWNER,
        body: JSON.stringify({
          answers: [
            {
              header: '主输入框玻璃方案',
              choices: ['方案 A：液态悬浮胶囊'],
              attachments: [elementToken, pointToken],
            },
          ],
        }),
      },
    );
    expect(answered.status).toBe(200);

    const received = JSON.stringify(await (await asked).json());
    expect(received).toContain('方案 A：液态悬浮胶囊');
    expect(received).toContain('发送按钮再大一点');
    expect(received).toContain('这里的阴影太重');
    for (const id of ['note-crop-1', 'note-crop-2']) {
      const read = await s.app.request('/api/machine/oar/attachments/read', {
        method: 'POST',
        headers: { authorization: `Bearer ${runnerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, runEpoch: 1, attachmentId: id }),
      });
      expect(read.status).toBe(200);
    }
    expect(await statuses(s)).toEqual({ 1: 'sent', 2: 'sent' });

    deliver(s, todoId, 'prototypes.html', 'proto-v2', nowMs() + 1000);
    expect(await statuses(s)).toEqual({ 1: 'handled', 2: 'handled' });
  });

  test('with no open question a note goes out with the next main-composer message', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const { todoId } = seedTask(s);
    deliver(s, todoId, 'prototypes.html', 'proto-v1', nowMs() - 60_000);
    const key = seedImage(s, 'note-crop-3', '批注-1.png');
    const token = `![批注 1 · prototypes.html 第 1 版 · 区块：标题太挤](attachment:${key})`;
    const pinned = await pinNote(s, {
      scopeKey: todoId,
      fileName: 'prototypes.html',
      versionLabel: '第 1 版',
      n: 1,
      anchor: {
        kind: 'element',
        selector: 'h1',
        elementId: '',
        label: 'h1',
        name: '',
        text: '主输入框',
        state: [],
      },
      body: '标题太挤',
      token,
      route: { kind: 'composer' },
    });
    expect(pinned.status).toBe(201);
    expect(await statuses(s)).toEqual({ 1: 'draft' });

    const sent = await s.app.request(`/api/teams/${s.team.id}/chief/threads`, {
      method: 'POST',
      headers: OWNER,
      body: JSON.stringify({ content: `${token}\n改一下标题`, clientMessageId: 'note-composer-1' }),
    });
    expect(sent.status).toBe(201);
    expect(await statuses(s)).toEqual({ 1: 'sent' });
  });

  test('an unsent note can be deleted; a sent one stays as the record of what went out', async () => {
    const s = bootServer({ authToken: 'owner-tok' });
    const { todoId } = seedTask(s);
    deliver(s, todoId, 'prototypes.html', 'proto-v1', nowMs() - 60_000);
    const pin = async (n: number) => {
      const key = seedImage(s, `note-del-${n}`, `批注-${n}.png`);
      const res = await pinNote(s, {
        scopeKey: todoId,
        fileName: 'prototypes.html',
        versionLabel: '第 1 版',
        n,
        anchor: { kind: 'point', x: 0.5, y: 0.5 },
        body: `批注 ${n}`,
        token: `![批注 ${n}](attachment:${key})`,
        route: { kind: 'composer' },
      });
      return {
        id: ((await res.json()) as { id: string }).id,
        token: `![批注 ${n}](attachment:${key})`,
      };
    };
    const first = await pin(1);
    const second = await pin(2);
    const removed = await s.app.request(`/api/teams/${s.team.id}/artifact-notes/${first.id}`, {
      method: 'DELETE',
      headers: OWNER,
    });
    expect(removed.status).toBe(204);
    await s.app.request(`/api/teams/${s.team.id}/chief/threads`, {
      method: 'POST',
      headers: OWNER,
      body: JSON.stringify({ content: second.token, clientMessageId: 'note-composer-2' }),
    });
    const kept = await s.app.request(`/api/teams/${s.team.id}/artifact-notes/${second.id}`, {
      method: 'DELETE',
      headers: OWNER,
    });
    expect(kept.status).toBe(404);
    expect(await statuses(s)).toEqual({ 2: 'sent' });
  });
});
