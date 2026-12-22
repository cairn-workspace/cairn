import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitReceiptStreamPayload } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
  workPolicy,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { oarApprovalCardId } from '../src/services/oar/oar-control-plane-hooks.js';
import {
  deterministicHandoffBrief,
  HANDOFF_BRIEF_MAX_CHARS,
  type HandoffFacts,
} from '../src/services/oar/oar-session-handoff.js';
import { readOarStreamFileRecords } from '../src/services/oar/oar-stream-file-io.js';
import * as quotaWaitService from '../src/services/providers/quota-wait.js';
import { quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-gate3';
const SECRET = ['sk', 'test', '8f9a2c1b8d7e6f5a4b3c2d1e'].join('-');
const RATE_LIMIT_REASON = 'usage limit reached; retry after 1 second';

const disposables: Array<() => void> = [];
const workspaceDirs: string[] = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of workspaceDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

/** A real git workspace so handoff can prove the worktree stays untouched. */
function makeGitWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oar-gate3-workspace-'));
  workspaceDirs.push(dir);
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  git(['init']);
  git(['config', 'user.email', 'gate3@example.test']);
  git(['config', 'user.name', 'Gate 3']);
  writeFileSync(join(dir, 'notes.md'), 'first line\n');
  git(['add', 'notes.md']);
  git(['commit', '-m', 'seed']);
  writeFileSync(join(dir, 'notes.md'), 'first line\nsecond line\n');
  return dir;
}

function workspaceEntries(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
}

async function dispatchWorker(s: TestServer, machineId: string, cwd: string, projectId?: string) {
  const response = await s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: ownerHeaders(),
    body: JSON.stringify({
      machineId,
      prompt: 'Ship the export fix',
      cwd,
      clientMessageId: 'dispatch-gate3',
      ...(projectId !== undefined ? { projectId } : {}),
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    workerSessionId: string;
    session: { id: string; machineId: string | null; runEpoch: number };
  };
  return body;
}

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
  records: Array<Record<string, unknown>>,
) {
  const response = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, records }),
  });
  expect(response.status).toBe(200);
  return response;
}

function sessionRow(s: TestServer, sessionId: string) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
}

function machineEvents(s: TestServer, machineId: string): unknown[] {
  const events: unknown[] = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (event) => events.push(event));
  return events;
}

function eventsOfKind(events: unknown[], kind: string): Array<Record<string, unknown>> {
  return events.filter((event) => (event as { type?: unknown }).type === kind) as Array<
    Record<string, unknown>
  >;
}

/** Team-level subscriptions mirror every machine-directed send; pick the handoff dispatch by its clientMessageId. */
function handoffDispatches(events: unknown[], sessionId: string): Array<Record<string, unknown>> {
  return eventsOfKind(events, 'oar.worker').filter(
    (event) => event.clientMessageId === `oar-handoff-${sessionId}-2`,
  );
}

async function markStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  status: string,
  runtimeSessionId?: string,
) {
  const runEpoch =
    s.db
      .select({ runEpoch: sessionTable.runEpoch })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()?.runEpoch ?? 1;
  const response = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      sessionId,
      runEpoch,
      status,
      ...(runtimeSessionId !== undefined ? { runtimeSessionId } : {}),
    }),
  });
  expect(response.status).toBe(200);
  return response;
}

async function answerCard(
  s: TestServer,
  threadId: string,
  requestId: string,
  answers: Array<Record<string, unknown>>,
) {
  return s.app.request(
    `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/${requestId}/answer`,
    { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({ answers }) },
  );
}

