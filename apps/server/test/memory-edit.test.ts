import { chiefMemoryThreadId } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import {
  agentMemory,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  memoryEdit,
  memoryEditReceipt,
  project,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { submitChiefMessage } from '../src/services/coordinator/messages.js';
import { refuseRestrictedTurnTool } from '../src/services/coordinator/report-turn.js';
import { listChiefThreads, retryFailedChiefTurns } from '../src/services/coordinator/service.js';
import { memoryDocumentVersion } from '../src/services/memory/memory.js';
import { executeMemoryDocumentTool } from '../src/services/memory/memory-documents.js';
import {
  executeMemoryEditTool,
  stopMemoryEdit,
  submitMemoryEdit,
} from '../src/services/memory/memory-edit.js';
import {
  MEMORY_EDIT_CLARIFY_PREFIX,
  settleMemoryEditTurn,
} from '../src/services/memory/memory-edit-turns.js';
import { AGENT_ID, H, registerChiefHarness, toolDeps } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

const OWNER = { agentId: AGENT_ID, teamId: '', projectId: null as string | null };
const owner = () => ({ ...OWNER, teamId: H.teamId });
const deps = () => toolDeps();

function submitEdit(text = '把部署口令改成 rotate-9') {
  return submitMemoryEdit(deps(), H.teamId, { text });
}

function editStep(editId: string) {
  const row = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, editId)).get()!;
  const input = H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.stepId, row.stepId!))
    .get()!;
  return {
    id: input.stepId,
    buildId: input.threadId,
    kind: 'chief' as const,
    status: input.state === 'pending' ? ('pending' as const) : ('claimed' as const),
    machineId: null,
    prompt: input.content,
    ownerMessageIds: input.ownerMessageIds,
    claimedAt: null,
    createdAt: input.createdAt,
    lastHeartbeatAt: null,
    finishedAt: null,
    holdReason: null,
  };
}

function saveDoc(file: string, content: string, scope = 'team') {
  return executeMemoryDocumentTool(H.s.db, owner(), 'save_memory', {
    scope,
    file,
    content,
  }) as { baseVersion: string };
}

test('submit creates a dedicated side thread, one edit row and no main-thread message', async () => {
  const record = submitEdit();
  expect(record.status).toBe('working');
  const thread = H.s.db
    .select()
    .from(chiefThread)
    .where(eq(chiefThread.id, chiefMemoryThreadId(H.chiefId)))
    .get();
  expect(thread).toBeDefined();
  const stepRow = editStep(record.id);
  expect(stepRow.buildId).toBe(thread!.id);
  expect(stepRow.prompt).toContain(`memory-edit:${record.id}`);
  expect(stepRow.prompt).toContain(
    'The write criterion in the tool descriptions limits only what you save on your own',
  );
  const mainMessages = H.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, H.threadId))
    .all();
  expect(mainMessages).toHaveLength(0);
  const listed = listChiefThreads(deps(), H.teamId).map((t) => t.id);
  expect(listed).not.toContain(thread!.id);
});

test('a second submit while working is rejected and the same row keeps running', () => {
  const first = submitEdit();
  expect(() => submitEdit('改点别的')).toThrow('already running');
  expect(editStep(first.id).status).toBe('pending');
});

test('memory-edit turns refuse every non-memory tool', () => {
  const prompt = `[wake:wake] provenance=memory-edit:edit-1\nedit`;
  for (const tool of ['notify_user', 'ask_user', 'create_todo', 'run_builds', 'threads']) {
    expect(() => refuseRestrictedTurnTool(H.s.db, prompt, tool)).toThrow(/403|cannot call/);
  }
  for (const tool of ['memory_search', 'memory_write']) {
    expect(() => refuseRestrictedTurnTool(H.s.db, prompt, tool)).not.toThrow();
  }
  for (const retired of ['save_memory', 'update_memory', 'delete_memory', 'memories']) {
    expect(() => refuseRestrictedTurnTool(H.s.db, prompt, retired)).toThrow(/403|cannot call/);
  }
});

test('ordinary thread verbs cannot touch the memory side thread', () => {
  submitEdit();
  const tid = chiefMemoryThreadId(H.chiefId);
  expect(() =>
    submitChiefMessage(deps(), H.teamId, {
      threadId: tid,
      content: 'hi',
      clientMessageId: 'c1',
    }),
  ).toThrow(`chief thread ${tid}`);
  expect(() => retryFailedChiefTurns(deps(), H.teamId, tid)).toThrow(`chief thread ${tid}`);
});

