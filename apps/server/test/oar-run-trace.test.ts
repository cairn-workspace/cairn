import { join } from 'node:path';
import { ASK_USER_QUESTION_KIND, CHIEF_TURN_ERROR_KIND, runTraceSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  machine,
  project,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { oarFailureReasonOf } from '../src/services/oar/oar-stream-tail-cache.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { resolveRunTarget } from '../src/services/oar/run-target.js';
import { listRuns, readRunTrace } from '../src/services/oar/run-trace.js';
import { bootServer } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function world() {
  const db = openMemoryDb();
  const seeded = seed(db);
  const dir = makeTestTempDir('oar-run-trace-');
  dirs.push(dir);
  const streamsDir = join(dir, 'streams');
  const store = new OarStreamStore({ db, streamsDir });
  db.insert(project)
    .values({
      id: 'project-1',
      teamId: seeded.team.id,
      name: 'Demo',
      instructions: 'Always run tests.',
    })
    .run();
  return {
    db,
    teamId: seeded.team.id,
    userId: seeded.user.id,
    store,
    streamsDir,
    secretBox: createEphemeralSecretBox(),
  };
}

type World = ReturnType<typeof world>;

function thread(db: ReturnType<typeof openMemoryDb>, teamId: string, userId: string): string {
  const id = 'chief-thread-1';
  db.insert(chiefThread)
    .values({
      id,
      chiefId: 'chief-1',
      userId,
      teamId,
      title: '帮 demo 修一个 bug',
      createdAt: 500,
      updatedAt: 900,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: 500,
    })
    .run();
  return id;
}

function task(
  db: ReturnType<typeof openMemoryDb>,
  teamId: string,
  input: {
    id: string;
    title: string;
    spec: string;
    latestBuildId: string | null;
    sourceRef?: string | null;
    sourceBuildId?: string | null;
    seqNum?: number;
  },
): void {
  db.insert(todo)
    .values({
      id: input.id,
      teamId,
      projectId: 'project-1',
      title: input.title,
      spec: input.spec,
      phase: 'building',
      phaseAt: 700,
      seqNum: input.seqNum ?? 1,
      latestBuildId: input.latestBuildId,
      sourceRef: input.sourceRef ?? null,
      sourceBuildId: input.sourceBuildId ?? null,
    })
    .run();
}

async function workerSession(world: World, createdAt: number): Promise<string> {
  const row = await world.store.createSession({
    teamId: world.teamId,
    kind: 'worker',
    runtime: 'antigravity',
  });
  world.db
    .update(sessionTable)
    .set({ createdAt, updatedAt: createdAt })
    .where(eq(sessionTable.id, row.id))
    .run();
  return row.id;
}

type Part = {
  kind:
    | 'user'
    | 'assistant'
    | 'thinking'
    | 'tool'
    | 'usage'
    | 'question'
    | 'approval'
    | 'error'
    | 'lifecycle'
    | 'raw';
  payload: Record<string, unknown>;
  at?: number;
};

async function append(
  store: OarStreamStore,
  sessionId: string,
  parts: Part[],
  runEpoch = 1,
): Promise<void> {
  await store.append({
    sessionId,
    runEpoch,
    records: parts.map((part, index) => ({
      oarSeq: index,
      at: part.at ?? 1_000 + index,
      kind: part.kind,
      payload: part.payload,
    })),
  });
}

describe('resolveRunTarget', () => {
  test('resolves a worker session by id and a todo by its linked OAR session', async () => {
    const w = world();
    const sessionId = await workerSession(w, 1_000);
    task(w.db, w.teamId, {
      id: 'todo-1',
      title: 'Fix bug',
      spec: 'Fix the bug',
      latestBuildId: sessionId,
    });

    const direct = resolveRunTarget(w.db, w.teamId, sessionId);
    expect(direct.kind).toBe('session');
    if (direct.kind !== 'session') return;
    expect(direct.session.id).toBe(sessionId);
    expect(direct.build.id).toBe(sessionId);

    const viaTodo = resolveRunTarget(w.db, w.teamId, 'todo-1');
    expect(viaTodo.kind).toBe('session');
    if (viaTodo.kind !== 'session') return;
    expect(viaTodo.session.id).toBe(sessionId);
  });

  test('rejects a session from another team', async () => {
    const w = world();
    const sessionId = await workerSession(w, 1_000);
    expect(() => resolveRunTarget(w.db, 'foreign-team', sessionId)).toThrow('run ');
  });

  test('keeps the coordinator thread target for a thread id', () => {
    const w = world();
    const threadId = thread(w.db, w.teamId, w.userId);
    const target = resolveRunTarget(w.db, w.teamId, threadId);
    expect(target.kind).toBe('thread');
  });
});

describe('readRunTrace on an OAR worker session', () => {
  test('maps prompts, thinking, tools, questions, approvals, usage, lifecycle, raw records and links', async () => {
    const w = world();
    const stream = await workerSession(w, 1_000);
    const threadId = thread(w.db, w.teamId, w.userId);
    task(w.db, w.teamId, {
      id: 'todo-1',
      title: 'Fix bug',
      spec: 'Fix the bug',
      latestBuildId: stream,
      sourceRef: `chief:${threadId.slice('chief-'.length)}`,
    });
    w.store.writeSessionMetadata(stream, {
      prompt: 'Fix the bug',
      projectId: 'project-1',
      appendSystemPrompt: {
        present: true,
        chars: 42,
        sha256: 'a'.repeat(64),
        memoryIds: ['memory-1'],
        memoriesOmitted: 2,
      },
      projectInstructions: {
        source: 'project.instructions',
        present: true,
        chars: 'Always run tests.'.length,
        name: 'Demo',
      },
    });
    await append(w.store, stream, [
      { kind: 'lifecycle', payload: { event: 'opened' } },
      { kind: 'user', payload: { control: 'prompt', input: 'Fix the bug' } },
      { kind: 'lifecycle', payload: { event: 'model', model: 'claude-sonnet-4' } },
      { kind: 'thinking', payload: { content: { kind: 'text', text: 'Let me look' } } },
      { kind: 'assistant', payload: { text: 'I will ' } },
      { kind: 'assistant', payload: { text: 'fix it.' } },
      {
        kind: 'tool',
        payload: { stage: 'started', callId: 'call-1', tool: 'shell', input: { command: 'ls' } },
      },
      {
        kind: 'tool',
        payload: {
          stage: 'ended',
          callId: 'call-1',
          result: 'ok',
          content: [{ type: 'text', text: 'file.txt' }],
          exitCode: 0,
        },
      },
      {
        kind: 'tool',
        payload: { stage: 'started', callId: 'call-2', name: 'bash', input: 'false' },
      },
      {
        kind: 'tool',
        payload: {
          stage: 'ended',
          callId: 'call-2',
          result: 'failed',
          exitCode: 1,
          content: [{ type: 'text', text: 'boom' }],
        },
      },
      { kind: 'usage', payload: { usage: { context: { tokens: 1_234, contextWindow: 200_000 } } } },
      {
        kind: 'usage',
        payload: {
          usage: {
            tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10 },
            context: { tokens: 5_000, contextWindow: 200_000 },
          },
          model: 'claude-sonnet-4',
        },
      },
      { kind: 'question', payload: { requestId: 'q1', questions: [{ question: 'Which file?' }] } },
      { kind: 'approval', payload: { requestId: 'a1', action: 'apply_patch', decision: 'allow' } },
      { kind: 'raw', payload: { frameType: 'vendor/unknown', native: { opaque: true } } },
      {
        kind: 'error',
        payload: { event: 'turn_ended', outcome: 'failed', failure: 'rate_limit', reason: 'retry' },
      },
      { kind: 'lifecycle', payload: { event: 'turn_ended', outcome: 'completed' } },
      { kind: 'lifecycle', payload: { event: 'disposed', state: 'done' } },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'completed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(() => runTraceSchema.parse(trace)).not.toThrow();
    expect(trace).toMatchObject({
      kind: 'task',
      id: stream,
      threadId,
      todoId: 'todo-1',
      title: '#1 Fix bug',
      status: 'done',
      failure: null,
      runEpoch: 1,
    });
    expect(trace.finishedAt).toBeGreaterThanOrEqual(1_000);
    expect(trace.models).toContain('claude-sonnet-4');
    expect(trace.usage).toEqual({
      input: 40,
      output: 20,
      cacheRead: 50,
      cacheWrite: 10,
      contextTokens: 5_000,
      contextWindow: 200_000,
    });
    expect(trace.promptMeta).toMatchObject({
      promptSource: 'stream',
      promptChars: 'Fix the bug'.length,
      runEpoch: 1,
      recordCount: 18,
      appendSystemPrompt: { present: true, chars: 42, memoryIds: ['memory-1'], memoriesOmitted: 2 },
      projectInstructions: { source: 'project.instructions', present: true, chars: 17 },
    });
    expect(trace.promptMeta?.promptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(trace.promptMeta?.toolNames).toEqual(['bash', 'shell']);
    expect(trace.promptMeta?.toolCount).toBe(2);

    const kinds = trace.items.map((item) => item.kind);
    expect(kinds).toContain('prompt');
    expect(kinds).toContain('thinking');
    expect(kinds).toContain('reply');
    expect(kinds).toContain('error');
    expect(kinds.filter((kind) => kind === 'note')).toHaveLength(3);
    expect(kinds.filter((kind) => kind === 'tool')).toHaveLength(2);

    const notes = trace.items.filter((item) => item.kind === 'note');
    expect(notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ noteKind: 'question', requestId: 'q1' }),
        expect.objectContaining({ noteKind: 'approval', requestId: 'a1', decision: 'allow' }),
      ]),
    );

    const reply = trace.items.find((item) => item.kind === 'reply');
    expect(reply).toMatchObject({ text: 'I will fix it.' });
    const thinking = trace.items.find((item) => item.kind === 'thinking');
    expect(thinking).toMatchObject({ text: 'Let me look' });
    const [firstTool, secondTool] = trace.items.filter(
      (item): item is Extract<(typeof trace.items)[number], { kind: 'tool' }> =>
        item.kind === 'tool',
    );
    expect(firstTool).toMatchObject({
      name: 'shell',
      arguments: { command: 'ls' },
      isError: false,
    });
    expect(firstTool?.result).toEqual([{ type: 'text', text: 'file.txt' }]);
    expect(firstTool?.endedAt).toBeGreaterThan(firstTool?.at ?? 0);
    expect(secondTool).toMatchObject({ name: 'bash', isError: true });
    expect(secondTool?.result).toEqual([{ type: 'text', text: 'boom' }]);

    expect(trace.linkedRuns).toEqual([
      expect.objectContaining({
        kind: 'coordinator',
        id: threadId,
        relation: 'parent',
        threadId,
      }),
    ]);
  });

  test('shows an input Cairn injected as a system note, not as the owner', async () => {
    const w = world();
    const stream = await workerSession(w, 2_000);
    const steer = '[Workspace boundary violation] Stop accessing external checkouts.';
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Run it' } },
      {
        kind: 'user',
        payload: {
          control: 'steer',
          input: steer,
          origin: { kind: 'automation', source: 'worktree-boundary' },
        },
      },
      {
        kind: 'user',
        payload: { control: 'steer', input: 'Use staging.', origin: { kind: 'user' } },
      },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'completed' });

    const trace = readRunTrace(w.db, w.teamId, stream, true, { streamsDir: w.streamsDir });
    expect(trace.items.map((item) => item.kind)).toEqual(['prompt', 'note', 'user']);
    expect(trace.items[1]).toMatchObject({
      kind: 'note',
      noteKind: 'system',
      systemSource: 'worktree-boundary',
      text: steer,
    });
  });

  test('shows each input once, so a runtime echo or its copy of 合并 never reads as the owner', async () => {
    const w = world();
    const stream = await workerSession(w, 2_000);
    const steer = '[Workspace boundary violation] Stop accessing external checkouts.';
    const ship = 'Ship the changes on branch cairn/task-x into main.';
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Run it' } },
      { kind: 'user', payload: { event: 'user_message', input: 'Run it' } },
      {
        kind: 'user',
        payload: {
          control: 'queue',
          input: steer,
          origin: { kind: 'automation', source: 'worktree-boundary' },
        },
      },
      { kind: 'user', payload: { event: 'user_message', input: steer } },
      { kind: 'user', payload: { clientMessageId: 'ship-s1', text: ship } },
      { kind: 'user', payload: { control: 'prompt', input: ship } },
      { kind: 'user', payload: { event: 'user_message', input: ship } },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'completed' });

    const trace = readRunTrace(w.db, w.teamId, stream, true, { streamsDir: w.streamsDir });
    expect(
      trace.items.map((item) => [item.kind, item.kind === 'note' ? item.systemSource : null]),
    ).toEqual([
      ['prompt', null],
      ['note', 'worktree-boundary'],
      ['note', 'ship'],
    ]);
  });

  test('caps tool values in preview but returns them in full, and redacts secrets', async () => {
    const w = world();
    const stream = await workerSession(w, 2_000);
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
    const result = `${secret} ${'x'.repeat(5_000)}`;
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Run it' } },
      { kind: 'tool', payload: { stage: 'started', callId: 'call-1', name: 'bash', input: 'cat' } },
      { kind: 'tool', payload: { stage: 'ended', callId: 'call-1', output: result } },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'completed' });

    const preview = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    const previewTool = preview.items.find((item) => item.kind === 'tool');
    expect(previewTool).toMatchObject({ truncated: true });
    expect(String(previewTool?.kind === 'tool' ? previewTool.result : '')).toHaveLength(4_000);
    expect(JSON.stringify(preview)).not.toContain(secret);

    const full = readRunTrace(w.db, w.teamId, stream, true, { streamsDir: w.streamsDir });
    const fullTool = full.items.find((item) => item.kind === 'tool');
    expect(fullTool).toMatchObject({ truncated: false });
    const fullResult = String(fullTool?.kind === 'tool' ? fullTool.result : '');
    expect(fullResult.startsWith('[REDACTED] ')).toBe(true);
    expect(fullResult.length).toBeGreaterThan(5_000);
    expect(JSON.stringify(full)).not.toContain(secret);
  });

  test('handles a missing JSONL without crashing and keeps DB status and prompt facts', async () => {
    const w = world();
    const stream = await workerSession(w, 3_000);
    task(w.db, w.teamId, {
      id: 'todo-offline',
      title: 'Offline task',
      spec: 'Fix it offline',
      latestBuildId: stream,
    });
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.status).toBe('failed');
    expect(trace.failure?.text).toBe('runtime_exited: session failed');
    expect(trace.promptMeta).toMatchObject({ promptSource: 'todo', promptChars: 14 });
    expect(trace.items).toEqual([
      expect.objectContaining({ kind: 'prompt', text: 'Fix it offline' }),
      expect.objectContaining({ kind: 'error', text: 'runtime_exited: session failed' }),
    ]);
    expect(trace.threadId).toBeNull();
    expect(trace.todoId).toBe('todo-offline');
  });

  test('classifies a failed session with a quota error as quota', async () => {
    const w = world();
    const stream = await workerSession(w, 4_000);
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Do it' } },
      {
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'rate_limited',
          reason: 'quota exhausted for this model',
        },
      },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.status).toBe('quota');
    expect(trace.failure?.text).toContain('quota');
  });
});