async function parkRateLimited(
  s: TestServer,
  token: string,
  sessionId: string,
  receipt?: Record<string, unknown>,
): Promise<void> {
  await appendRecords(s, token, sessionId, 1, [
    {
      oarSeq: 0,
      at: 1,
      kind: 'user',
      payload: { text: `Run the export with key ${SECRET}` },
    },
    {
      oarSeq: 1,
      at: 2,
      kind: 'assistant',
      payload: { text: 'Export written to out/report.csv' },
    },
    {
      oarSeq: 2,
      at: 3,
      kind: 'error',
      payload: {
        event: 'turn_ended',
        outcome: 'failed',
        failure: 'quota',
        reason: RATE_LIMIT_REASON,
        retryAfterMs: 1_000,
      },
    },
    ...(receipt === undefined ? [] : [{ oarSeq: 3, at: 4, kind: 'tool', payload: receipt }]),
  ]);
}

describe('Gate 3: ask_user pause/resume', () => {
  test('ask_user pauses the session, forwards a redacted question, and the owner answer resumes it to completion', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-question-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const dispatched = await dispatchWorker(s, machineId, '/tmp/gate3-question');
    const sessionId = dispatched.workerSessionId;

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'gate3-question-1',
        questions: [
          {
            header: 'Scope',
            question: `Export which range with key ${SECRET}?`,
            options: [{ label: 'this week' }, { label: 'this month' }],
          },
        ],
      }),
    });

    for (let i = 0; i < 60 && sessionRow(s, sessionId)?.status !== 'waiting_question'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sessionRow(s, sessionId)?.status).toBe('waiting_question');
    const cardRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'gate3-question-1'))
      .get();
    expect(cardRow).toBeDefined();
    expect(cardRow?.content).not.toContain(SECRET);
    expect(cardRow?.content).toContain('[REDACTED]');
    const card = askQuestionContentOf(cardRow?.content);
    expect(card?.status).toBe('pending');
    expect(card?.questions[0]?.header).toBe('Scope');

    const answer = await answerCard(s, cardRow?.threadId ?? '', 'gate3-question-1', [
      { header: 'Scope', choices: ['this month'] },
    ]);
    expect(answer.status).toBe(200);

    const questionResponse = await pending;
    expect(questionResponse.status).toBe(200);
    expect(await questionResponse.json()).toMatchObject({
      requestId: 'gate3-question-1',
      answer: expect.stringContaining('this month'),
    });
    expect(sessionRow(s, sessionId)?.status).toBe('active');
    // Answer is resolved through the blocking host-tool call, not via oar.worker.input.
    expect(eventsOfKind(events, 'oar.worker.input')).toHaveLength(0);

    await markStatus(s, token, sessionId, 'completed');
    const row = sessionRow(s, sessionId);
    expect(row?.status).toBe('completed');
    expect(row?.closedAt).toEqual(expect.any(Number));
  });
});

