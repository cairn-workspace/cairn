import { join } from 'node:path';
import {
  CHIEF_TURN_ERROR_KIND,
  type MachineAccountEntry,
  RUNNER_PROTOCOL_VERSION,
  turnErrorId,
} from '@cairn/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  team as teamTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { type Coordinator, startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { retryFailedChiefTurns, sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { recordTurnOutcome } from '../src/runtime/coordinator/turn-outcome.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { insertMachine, req, seedRoute } from './helpers.js';

registerChiefHarness();

const CUT_OFF = 'runtime exited unexpectedly';
const deps = () => ({ db: H.s.db, hub: H.s.hub, user: H.s.user, machineHub: H.s.machineHub });
const send = (content: string, threadId = H.threadId) =>
  sendChiefMessage(deps(), H.teamId, { threadId, content }).message.id;
const retry = (threadId = H.threadId) => retryFailedChiefTurns(deps(), H.teamId, threadId);
const inputs = (threadId = H.threadId) =>
  H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, threadId))
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();
const queued = (threadId = H.threadId) =>
  inputs(threadId).filter((row) => row.kind === 'initial' && row.state === 'pending');
const hasError = (stepId: string) =>
  H.s.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, turnErrorId(stepId)))
    .get() !== undefined;

/** Ends the turn the way the run loop leaves it: consumed, idle, with an error row when it failed. */
function endTurn(stepId: string, error?: string, threadId = H.threadId) {
  const db = H.s.db;
  db.update(coordinatorInput)
    .set({ state: 'consumed', entryId: stepId })
    .where(and(eq(coordinatorInput.stepId, stepId), eq(coordinatorInput.state, 'pending')))
    .run();
  db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, threadId)).run();
  if (error === undefined) return;
  db.insert(chiefMessage)
    .values({
      id: turnErrorId(stepId),
      threadId,
      role: 'system',
      content: JSON.stringify({ kind: CHIEF_TURN_ERROR_KIND, message: error }),
      createdAt: nowMs(),
    })
    .run();
}

function seedInput(row: {
  id: string;
  stepId?: string;
  kind?: 'initial' | 'steer';
  content: string;
  ownerMessageIds?: string[];
  createdAt: number;
}) {
  H.s.db
    .insert(coordinatorInput)
    .values({
      threadId: H.threadId,
      stepId: row.id,
      kind: 'initial',
      ownerMessageIds: [],
      state: 'consumed',
      entryId: row.id,
      ...row,
    })
    .run();
}