describe('owner-stopped worker sessions', () => {
  async function ownerStoppedSession(w: World): Promise<string> {
    const stream = await workerSession(w, 5_000);
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Fix it' } },
      {
        kind: 'thinking',
        payload: { frameType: 'agent_thought_chunk', content: { kind: 'text', text: 'reading' } },
      },
      { kind: 'lifecycle', payload: { event: 'turn_aborted', reason: 'owner_abort' } },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });
    return stream;
  }

  test('a session the owner stopped is a stopped run, not a failure', async () => {
    const w = world();
    const stream = await ownerStoppedSession(w);

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.status).toBe('stopped');
    expect(trace.failure).toBeNull();
    expect(trace.items.some((item) => item.kind === 'error')).toBe(false);
  });

  test('the run list reports the owner-stopped session as stopped', async () => {
    const w = world();
    const stream = await ownerStoppedSession(w);

    const page = listRuns(
      w.db,
      w.teamId,
      { limit: 20, problems: false },
      { streamsDir: w.streamsDir },
    );
    expect(page.runs.find((run) => run.id === stream)?.status).toBe('stopped');
  });

  test('a failed session without the owner-stop record stays failed', async () => {
    const w = world();
    const stream = await workerSession(w, 6_000);
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Do it' } },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.status).toBe('failed');
  });
});