test('committed tool calls write receipts; duplicate call ids replay without rewriting', () => {
  const record = submitEdit();
  saveDoc('notes', 'old content');
  const doc = H.s.db
    .select()
    .from(agentMemory)
    .where(and(eq(agentMemory.title, 'notes'), eq(agentMemory.teamId, H.teamId)))
    .get()!;
  const base = memoryDocumentVersion(doc);
  const first = executeMemoryEditTool(H.s.db, owner(), record.id, 'call-1', 'update_memory', {
    scope: 'team',
    file: 'notes',
    content: 'new content',
    baseVersion: base,
  });
  expect(first.replayed).toBe(false);
  const replay = executeMemoryEditTool(H.s.db, owner(), record.id, 'call-1', 'update_memory', {
    scope: 'team',
    file: 'notes',
    content: 'new content',
    baseVersion: base,
  });
  expect(replay.replayed).toBe(true);
  const receipts = H.s.db
    .select()
    .from(memoryEditReceipt)
    .where(eq(memoryEditReceipt.editId, record.id))
    .all();
  expect(receipts).toHaveLength(1);
  const stored = JSON.parse(receipts[0]!.result) as { before: string; after: string };
  expect(stored.before).toBe('old content');
  expect(stored.after).toBe('new content');
});

test('mutating calls without baseVersion fail 400 and stale versions fail 409', () => {
  const record = submitEdit();
  saveDoc('notes', 'v1');
  expect(() =>
    executeMemoryEditTool(H.s.db, owner(), record.id, 'c1', 'update_memory', {
      scope: 'team',
      file: 'notes',
      content: 'v2',
    }),
  ).toThrow(/400|base/);
  expect(() =>
    executeMemoryEditTool(H.s.db, owner(), record.id, 'c2', 'update_memory', {
      scope: 'team',
      file: 'notes',
      content: 'v2',
      baseVersion: 'bogus',
    }),
  ).toThrow(/409|stale|version/);
  expect(
    H.s.db.select().from(memoryEditReceipt).where(eq(memoryEditReceipt.editId, record.id)).all(),
  ).toHaveLength(0);
});

test('a later failing call keeps earlier committed receipts (partial success)', () => {
  const record = submitEdit();
  saveDoc('a', 'one');
  const docA = H.s.db.select().from(agentMemory).where(eq(agentMemory.title, 'a')).get()!;
  executeMemoryEditTool(H.s.db, owner(), record.id, 'ok-1', 'update_memory', {
    scope: 'team',
    file: 'a',
    content: 'one+',
    baseVersion: memoryDocumentVersion(docA),
  });
  expect(() =>
    executeMemoryEditTool(H.s.db, owner(), record.id, 'bad-1', 'update_memory', {
      scope: 'team',
      file: 'missing',
      content: 'x',
      baseVersion: 'anything',
    }),
  ).toThrow();
  const receipts = H.s.db
    .select()
    .from(memoryEditReceipt)
    .where(eq(memoryEditReceipt.editId, record.id))
    .all();
  expect(receipts.map((r) => r.callId)).toEqual(['ok-1']);
});

function settle(record: { id: string }, outcome: 'success' | 'stopped' | 'failed', reply?: string) {
  const row = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
  if (reply !== undefined) {
    H.s.db
      .insert(chiefMessage)
      .values({
        id: `asst-${nowMs()}`,
        threadId: row.threadId,
        role: 'assistant',
        content: reply,
        createdAt: nowMs(),
      })
      .run();
  }
  settleMemoryEditTurn(H.s.db, editStep(record.id), outcome);
  return H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
}

test('settle maps outcomes to edit statuses, CLARIFY to awaiting_input', () => {
  const done = submitEdit('a');
  expect(settle(done, 'success', 'changed notes').status).toBe('done');

  const clarifying = submitEdit('b');
  settle(clarifying, 'success', `${MEMORY_EDIT_CLARIFY_PREFIX} 哪个文件？`);
  const row = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, clarifying.id)).get()!;
  expect(row.status).toBe('awaiting_input');
  expect(row.reply).toBe('哪个文件？');

  const failed = submitEdit('c');
  expect(settle(failed, 'failed', undefined).status).toBe('failed');
  const stopped = submitEdit('d');
  expect(settle(stopped, 'stopped', undefined).status).toBe('stopped');
});

test('settle reads replies stored as transcript part arrays', () => {
  const record = submitEdit('parts');
  const row = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
  H.s.db
    .insert(chiefMessage)
    .values({
      id: `asst-parts-${nowMs()}`,
      threadId: row.threadId,
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: `${MEMORY_EDIT_CLARIFY_PREFIX} 哪份文件？` },
      ],
      createdAt: nowMs(),
    })
    .run();
  settleMemoryEditTurn(H.s.db, editStep(record.id), 'success');
  const settled = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
  expect(settled.status).toBe('awaiting_input');
  expect(settled.reply).toBe('哪份文件？');
});