describe('retrying a cut-off Coordinator turn after newer messages', () => {
  test('a newer answered message leaves the cut-off turn retryable, with a note about what ran since', () => {
    const sibling = `${H.threadId}-sibling`;
    const thread = H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()!;
    H.s.db
      .insert(chiefThread)
      .values({ ...thread, id: sibling, projectId: H.projectId })
      .run();
    const other = send('别的对话', sibling);
    endTurn(other, CUT_OFF, sibling);

    const cut = send('把登录页改成邮箱登录');
    endTurn(cut, CUT_OFF);
    endTurn(send('现在几点'));

    const result = retry();
    expect(result).toMatchObject({ retried: 1, clearedMessageIds: [turnErrorId(cut)] });
    expect(queued()).toHaveLength(1);
    expect(queued()[0]).toMatchObject({
      content: expect.stringMatching(/^把登录页改成邮箱登录\n\n\[Late retry\]/),
      ownerMessageIds: [cut],
    });
    expect(hasError(cut)).toBe(false);
    expect(hasError(other)).toBe(true);
    expect(queued(sibling)).toHaveLength(0);
  });

  test('a cut-off turn nothing ran after is sent again as it was', () => {
    const cut = send('把登录页改成邮箱登录');
    endTurn(cut, CUT_OFF);
    retry();
    expect(queued()[0]?.content).toBe('把登录页改成邮箱登录');
  });

  test('each press takes the newest failure, and the older one is still there for the next press', () => {
    const first = send('第一件事');
    endTurn(first, CUT_OFF);
    endTurn(send('插一句'));
    const second = send('第二件事');
    endTurn(second, CUT_OFF);
    endTurn(send('再插一句'));

    retry();
    expect(queued().map((row) => row.ownerMessageIds)).toEqual([[second]]);
    endTurn(queued()[0]!.stepId);
    retry();
    expect(queued().map((row) => row.ownerMessageIds)).toEqual([[first]]);
    endTurn(queued()[0]!.stepId);
    expect(() => retry()).toThrow('no failed Coordinator turn to retry');
  });

  test('a retry that is cut off again carries the note once', () => {
    endTurn(send('第一件事'), CUT_OFF);
    endTurn(send('插一句'));
    retry();
    endTurn(queued()[0]!.stepId, CUT_OFF);
    endTurn(send('再插一句'));
    retry();
    expect(queued()[0]?.content.split('[Late retry]')).toHaveLength(2);
  });

  test('a worker update a later turn already handled is left out, and the words the owner added are kept', () => {
    seedInput({
      id: 's1',
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 1000,
    });
    seedInput({
      id: 'steer-1',
      stepId: 's1',
      kind: 'steer',
      content: '顺便发给小王',
      ownerMessageIds: ['m-steer'],
      createdAt: 1005,
    });
    endTurn('s1', CUT_OFF);
    seedInput({
      id: 's2',
      content: '[wake:settle] provenance=watch:td1\nWorker finished task #1',
      createdAt: 2000,
    });

    retry();
    expect(queued()).toHaveLength(1);
    expect(queued()[0]?.content).toMatch(/^顺便发给小王\n\n\[Late retry\]/);
    expect(queued()[0]?.ownerMessageIds).toEqual(['m-steer']);
  });

  test('any order of messages, failures and retries keeps every cut-off message reachable and runs it once per press', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('answered', 'cut-off', 'retry'), { minLength: 1, maxLength: 14 }),
        (ops) => {
          const db = H.s.db;
          db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, H.threadId)).run();
          db.delete(chiefMessage).where(eq(chiefMessage.threadId, H.threadId)).run();
          const waiting = new Set<string>();
          const runs = new Map<string, number>();
          const run = (stepId: string, owners: readonly string[], error?: string) => {
            for (const owner of owners) runs.set(owner, (runs.get(owner) ?? 0) + 1);
            endTurn(stepId, error);
          };
          ops.forEach((op, index) => {
            if (op !== 'retry') {
              const id = send(`消息 ${index}`);
              run(id, [id], op === 'cut-off' ? CUT_OFF : undefined);
              if (op === 'cut-off') waiting.add(id);
              return;
            }
            if (waiting.size === 0) {
              expect(() => retry()).toThrow('no failed Coordinator turn to retry');
              return;
            }
            const before = new Map(runs);
            expect(retry().retried).toBeGreaterThan(0);
            for (const row of queued()) {
              run(row.stepId, row.ownerMessageIds);
              for (const owner of row.ownerMessageIds) {
                expect(waiting.delete(owner)).toBe(true);
                expect(runs.get(owner)).toBe((before.get(owner) ?? 0) + 1);
              }
            }
          });
          while (waiting.size > 0) {
            retry();
            for (const row of queued()) {
              run(row.stepId, row.ownerMessageIds);
              for (const owner of row.ownerMessageIds) waiting.delete(owner);
            }
          }
          expect([...runs.values()].every((count) => count <= 2)).toBe(true);
        },
      ),
      { seed: 20270101, numRuns: 60 },
    );
  });
});