describe('stalled worker sessions', () => {
  test('surfaces session_stalled instead of generic runtime_exited when no error record was written', async () => {
    const w = world();
    const stream = await workerSession(w, 7_000);
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Fix stalled worker' } },
      {
        kind: 'lifecycle',
        payload: {
          event: 'session_stalled',
          sinceSeq: 1,
          silentForMs: 120_000,
          lastRecordKind: 'thinking',
        },
      },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.status).toBe('failed');
    expect(trace.failure?.text).toBe(
      'session_stalled: session stalled after 120s of silence (last record: thinking)',
    );
    expect(trace.items).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        text: 'session_stalled: session stalled after 120s of silence (last record: thinking)',
      }),
    );

    const tailReason = oarFailureReasonOf(w.store.readAll(stream));
    expect(tailReason).toBe('session stalled after 120s of silence (last record: thinking)');
  });

  test('keeps an explicit error record ahead of an earlier session_stalled event', async () => {
    const w = world();
    const stream = await workerSession(w, 8_000);
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Run with error after stall' } },
      {
        kind: 'lifecycle',
        payload: { event: 'session_stalled', sinceSeq: 1, silentForMs: 120_000 },
      },
      {
        kind: 'error',
        payload: { failure: 'provider', reason: 'upstream 502 bad gateway' },
      },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.failure?.text).toBe('provider: upstream 502 bad gateway');
    expect(oarFailureReasonOf(w.store.readAll(stream))).toBe('upstream 502 bad gateway');
  });

  test('clears a recovered stall once the turn completes so a later unattributed failure is not mislabelled', async () => {
    const w = world();
    const stream = await workerSession(w, 9_000);
    await append(w.store, stream, [
      { kind: 'user', payload: { control: 'prompt', input: 'Turn 1' } },
      {
        kind: 'lifecycle',
        payload: { event: 'session_stalled', sinceSeq: 1, silentForMs: 120_000 },
      },
      { kind: 'lifecycle', payload: { event: 'turn_ended', outcome: 'completed' } },
      { kind: 'user', payload: { control: 'prompt', input: 'Turn 2' } },
    ]);
    await w.store.updateSessionStatus({ sessionId: stream, status: 'failed' });

    const trace = readRunTrace(w.db, w.teamId, stream, false, { streamsDir: w.streamsDir });
    expect(trace.failure?.text).toBe('runtime_exited: session failed');
    expect(oarFailureReasonOf(w.store.readAll(stream))).toBeNull();
  });
});