describe('Gate 3: sensitive approval', () => {
  test('approval blocks in waiting_approval and approving resumes the run to completion', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-approve-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const dispatched = await dispatchWorker(s, machineId, '/tmp/gate3-approve');
    const sessionId = dispatched.workerSessionId;

    const pending = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'gate3-approval-1',
        type: 'exec_command',
        text: `Deploy with token ${SECRET}?`,
      }),
    });

    for (let i = 0; i < 60 && sessionRow(s, sessionId)?.status !== 'waiting_approval'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sessionRow(s, sessionId)?.status).toBe('waiting_approval');
    const cardId = oarApprovalCardId(sessionId, 'gate3-approval-1');
    const cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
    expect(cardRow?.content).not.toContain(SECRET);
    expect(cardRow?.content).toContain('[REDACTED]');
    const card = askQuestionContentOf(cardRow?.content);
    expect(card?.questions[0]?.options.map((option) => option.decision)).toEqual([
      'allow-once',
      'refuse',
    ]);

    const answer = await answerCard(s, cardRow?.threadId ?? '', cardId, [
      { header: 'Sensitive approval', choices: ['Approve'] },
    ]);
    expect(answer.status).toBe(200);

    const approvalResponse = await pending;
    expect(approvalResponse.status).toBe(200);
    expect(await approvalResponse.json()).toMatchObject({
      requestId: 'gate3-approval-1',
      approved: true,
    });
    expect(sessionRow(s, sessionId)?.status).toBe('active');
    // Decision is resolved through the blocking host-tool call, not via oar.worker.input.
    expect(eventsOfKind(events, 'oar.worker.input')).toHaveLength(0);

    await markStatus(s, token, sessionId, 'completed');
    expect(sessionRow(s, sessionId)).toMatchObject({ status: 'completed' });
    expect(sessionRow(s, sessionId)?.closedAt).toEqual(expect.any(Number));
  });

  test('declining an approval resolves the blocking call with approved:false', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-decline-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const dispatched = await dispatchWorker(s, machineId, '/tmp/gate3-decline');
    const sessionId = dispatched.workerSessionId;

    const pending = s.app.request('/api/machine/oar/approvals', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'gate3-approval-2',
        text: 'Wipe the staging database?',
      }),
    });

    for (let i = 0; i < 60 && sessionRow(s, sessionId)?.status !== 'waiting_approval'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sessionRow(s, sessionId)?.status).toBe('waiting_approval');

    const cardId = oarApprovalCardId(sessionId, 'gate3-approval-2');
    const cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
    const answer = await answerCard(s, cardRow?.threadId ?? '', cardId, [
      { header: 'Sensitive approval', choices: ['Decline'] },
    ]);
    expect(answer.status).toBe(200);

    const approvalResponse = await pending;
    expect(approvalResponse.status).toBe(200);
    expect(await approvalResponse.json()).toMatchObject({
      requestId: 'gate3-approval-2',
      approved: false,
    });
    expect(sessionRow(s, sessionId)?.status).toBe('active');
    expect(eventsOfKind(events, 'oar.worker.input')).toHaveLength(0);

    await markStatus(s, token, sessionId, 'failed');
    const row = sessionRow(s, sessionId);
    expect(row?.status).toBe('failed');
    expect(row?.closedAt).toEqual(expect.any(Number));
  });
});

describe('Gate 3: rate_limited default wait', () => {
  test('a quota error parks the session in rate_limited without any silent runtime switch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-quota-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const dispatched = await dispatchWorker(s, machineId, '/tmp/gate3-quota');
    const sessionId = dispatched.workerSessionId;

    await parkRateLimited(s, token, sessionId);

    expect(sessionRow(s, sessionId)?.status).toBe('rate_limited');
    const wait = quotaWaitForSession({ db: s.db }, sessionId);
    expect(wait).toMatchObject({ kind: 'quota', providerId: 'antigravity' });
    expect(wait?.userResumeAt).toBe(wait?.probeAt);
    expect(wait?.userResumeAt).toBeGreaterThan(0);
    // No silent auto-switch: the only dispatch is the original epoch-1 one and
    // nothing was input to the runner after the rate limit.
    const dispatches = eventsOfKind(events, 'oar.worker');
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.clientMessageId).toBe('dispatch-gate3');
    expect(eventsOfKind(events, 'oar.worker.input')).toHaveLength(0);
  });
});