test('a stopped turn with committed receipts settles partial, not stopped', () => {
  const record = submitEdit();
  saveDoc('a', 'one');
  const docA = H.s.db.select().from(agentMemory).where(eq(agentMemory.title, 'a')).get()!;
  executeMemoryEditTool(H.s.db, owner(), record.id, 'ok-1', 'update_memory', {
    scope: 'team',
    file: 'a',
    content: 'one+',
    baseVersion: memoryDocumentVersion(docA),
  });
  expect(settle(record, 'stopped').status).toBe('partial');
});

test('a stale turn finishing after a new attempt cannot overwrite it', () => {
  const record = submitEdit();
  const staleStep = editStep(record.id);
  const editRow = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'clarify-1',
      threadId: editRow.threadId,
      role: 'assistant',
      content: `${MEMORY_EDIT_CLARIFY_PREFIX} 改哪个？`,
      createdAt: nowMs(),
    })
    .run();
  settleMemoryEditTurn(H.s.db, staleStep, 'success');
  const continued = submitMemoryEdit(deps(), H.teamId, {
    text: '就改 notes',
    editId: record.id,
  });
  expect(continued.attempt).toBe(2);
  settleMemoryEditTurn(H.s.db, staleStep, 'failed', 'timeout');
  const row = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
  expect(row.status).toBe('working');
  expect(row.attempt).toBe(2);
});

test('continuing an awaiting edit reuses the same id with attempt+1', () => {
  const record = submitEdit();
  settleMemoryEditTurn(H.s.db, editStep(record.id), 'success');
  H.s.db
    .update(memoryEdit)
    .set({ status: 'awaiting_input' })
    .where(eq(memoryEdit.id, record.id))
    .run();
  const continued = submitMemoryEdit(deps(), H.teamId, {
    text: '就改 notes',
    editId: record.id,
  });
  expect(continued.id).toBe(record.id);
  expect(continued.attempt).toBe(2);
  expect(continued.status).toBe('working');
});

test('stop marks a pending step stopped and reports stopped with zero writes', () => {
  const record = submitEdit();
  const stopped = stopMemoryEdit(deps(), H.teamId, record.id);
  expect(stopped.status).toBe('stopped');
});

test('REST round-trip: post, get current, stop', async () => {
  const created = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/memory-edits`, {
    text: '把 notes 里的端口改成 8080',
  });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { id: string; status: string };
  expect(body.status).toBe('working');
  const current = await req(H.s.app, 'GET', `/api/teams/${H.teamId}/memory-edits/current`);
  const cur = (await current.json()) as { id: string } | null;
  expect(cur?.id).toBe(body.id);
  const stopped = await req(
    H.s.app,
    'POST',
    `/api/teams/${H.teamId}/memory-edits/${body.id}/stop`,
    {},
  );
  expect(stopped.status).toBe(200);
  expect(((await stopped.json()) as { status: string }).status).toBe('stopped');
  const again = await req(
    H.s.app,
    'POST',
    `/api/teams/${H.teamId}/memory-edits/${body.id}/stop`,
    {},
  );
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ reason: 'nothing-to-stop' });
});

test('a stop aimed at an earlier attempt names that reason', async () => {
  const record = submitEdit();
  const refused = await req(
    H.s.app,
    'POST',
    `/api/teams/${H.teamId}/memory-edits/${record.id}/stop`,
    { attempt: record.attempt + 1 },
  );
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ reason: 'memory-edit-moved' });
});

test('continuing an awaiting project memory edit after archiving the project fails 409 upfront', async () => {
  const created = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/projects`, {
    name: 'archived-mem-proj',
  });
  expect(created.status).toBe(201);
  const { id: projectId } = (await created.json()) as { id: string };

  const record = submitMemoryEdit(deps(), H.teamId, {
    text: '把部署口令改成 rotate-9',
    projectId,
  });
  settle(record, 'success', `${MEMORY_EDIT_CLARIFY_PREFIX} 哪个文件？`);

  H.s.db.update(project).set({ archivedAt: nowMs() }).where(eq(project.id, projectId)).run();

  expect(() =>
    submitMemoryEdit(deps(), H.teamId, {
      text: '就改 notes',
      editId: record.id,
      attempt: record.attempt,
    }),
  ).toThrow(/archived/);

  const row = H.s.db.select().from(memoryEdit).where(eq(memoryEdit.id, record.id)).get()!;
  expect(row.status).toBe('awaiting_input');
  expect(row.attempt).toBe(1);
});