describe('readRunTrace on a Coordinator thread', () => {
  test('reads chiefMessage layers and links spawned OAR workers', async () => {
    const w = world();
    const threadId = thread(w.db, w.teamId, w.userId);
    const worker = await workerSession(w, 1_200);
    task(w.db, w.teamId, {
      id: 'todo-worker',
      title: 'Worker task',
      spec: 'Do the work',
      latestBuildId: worker,
      sourceRef: `chief:${threadId.slice('chief-'.length)}`,
      seqNum: 7,
    });
    w.db
      .insert(chiefMessage)
      .values([
        { id: 'cm-user', threadId, role: 'user', content: 'Please fix it', createdAt: 1_000 },
        {
          id: 'cm-assistant',
          threadId,
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Plan first' },
            { type: 'text', text: 'On it.' },
          ],
          createdAt: 1_100,
        },
        {
          id: 'cm-tool',
          threadId,
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: {
              name: 'dispatch_task',
              arguments: { title: 'Worker task', prompt: 'Do the work' },
              result: JSON.stringify({ id: 'todo-worker', workerSessionId: worker }),
              startedAt: 1_150,
              endedAt: 1_180,
            },
          },
          createdAt: 1_150,
        },
        {
          id: 'cm-question',
          threadId,
          role: 'assistant',
          content: {
            kind: ASK_USER_QUESTION_KIND,
            requestId: 'q-1',
            status: 'pending',
            questions: [{ header: 'Pick', question: 'Which file?', options: [] }],
            answers: null,
          },
          createdAt: 1_200,
        },
      ])
      .run();
    w.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'turn-1',
        threadId,
        model: 'claude-sonnet-4',
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 1,
        contextTokens: 1_234,
        contextWindow: 200_000,
        createdAt: 1_000,
        firstReportAt: 0,
      })
      .run();

    const trace = readRunTrace(w.db, w.teamId, threadId, false, { streamsDir: w.streamsDir });
    expect(() => runTraceSchema.parse(trace)).not.toThrow();
    expect(trace).toMatchObject({
      kind: 'coordinator',
      id: threadId,
      threadId,
      title: '帮 demo 修一个 bug',
      status: 'done',
      todoId: null,
    });
    expect(trace.models).toEqual(['claude-sonnet-4']);
    expect(trace.usage).toEqual({
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      contextTokens: 1_234,
      contextWindow: 200_000,
    });
    expect(trace.promptMeta).toMatchObject({ promptSource: 'thread', recordCount: 4 });
    expect(trace.items.map((item) => item.kind)).toEqual(
      expect.arrayContaining(['prompt', 'thinking', 'reply', 'tool', 'note']),
    );
    const question = trace.items.find((item) => item.kind === 'note');
    expect(question).toMatchObject({ noteKind: 'question', text: 'Which file?' });
    const tool = trace.items.find((item) => item.kind === 'tool');
    expect(tool).toMatchObject({ name: 'dispatch_task', isError: false });
    expect(trace.linkedRuns).toEqual([
      expect.objectContaining({
        kind: 'task',
        id: worker,
        relation: 'spawned',
        todoId: 'todo-worker',
        threadId,
        title: '#7 Worker task',
      }),
    ]);
  });

  test('reports a trailing Coordinator error as failed and hides side threads', async () => {
    const w = world();
    const threadId = thread(w.db, w.teamId, w.userId);
    w.db
      .insert(chiefMessage)
      .values([
        { id: 'cm-user', threadId, role: 'user', content: 'Do it', createdAt: 1_000 },
        {
          id: `chief-err-${threadId}`,
          threadId,
          role: 'system',
          content: { kind: CHIEF_TURN_ERROR_KIND, message: 'model quota exhausted' },
          createdAt: 1_100,
        },
      ])
      .run();
    const trace = readRunTrace(w.db, w.teamId, threadId, false, { streamsDir: w.streamsDir });
    expect(trace.status).toBe('quota');
    expect(trace.failure?.text).toContain('quota');

    const problems = listRuns(
      w.db,
      w.teamId,
      { limit: 20, problems: true },
      {
        streamsDir: w.streamsDir,
      },
    );
    expect(problems.runs.map((run) => run.id)).toContain(threadId);

    const side = 'chief-memory-1';
    w.db
      .insert(chiefThread)
      .values({
        id: side,
        chiefId: 'chief-1',
        userId: w.userId,
        teamId: w.teamId,
        title: 'memory',
        createdAt: 500,
        updatedAt: 900,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: 500,
      })
      .run();
    expect(() => readRunTrace(w.db, w.teamId, side, false)).toThrow('run chief-memory-1');
  });
});