describe('a turn whose account runs out halfway', () => {
  type Emit = (event: Record<string, unknown>) => void;
  type Step = (turn: { emit: Emit; stepId: string; prompt: string }) => void;
  let coordinator: Coordinator | undefined;
  afterEach(async () => {
    await coordinator?.close();
    coordinator = undefined;
  });

  const account = (id: string): MachineAccountEntry => ({
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    hostLogin: true,
    usage: {
      updatedAt: Date.now(),
      windows: [
        {
          name: 'weekly',
          id: 'weekly',
          usedPercent: 10,
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
    },
  });
  const say = (emit: Emit, text: string) => emit({ kind: 'text_delta', text });
  const call = (emit: Emit, callId: string, tool: string, input: unknown, ended = true) => {
    emit({ kind: 'tool_call_started', callId, tool });
    emit({ kind: 'tool_call_input', callId, input });
    if (ended) emit({ kind: 'tool_call_ended', callId, result: 'ok' });
  };
  const complete = (emit: Emit) => emit({ kind: 'turn_ended', outcome: { kind: 'completed' } });
  const outOfQuota = (emit: Emit) =>
    emit({
      kind: 'turn_ended',
      outcome: { kind: 'failed', failure: 'quota', reason: '429 usage limit reached' },
    });
  const cutOff = (emit: Emit) =>
    emit({
      kind: 'turn_ended',
      outcome: { kind: 'failed', failure: 'runtime_exited', reason: CUT_OFF },
    });

  function start(steps: Step[]) {
    const { s } = H;
    s.db
      .update(teamTable)
      .set({ automaticAccountSwitching: true })
      .where(eq(teamTable.id, H.teamId))
      .run();
    insertMachine(s, {
      name: 'mac-mini',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          claude: { activeAccountId: 'acct-a', accounts: ['acct-a', 'acct-b'].map(account) },
        },
      },
    });
    seedRoute(s, 'coordinator', { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
    const prompts: string[] = [];
    let opened = 0;
    const runtime = {
      async installation() {
        return { kind: 'available', version: '1.0.0-fake' };
      },
      async session(_installation: unknown, opts: { resume?: string }) {
        opened += 1;
        const id = opts.resume ?? `native-${opened}`;
        const observers = new Set<(record: never) => void>();
        const emit: Emit = (event) => {
          for (const observer of [...observers]) {
            observer({
              kind: 'frame',
              seq: 0,
              receivedAt: Date.now(),
              sessionId: id,
              agentPath: [],
              body: { type: 'assistant', events: [event] },
            } as never);
          }
        };
        return {
          id,
          rawEvents(observer: (record: never) => void) {
            observers.add(observer);
            return () => observers.delete(observer);
          },
          async prompt(prompt: string) {
            prompts.push(prompt);
            const stepId = inputs().findLast((row) => row.kind === 'initial')!.stepId;
            steps[prompts.length - 1]!({ emit, stepId, prompt });
            return { kind: 'accepted' };
          },
          async abort() {
            return { kind: 'accepted' };
          },
          async waitForIdle() {},
          async dispose() {},
        };
      },
    };
    coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        convHub: s.convHub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { claude: runtime as never } }),
      tickMs: 60_000,
    });
    return { prompts, live: coordinator };
  }

  async function settle(live: Coordinator) {
    live.wake(H.threadId);
    await live.idle();
  }

  const replies = () =>
    H.s.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, H.threadId), eq(chiefMessage.role, 'assistant')))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all()
      .map((row) => (row.content as { text: string }[]).map((part) => part.text).join(''));
  const failures = () =>
    H.s.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, H.threadId), eq(chiefMessage.role, 'system')))
      .all()
      .filter((row) => String(row.content).includes(CHIEF_TURN_ERROR_KIND));

  test('cut off, a newer message, Retry, quota runs out: the next account finishes the work without repeating it', async () => {
    const { prompts, live } = start([
      ({ emit }) => cutOff(emit),
      ({ emit }) => {
        call(emit, 'c0', 'mcp__cairn__list_tasks', {});
        say(emit, '三点半');
        complete(emit);
      },
      ({ emit }) => {
        say(emit, '我来开任务。');
        call(emit, 'c1', 'mcp__cairn__dispatch_task', { title: '登录页改成邮箱登录' });
        call(emit, 'c2', 'mcp__cairn__message_task', { taskId: 'td-9' }, false);
        outOfQuota(emit);
      },
      ({ emit }) => {
        say(emit, '任务已经开好，正在改。');
        call(emit, 'c3', 'mcp__cairn__inspect_task', { taskId: 'td-9' });
        say(emit, '改完我告诉你。');
        complete(emit);
      },
    ]);
    send('把登录页改成邮箱登录');
    await settle(live);
    expect(failures()).toHaveLength(1);
    send('现在几点');
    await settle(live);

    const pressed = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/retry`,
    );
    expect(pressed.status).toBe(200);
    await settle(live);

    expect(prompts).toHaveLength(4);
    expect(prompts[2]).toContain('[Late retry]');
    const continued = prompts[3]!;
    expect(continued).toContain('[Continue this turn]');
    expect(continued).toContain('- dispatch_task {"title":"登录页改成邮箱登录"}: done');
    expect(continued).toContain('- message_task {"taskId":"td-9"}: unknown');
    expect(continued.slice(continued.indexOf('[Request]'))).toContain('把登录页改成邮箱登录');
    expect(continued).toContain('Assistant: 我来开任务。');
    expect(replies()).toEqual([
      '三点半',
      '我来开任务。',
      '任务已经开好，正在改。',
      '改完我告诉你。',
    ]);
    expect(failures()).toHaveLength(0);
    expect(
      H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()?.activeRun,
    ).toBeNull();
  });

  test('a turn that had already sent its answer is not run again on the next account', async () => {
    const { prompts, live } = start([
      ({ emit, stepId }) => {
        call(emit, 'c1', 'mcp__cairn__reply_to_owner', { text: '做完了' });
        recordTurnOutcome({
          db: H.s.db,
          turnId: stepId,
          threadId: H.threadId,
          kind: 'reply',
          text: '做完了',
        });
        outOfQuota(emit);
      },
    ]);
    send('做完说一声');
    await settle(live);
    expect(prompts).toHaveLength(1);
    expect(replies()).toEqual(['做完了']);
  });
});
