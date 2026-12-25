import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  attachment,
  chiefThread,
  machine,
  mcpConnector,
  project,
  session as sessionTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { grantWorkerAttachments } from '../src/services/oar/oar-worker-dispatch.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function seedMachine(s: TestServer, name: string) {
  const id = insertMachine(s, { name });
  const token = `tok-${id}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, id))
    .run();
  return { id, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

function seedWorker(s: TestServer, machineId: string): string {
  const id = newRecordId();
  const ts = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      machineId,
      kind: 'worker',
      runtime: 'codex',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  return id;
}

function seedFile(
  s: TestServer,
  opts: {
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    status?: 'ready' | 'pending';
    disk?: boolean;
  },
): string {
  const id = newRecordId();
  const storageKey = `test/${id}/${opts.fileName}`;
  if (opts.disk !== false) {
    const full = join(s.ctx.attachmentsDir, storageKey);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, opts.bytes);
  }
  s.db
    .insert(attachment)
    .values({
      id,
      teamId: s.team.id,
      fileName: opts.fileName,
      mimeType: opts.mimeType,
      sizeBytes: opts.bytes.byteLength,
      sha256: createHash('sha256').update(opts.bytes).digest('hex'),
      storageKey,
      status: opts.status ?? 'ready',
      createdBy: s.user.id,
      grantId: `grant-${id}`,
      scope: 'message',
      createdAt: nowMs(),
    })
    .run();
  return id;
}

describe('machine-host-attachments routes', () => {
  test('reads granted UTF-8 and binary attachments and enforces grant/status/missing errors', async () => {
    const s = bootServer();
    const r = seedMachine(s, 'attach-runner');
    const sessionId = seedWorker(s, r.id);
    const textId = seedFile(s, {
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('hello cairn'),
    });
    const binId = seedFile(s, { fileName: 'shot.png', mimeType: 'image/png', bytes: PNG_BYTES });
    const pendingId = seedFile(s, {
      fileName: 'p.json',
      mimeType: 'application/json',
      bytes: Buffer.from('{}'),
      status: 'pending',
    });
    const goneId = seedFile(s, {
      fileName: 'gone.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('x'),
      disk: false,
    });

    const post = (attachmentId: string) =>
      s.app.request('/api/machine/oar/attachments/read', {
        method: 'POST',
        headers: r.headers,
        body: JSON.stringify({ sessionId, runEpoch: 1, attachmentId }),
      });

    expect((await post(textId)).status).toBe(403);
    grantWorkerAttachments(
      { db: s.db, store: oarStreamStoreOf(s.ctx), teamId: s.team.id },
      sessionId,
      {
        attachmentIds: [textId, binId, pendingId, goneId],
      },
    );

    const textRes = await post(textId);
    expect(textRes.status).toBe(200);
    expect(await textRes.json()).toMatchObject({
      id: textId,
      encoding: 'utf8',
      content: 'hello cairn',
    });

    const binRes = await post(binId);
    expect(binRes.status).toBe(200);
    expect(await binRes.json()).toMatchObject({
      id: binId,
      encoding: 'base64',
      content: PNG_BYTES.toString('base64'),
    });

    expect((await post(pendingId)).status).toBe(409);
    expect((await post(goneId)).status).toBe(404);
  });

  test('resolves project, machine, and skill mentions and rejects invalid refs', async () => {
    const s = bootServer();
    const r = seedMachine(s, 'mention-runner');
    const sessionId = seedWorker(s, r.id);
    const projectId = newRecordId();
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Cairn Core',
        repoKind: 'local',
        baseBranch: 'main',
      })
      .run();
    const skillDir = join(s.ctx.skillsDir, 'demo-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo\n---\nBody\n',
    );

    const post = (ref: string) =>
      s.app.request('/api/machine/oar/mentions/read', {
        method: 'POST',
        headers: r.headers,
        body: JSON.stringify({ sessionId, runEpoch: 1, ref }),
      });

    expect((await post('invalid-ref')).status).toBe(400);
    expect((await post('project:missing')).status).toBe(404);
    expect((await post('machine:missing')).status).toBe(404);
    expect((await post('skill:missing')).status).toBe(404);

    const projRes = await post(`project:${projectId}`);
    expect(projRes.status).toBe(200);
    expect(await projRes.json()).toMatchObject({
      kind: 'project',
      id: projectId,
      name: 'Cairn Core',
    });

    const machRes = await post(`machine:${r.id}`);
    expect(machRes.status).toBe(200);
    expect(await machRes.json()).toMatchObject({
      kind: 'machine',
      id: r.id,
      name: 'mention-runner',
    });

    const task = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Fix login',
      spec: 'Keep ?next',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    expect((await post('todo:missing')).status).toBe(404);
    const todoRes = await post(`todo:${task.id}`);
    expect(todoRes.status).toBe(200);
    expect(await todoRes.json()).toMatchObject({
      kind: 'todo',
      id: task.id,
      title: 'Fix login',
      spec: 'Keep ?next',
    });

    const at = nowMs();
    s.db
      .insert(mcpConnector)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        slug: 'linear',
        label: 'Linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        origin: 'cairn',
        headerNames: [],
        authKind: 'none',
        authRevision: 1,
        tokenGeneration: 1,
        status: 'connected',
        toolsJson: [{ name: 'search', inputSchema: { type: 'object' } }],
        createdAt: at,
        updatedAt: at,
      })
      .run();
    expect((await post('app:missing')).status).toBe(404);
    const appRes = await post('app:linear');
    expect(appRes.status).toBe(200);
    expect(await appRes.json()).toEqual({
      kind: 'app',
      id: 'linear',
      name: 'Linear',
      status: 'connected',
      transport: 'http',
      tools: ['connector_linear__search'],
    });

    const skillRes = await post('skill:demo-skill');
    expect(skillRes.status).toBe(200);
    expect(await skillRes.json()).toMatchObject({ kind: 'skill', name: 'demo-skill' });
  });

  test('uploads a worker attachment and grants it to the worker session', async () => {
    const s = bootServer();
    const r = seedMachine(s, 'upload-runner');
    const sessionId = seedWorker(s, r.id);
    const threadId = newRecordId();
    const ts = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        teamId: s.team.id,
        chiefId: threadId,
        userId: s.user.id,
        title: 'upload thread',
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: ts,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
    const uploadRes = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: r.headers,
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-attach-1',
        threadId,
        fileName: 'proof.png',
        caption: 'summary',
        contentBase64: PNG_BYTES.toString('base64'),
      }),
    });
    expect(uploadRes.status).toBe(200);
    const attached = (await uploadRes.json()) as { id: string };
    expect(attached.id.length).toBeGreaterThan(0);

    const readRes = await s.app.request('/api/machine/oar/attachments/read', {
      method: 'POST',
      headers: r.headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, attachmentId: attached.id }),
    });
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toMatchObject({
      id: attached.id,
      encoding: 'base64',
      content: PNG_BYTES.toString('base64'),
    });
  });
});