describe('dispatch metadata', () => {
  test('records the prompt, appendSystemPrompt and project instructions next to the session', async () => {
    const w = world();
    w.db
      .insert(machine)
      .values(readyMachine({ id: 'machine-1', teamId: w.teamId, name: 'Runner', online: true }))
      .run();
    const sent: unknown[] = [];
    const response = await dispatchOarWorker(
      {
        db: w.db,
        machineHub: {
          isConnected: () => true,
          sendToMachine: (_machineId, event) => {
            sent.push(event);
            return true;
          },
        },
        store: w.store,
        teamId: w.teamId,
        secretBox: w.secretBox,
      },
      {
        prompt: 'Fix the bug',
        clientMessageId: 'client-1',
        projectId: 'project-1',
      },
    );

    const metadata = w.store.readSessionMetadata(response.workerSessionId);
    expect(metadata).toMatchObject({
      prompt: 'Fix the bug',
      projectId: 'project-1',
      appendSystemPrompt: {
        present: true,
        memoryIds: [],
        memoriesOmitted: 0,
      },
      projectInstructions: {
        source: 'project.instructions',
        present: true,
        chars: 'Always run tests.'.length,
        name: 'Demo',
      },
    });
    expect('cwd' in (metadata ?? {})).toBe(false);
    expect(metadata?.appendSystemPrompt?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(metadata?.appendSystemPrompt?.chars).toBeGreaterThan(0);
    const event = sent[0] as { appendSystemPrompt?: string };
    expect(event.appendSystemPrompt).toContain('Always run tests.');
  });
});

describe('listRuns on OAR sessions', () => {
  test('lists worker session rows with accurate status, duration, tool count, source and thread', async () => {
    const w = world();
    const threadId = thread(w.db, w.teamId, w.userId);
    const worker = await workerSession(w, 1_000);
    task(w.db, w.teamId, {
      id: 'todo-1',
      title: 'Fix bug',
      spec: 'Fix the bug',
      latestBuildId: worker,
      sourceRef: `chief:${threadId.slice('chief-'.length)}`,
    });
    await append(w.store, worker, [
      { kind: 'user', payload: { control: 'prompt', input: 'Fix the bug' } },
      { kind: 'tool', payload: { stage: 'started', callId: 'call-1', name: 'shell', input: 'ls' } },
      { kind: 'tool', payload: { stage: 'ended', callId: 'call-1', result: 'ok', output: 'ok' } },
    ]);
    await w.store.updateSessionStatus({ sessionId: worker, status: 'completed' });

    const page = listRuns(
      w.db,
      w.teamId,
      { limit: 20, problems: false },
      {
        streamsDir: w.streamsDir,
      },
    );
    const row = page.runs.find((run) => run.id === worker);
    expect(row).toMatchObject({
      kind: 'task',
      threadId,
      status: 'done',
      firstLine: 'Fix bug',
      source: 'Demo',
      toolCount: 1,
      models: [],
      woke: false,
    });
    expect(row?.durationMs).toBeGreaterThanOrEqual(0);
    expect(page.runs.some((run) => run.id === threadId && run.kind === 'coordinator')).toBe(true);
  });

  test('filters by thread, todo and problems, and paginates with a cursor', async () => {
    const w = world();
    const threadId = thread(w.db, w.teamId, w.userId);
    const linked = await workerSession(w, 1_000);
    const orphan = await workerSession(w, 2_000);
    task(w.db, w.teamId, {
      id: 'todo-linked',
      title: 'Linked',
      spec: 'Linked work',
      latestBuildId: linked,
      sourceRef: `chief:${threadId.slice('chief-'.length)}`,
    });
    task(w.db, w.teamId, {
      id: 'todo-orphan',
      title: 'Orphan',
      spec: 'Orphan work',
      latestBuildId: orphan,
    });
    await w.store.updateSessionStatus({ sessionId: orphan, status: 'failed' });
    w.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'turn-1',
        threadId,
        model: 'claude-sonnet-4',
        createdAt: 500,
        firstReportAt: 0,
      })
      .run();

    const byThread = listRuns(
      w.db,
      w.teamId,
      { thread: threadId, limit: 20, problems: false },
      {
        streamsDir: w.streamsDir,
      },
    );
    expect(byThread.runs.map((run) => run.id).sort()).toEqual([threadId, linked].sort());

    const byTodo = listRuns(
      w.db,
      w.teamId,
      { todo: 'todo-linked', limit: 20, problems: false },
      {
        streamsDir: w.streamsDir,
      },
    );
    expect(byTodo.runs.map((run) => run.id)).toEqual([linked]);

    const problems = listRuns(
      w.db,
      w.teamId,
      { limit: 20, problems: true },
      {
        streamsDir: w.streamsDir,
      },
    );
    expect(problems.runs.map((run) => run.id)).toEqual([orphan]);
    expect(problems.problemCounts).toBeUndefined();

    const first = listRuns(
      w.db,
      w.teamId,
      { limit: 2, problems: false, includeCounts: true },
      { streamsDir: w.streamsDir },
    );
    expect(first.runs).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    expect(first.problemCounts).toEqual([]);
    const second = listRuns(
      w.db,
      w.teamId,
      { limit: 2, problems: false, before: first.nextCursor ?? undefined },
      { streamsDir: w.streamsDir },
    );
    expect(second.runs.map((run) => run.id)).not.toContain(first.runs[0]?.id);
    expect(second.runs.map((run) => run.id)).not.toContain(first.runs[1]?.id);
    expect(second.runs.map((run) => run.id)).toContain(threadId);
  });
});