describe('Gate 3: workspace handoff', () => {
  test('owner handoff with a compaction model resumes the same session under a new runEpoch with the workspace untouched', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-handoff-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const workspace = makeGitWorkspace();
    const dispatched = await dispatchWorker(s, machineId, workspace);
    const sessionId = dispatched.workerSessionId;
    await parkRateLimited(s, token, sessionId);
    expect(sessionRow(s, sessionId)?.status).toBe('rate_limited');
    const entriesBefore = workspaceEntries(workspace);

    const summarized: unknown[] = [];
    s.ctx.oarHandoffSummarize = async (input) => {
      summarized.push(input);
      return `MOCKED HANDOFF BRIEF for ${input.goal}. Continue the export in place.`;
    };

    const response = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sessionId: string;
      runEpoch: number;
      machineId: string;
      status: string;
      summaryKind: string;
      brief: string;
    };
    expect(body).toMatchObject({
      sessionId,
      runEpoch: 2,
      machineId,
      status: 'opening',
      summaryKind: 'compaction_model',
    });
    expect(body.brief).toContain('MOCKED HANDOFF BRIEF');

    // The compaction callback saw the real facts: goal, tail, diff, rate limit.
    const mockInput = summarized[0] as {
      goal: string;
      tail: string;
      diffStat: string;
      rateLimitLine: string;
    };
    expect(mockInput.goal).toContain('Ship the export fix');
    expect(mockInput.tail).toContain('assistant: Export written to out/report.csv');
    expect(mockInput.diffStat).toBe('(diff unavailable: the worktree lives on the runner)');
    expect(mockInput.rateLimitLine).toContain('usage limit reached');
    // Briefs never carry the raw secret.
    expect(body.brief).not.toContain(SECRET);

    const dispatches = handoffDispatches(events, sessionId);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      sessionId,
      runEpoch: 2,
    });
    expect('cwd' in (dispatches[0] ?? {})).toBe(false);
    expect(dispatches[0]?.clientMessageId).toBe(`oar-handoff-${sessionId}-2`);
    // The workspace directory stayed untouched on disk.
    expect(workspaceEntries(workspace)).toEqual(entriesBefore);
    // The parked quota wait is released; sweeps must not resume underneath.
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();

    // The new epoch runs on the same session: same row, same JSONL, both epochs.
    await markStatus(s, token, sessionId, 'active', 'agy-epoch-2');
    await appendRecords(s, token, sessionId, 2, [
      {
        oarSeq: 0,
        at: 10,
        kind: 'assistant',
        payload: { text: 'Resumed and finished the export' },
      },
    ]);
    await markStatus(s, token, sessionId, 'completed');
    const row = sessionRow(s, sessionId);
    expect(row).toMatchObject({ id: sessionId, status: 'completed', runEpoch: 2, machineId });
    expect(row?.closedAt).toEqual(expect.any(Number));
    const records = readOarStreamFileRecords(join(s.homeDir, 'streams'), sessionId);
    expect(records.map((record) => record.runEpoch)).toEqual([1, 1, 1, 2]);
    expect(records.map((record) => record.globalSeq)).toEqual([1, 2, 3, 4]);
    const rows = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).all();
    expect(rows).toHaveLength(1);
  });

  test('without a compaction model the deterministic zero-LLM brief carries goal, steps, diff, and the rate-limit line', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-fallback-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const workspace = makeGitWorkspace();
    const dispatched = await dispatchWorker(s, machineId, workspace);
    const sessionId = dispatched.workerSessionId;
    await parkRateLimited(s, token, sessionId);

    const response = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { summaryKind: string; brief: string };
    expect(body.summaryKind).toBe('deterministic');
    expect(body.brief).toContain('Task goal: Ship the export fix');
    expect(body.brief).toContain('assistant: Export written to out/report.csv');
    expect(body.brief).toContain('(diff unavailable: the worktree lives on the runner)');
    expect(body.brief).toContain('usage limit reached');
    // The store redacts at append and the brief redacts again: no raw secret.
    expect(body.brief).not.toContain(SECRET);
    expect(body.brief).toContain('[REDACTED]');

    const dispatches = handoffDispatches(events, sessionId);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({ sessionId, runEpoch: 2 });
    expect('cwd' in (dispatches[0] ?? {})).toBe(false);
    expect(String(dispatches[0]?.prompt)).toBe(body.brief);
  });

  test('handoff carries env grants onto the resumed worker event', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-env-handoff-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const workspace = makeGitWorkspace();
    const envGrant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'GH_TOKEN',
        value: 'ghp-handoff-resume',
        kind: 'env',
      },
    );
    s.db
      .insert(workPolicy)
      .values({
        id: 'wp-session-handoff-env-test',
        teamId: s.team.id,
        use: 'session',
        tools: [],
        mcpServers: [],
        skillsAllowlist: null,
        defaultSkill: null,
        secrets: [envGrant.id],
        seededFromAgentId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
    const dispatched = await dispatchWorker(s, machineId, workspace);
    const sessionId = dispatched.workerSessionId;
    await parkRateLimited(s, token, sessionId);

    const response = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(200);
    const dispatches = handoffDispatches(events, sessionId);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.env).toEqual({ GH_TOKEN: 'ghp-handoff-resume' });
  });

  test('handoff can retarget the resumed run to another configured runner', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineA = insertMachine(s, { name: 'gate3-origin-runner' });
    const machineB = insertMachine(s, { name: 'gate3-target-runner' });
    const tokenA = machineToken(s, machineA);
    const tokenB = machineToken(s, machineB);
    const eventsA = machineEvents(s, machineA);
    const eventsB = machineEvents(s, machineB);
    const workspace = makeGitWorkspace();
    const projectId = 'gate3-github-project';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        name: 'gate3-github-project',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/export',
      })
      .run();
    const dispatched = await dispatchWorker(s, machineA, workspace, projectId);
    const sessionId = dispatched.workerSessionId;
    await parkRateLimited(
      s,
      tokenA,
      sessionId,
      gitReceiptStreamPayload({
        branch: `cairn/task-${sessionId}`,
        headSha: '17908e078e5b346382514d0a27391262df8897a3',
        ahead: 1,
        files: ['out/report.csv'],
        pushed: true,
        reason: null,
      }),
    );

    const response = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ machineId: machineB }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { machineId: string; runEpoch: number };
    expect(body).toMatchObject({ machineId: machineB, runEpoch: 2 });
    expect(sessionRow(s, sessionId)?.machineId).toBe(machineB);
    // The origin runner never receives the handoff dispatch.
    expect(handoffDispatches(eventsA, sessionId)).toHaveLength(0);
    const dispatches = handoffDispatches(eventsB, sessionId);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      sessionId,
      runEpoch: 2,
      workspace: { repoKind: 'github', cloneUrl: 'https://github.com/acme/export.git' },
    });
    expect('cwd' in (dispatches[0] ?? {})).toBe(false);

    // The resumed epoch streams back from the new runner.
    await markStatus(s, tokenB, sessionId, 'completed');
    expect(sessionRow(s, sessionId)).toMatchObject({ status: 'completed', machineId: machineB });
  });

  test('handoff refuses a session that is not rate_limited and refuses a second handoff', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-guard-runner' });
    const token = machineToken(s, machineId);
    machineEvents(s, machineId);
    const workspace = makeGitWorkspace();
    const dispatched = await dispatchWorker(s, machineId, workspace);
    const sessionId = dispatched.workerSessionId;

    const tooEarly = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(tooEarly.status).toBe(409);
    expect(String(await tooEarly.text())).toContain('rate_limited');

    await parkRateLimited(s, token, sessionId);
    const first = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(first.status).toBe(200);
    const second = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(second.status).toBe(409);
  });

  test('handoff refuses an offline runner', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'gate3-offline-runner' });
    const token = machineToken(s, machineId);
    machineEvents(s, machineId);
    const workspace = makeGitWorkspace();
    const dispatched = await dispatchWorker(s, machineId, workspace);
    const sessionId = dispatched.workerSessionId;
    await parkRateLimited(s, token, sessionId);
    // Simulate the runner dropping after the run parked.
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();

    const response = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(409);
    expect(sessionRow(s, sessionId)?.status).toBe('rate_limited');
    expect(sessionRow(s, sessionId)?.runEpoch).toBe(1);
  });
});

