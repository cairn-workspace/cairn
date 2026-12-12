import { createHash } from 'node:crypto';
import { ATTACHMENT_MAX_BYTES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { machine, project, session as sessionTable, todo } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-attachment-limit';

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, machineId))
    .run();
  return token;
}

function insertWorker(s: TestServer, machineId: string): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return id;
}

function seedLinkedTodo(s: TestServer, sessionId: string): void {
  const projectId = newUuidv7();
  const at = nowMs();
  s.db.insert(project).values({ id: projectId, name: 'attachment-limit', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({
      id: newRecordId(),
      teamId: s.team.id,
      projectId,
      title: 'attachment limit',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
}

function attach(s: TestServer, token: string, sessionId: string, bytes: Buffer) {
  return s.app.request('/api/machine/oar/attachments', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      runEpoch: 1,
      requestId: 'attach-limit-1',
      fileName: 'big.txt',
      contentBase64: bytes.toString('base64'),
    }),
  });
}

test('attach_file accepts a file of exactly ATTACHMENT_MAX_BYTES', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  try {
    const machineId = insertMachine(s, { name: 'tw-dev-attachment-limit' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, machineId);
    seedLinkedTodo(s, sessionId);
    const bytes = Buffer.alloc(ATTACHMENT_MAX_BYTES, 0x61);

    const response = await attach(s, token, sessionId, bytes);
    const payload = await response.json();

    expect(response.status, JSON.stringify(payload)).toBe(200);
    expect(payload).toMatchObject({
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  } finally {
    s.dispose();
  }
});

test('attach_file still refuses a file one byte over ATTACHMENT_MAX_BYTES', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  try {
    const machineId = insertMachine(s, { name: 'tw-dev-attachment-over' });
    const token = machineToken(s, machineId);
    const sessionId = insertWorker(s, machineId);
    const bytes = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 0x61);

    const response = await attach(s, token, sessionId, bytes);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'attach_file size must be 1 byte to the 10 MiB attachment cap',
    });
  } finally {
    s.dispose();
  }
});