describe('run routes', () => {
  test('pass the server streams directory into trace reads and run lists', async () => {
    const s = bootServer({ authToken: 'owner-token-oar-run-trace' });
    const streamsDir = join(s.homeDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    s.db
      .insert(project)
      .values({ id: 'route-project', teamId: s.team.id, name: 'Route demo' })
      .run();
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
    });
    s.db
      .insert(todo)
      .values({
        id: 'route-todo',
        teamId: s.team.id,
        projectId: 'route-project',
        title: 'Route task',
        spec: 'Route prompt',
        phase: 'building',
        phaseAt: 1_000,
        seqNum: 1,
        latestBuildId: created.id,
      })
      .run();
    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: 1_001, kind: 'user', payload: { control: 'prompt', input: 'Route' } },
      ],
    });
    await store.updateSessionStatus({ sessionId: created.id, status: 'completed' });

    const headers = { authorization: 'Bearer owner-token-oar-run-trace' };
    const traceResponse = await s.app.request(`/api/teams/${s.team.id}/runs/${created.id}`, {
      headers,
    });
    expect(traceResponse.status).toBe(200);
    const trace = (await traceResponse.json()) as { id: string; kind: string; items: unknown[] };
    expect(trace).toMatchObject({ id: created.id, kind: 'task' });
    expect(trace.items).toContainEqual(expect.objectContaining({ kind: 'prompt', text: 'Route' }));

    const listResponse = await s.app.request(`/api/teams/${s.team.id}/runs?todo=route-todo`, {
      headers,
    });
    expect(listResponse.status).toBe(200);
    const page = (await listResponse.json()) as {
      runs: Array<{ id: string; status: string; toolCount: number }>;
    };
    expect(page.runs).toEqual([
      expect.objectContaining({ id: created.id, status: 'done', toolCount: 0 }),
    ]);
  });
});