describe('Gate 3: deterministic fallback section balance', () => {
  test('a giant diff or tool result cannot starve the goal, steps, or error evidence', () => {
    const facts: HandoffFacts = {
      goal: 'Ship the export fix before Friday',
      stepLines: [
        `assistant: wrote out/report.csv ${'padding '.repeat(4_000)}`,
        'tool shell: export finished, 0 rows failed',
      ],
      diffStat: `notes.md | 2 ++\n${'file-a.ts | 1 +\n'.repeat(20_000)}`,
      rateLimitLine: `rate limited: ${RATE_LIMIT_REASON}`,
    };
    const brief = deterministicHandoffBrief(facts);
    expect(brief.length).toBeLessThanOrEqual(HANDOFF_BRIEF_MAX_CHARS);
    expect(brief).toContain('Task goal: Ship the export fix before Friday');
    expect(brief).toContain('assistant: wrote out/report.csv');
    expect(brief).toContain('tool shell: export finished');
    expect(brief).toContain('notes.md');
    expect(brief).toContain('rate limited: usage limit reached');
    expect(brief).toContain('Continue the task from here');
  });
});

describe('s46: todoRelations.quotaWait, handoff env+prompt, and removal of releaseQuotaWaitsForModelSwitch', () => {
  test('GET /api/todos/:id returns quotaWait for a linked rate_limited worker and clears it on handoff', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 's46-quota-runner' });
    const token = machineToken(s, machineId);
    machineEvents(s, machineId);
    const dispatched = await dispatchWorker(s, machineId, '/tmp/s46-quota');
    const sessionId = dispatched.workerSessionId;

    const projectId = 'proj-s46-quota';
    const todoId = 'todo-s46-quota';
    const now = Date.now();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'S46 Quota Project',
        repoKind: 'local',
        localPath: '/tmp/s46-quota',
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Rate-limited task',
        spec: 'Do the work',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        orderIndex: 1,
        latestBuildId: sessionId,
      })
      .run();

    await parkRateLimited(s, token, sessionId);

    const res = await s.app.request(`/api/todos/${todoId}`, {
      headers: ownerHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      quotaWait: { kind: string; providerId: string; probeAt: number } | null;
      waitingOn?: { kind: string; retryAt?: number | null };
    };
    expect(body.quotaWait).toMatchObject({
      kind: 'quota',
      providerId: 'antigravity',
      probeAt: expect.any(Number),
    });

    const handoffRes = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(handoffRes.status).toBe(200);

    const afterRes = await s.app.request(`/api/todos/${todoId}`, {
      headers: ownerHeaders(),
    });
    expect(afterRes.status).toBe(200);
    const afterBody = (await afterRes.json()) as { quotaWait: unknown };
    expect(afterBody.quotaWait).toBeNull();
  });

  test('handoff oar.worker event carries the project env grant and appendSystemPrompt', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 's46-handoff-env-runner' });
    const token = machineToken(s, machineId);
    const events = machineEvents(s, machineId);
    const workspace = makeGitWorkspace();

    const projectId = 'proj-s46-handoff';
    const now = Date.now();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'S46 Handoff Project',
        instructions: 'Always run strict typecheck before committing.',
        repoKind: 'local',
        localPath: workspace,
      })
      .run();

    const secret = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'S46_HANDOFF_TOKEN',
        value: 's46-secret-value-xyz',
        kind: 'env',
      },
    );
    s.db
      .insert(workPolicy)
      .values({
        id: 'wp-s46-handoff-env',
        teamId: s.team.id,
        use: 'session',
        tools: [],
        mcpServers: [],
        skillsAllowlist: null,
        defaultSkill: null,
        secrets: [secret.id],
        seededFromAgentId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        projectId,
        prompt: 'Ship the export fix',
        cwd: workspace,
        clientMessageId: 'dispatch-s46-handoff',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    await parkRateLimited(s, token, sessionId);

    const handoffRes = await s.app.request(`/api/oar/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({}),
    });
    expect(handoffRes.status).toBe(200);

    const dispatches = handoffDispatches(events, sessionId);
    expect(dispatches).toHaveLength(1);
    const handoffEvent = dispatches[0] as Record<string, unknown>;
    expect(handoffEvent.env).toMatchObject({ S46_HANDOFF_TOKEN: 's46-secret-value-xyz' });
    expect(typeof handoffEvent.appendSystemPrompt).toBe('string');
    expect(String(handoffEvent.appendSystemPrompt)).toContain(
      'Always run strict typecheck before committing.',
    );
  });

  test('releaseQuotaWaitsForModelSwitch is removed from quota-wait service', () => {
    expect('releaseQuotaWaitsForModelSwitch' in quotaWaitService).toBe(false);
  });
});
