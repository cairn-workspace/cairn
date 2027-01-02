import { type QuotaBlock, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  releaseParkedSteps,
  sweepQuotaWaitSteps,
} from '../src/accounts/providers/quota-wait.js';
import { machine, session } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { relayOarWorkerInput } from '../src/runtime/oar/oar-worker-dispatch.js';
import {
  insertFollowup,
  listFollowupsNotSent,
  queueFollowupOffline,
} from '../src/runtime/oar/worker-dispatch-followup-store.js';
import { bootServer, insertMachine, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const QUOTA: QuotaBlock = {
  providerId: 'antigravity',
  kind: 'quota',
  label: 'Antigravity',
  reason: 'quota exhausted; retry after 1s',
  retryAfterMs: 1_000,
};

function world() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner' });
  const events: Array<{ type?: unknown; sessionId?: unknown }> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as { type?: unknown; sessionId?: unknown });
    }),
  );
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-quota-once',
    threadId: 'chief-quota-once',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
  if (dispatchTool === undefined) throw new Error('dispatch_task missing');
  const dispatch = async (args: Record<string, unknown>) =>
    (await dispatchTool.invoke(args)) as { todoId: string; workerSessionId: string };
  const park = (deps: Parameters<typeof applyOarQuotaWait>[0], sessionId: string) => {
    s.db.update(session).set({ status: 'active' }).where(eq(session.id, sessionId)).run();
    applyOarQuotaWait(deps, { sessionId, teamId: s.team.id, block: QUOTA });
  };
  const dispatchesTo = (sessionId: string) =>
    events.filter((e) => e.type === 'oar.worker' && e.sessionId === sessionId).length;
  return { s, events, dispatch, park, dispatchesTo };
}

describe('a quota-parked task continues once', () => {
  test('a message to a task that waits for quota stays out of the conversation and can be taken back', async () => {
    const w = world();
    const deps = oarWorkerDispatchOf(w.s.ctx);
    const task = await w.dispatch({ prompt: 'task A' });
    w.park({ ...w.s.svc, oarWorkers: () => deps }, task.workerSessionId);
    w.s.db
      .update(machine)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          accounts: {
            antigravity: {
              activeAccountId: 'acct-a',
              accounts: [
                {
                  id: 'acct-a',
                  label: 'a@cairn.test',
                  state: 'limited',
                  paused: false,
                  limitedUntil: Date.now() + 3_600_000,
                },
              ],
            },
          },
        },
      })
      .run();
    w.s.db
      .update(session)
      .set({ runtime: 'antigravity' })
      .where(eq(session.id, task.workerSessionId))
      .run();
    const sent = await relayOarWorkerInput(deps, task.workerSessionId, {
      text: 'continue',
      clientMessageId: 'cm-continue',
    });
    expect(sent).toEqual({ ok: true, queued: true });
    const shown = () =>
      deps.store.readAll(task.workerSessionId).filter((record) => {
        const payload = record.payload as { clientMessageId?: string };
        return payload.clientMessageId === 'cm-continue';
      });
    expect(shown()).toHaveLength(0);
    const again = await relayOarWorkerInput(deps, task.workerSessionId, {
      text: 'continue',
      clientMessageId: 'cm-continue',
      arrival: 'interrupt',
    });
    expect(again).toEqual({ ok: true, queued: true });
    expect(shown()).toHaveLength(0);
    const listed = await req(w.s.app, 'GET', `/api/oar/sessions/${task.workerSessionId}`);
    expect(await listed.json()).toMatchObject({
      session: { queuedInputs: [{ clientMessageId: 'cm-continue', text: 'continue' }] },
    });
    const path = `/api/oar/sessions/${task.workerSessionId}/input/cm-continue`;
    expect((await req(w.s.app, 'DELETE', path)).status).toBe(200);
    expect((await req(w.s.app, 'DELETE', path)).status).toBe(409);
  });

  test('words of the Coordinator to a waiting task are recorded at once', async () => {
    const w = world();
    const deps = oarWorkerDispatchOf(w.s.ctx);
    const task = await w.dispatch({ prompt: 'task A' });
    w.park({ ...w.s.svc, oarWorkers: () => deps }, task.workerSessionId);
    const row = w.s.db.select().from(session).where(eq(session.id, task.workerSessionId)).get();
    if (row === undefined) throw new Error('session missing');
    const followup = insertFollowup(w.s.db, {
      sessionId: row.id,
      teamId: row.teamId,
      machineId: row.machineId ?? '',
      clientMessageId: 'cm-coordinator',
      text: 'note',
      origin: 'coordinator',
      state: 'queued_offline',
      targetEpoch: null,
      userRecordEmitted: false,
    });
    await queueFollowupOffline(deps, row, followup);
    expect(listFollowupsNotSent(w.s.db, row.id)).toEqual([]);
    expect(
      deps.store.readAll(row.id).some((record) => {
        const payload = record.payload as { clientMessageId?: string };
        return record.kind === 'user' && payload.clientMessageId === 'cm-coordinator';
      }),
    ).toBe(true);
  });

  test('a task the owner released while the sweep waited on another task is not resumed again', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'task A' });
    const second = await w.dispatch({ prompt: 'task B' });
    let finishHandoff!: () => void;
    const handoffGate = new Promise<void>((resolve) => {
      finishHandoff = resolve;
    });
    const deps = {
      ...w.s.svc,
      oarWorkers: () =>
        ({
          ...oarWorkerDispatchOf(w.s.ctx),
          handOffToRunner: async () => {
            await handoffGate;
            return { runEpoch: 99 };
          },
        }) as never,
    };
    w.s.db
      .update(session)
      .set({ runtimeSessionId: null })
      .where(eq(session.id, first.workerSessionId))
      .run();
    w.s.db
      .update(session)
      .set({ runtimeSessionId: 'runtime-b' })
      .where(eq(session.id, second.workerSessionId))
      .run();
    w.park(deps, first.workerSessionId);
    w.park(deps, second.workerSessionId);
    w.events.length = 0;

    const sweep = sweepQuotaWaitSteps(deps, Date.now() + 10_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await releaseParkedSteps(deps, w.s.team.id, [second.workerSessionId], null);
    finishHandoff();
    await sweep;

    expect(w.dispatchesTo(second.workerSessionId)).toBe(1);
  });

  test('a session its task already replaced is not resumed by the owner handoff', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'research' });
    w.s.db
      .update(session)
      .set({ status: 'rate_limited' })
      .where(eq(session.id, first.workerSessionId))
      .run();
    const again = await w.dispatch({ taskId: first.todoId, prompt: 'start over' });
    expect(again.workerSessionId).not.toBe(first.workerSessionId);
    w.events.length = 0;

    const res = await req(
      w.s.app,
      'POST',
      `/api/oar/sessions/${first.workerSessionId}/handoff`,
      {},
    );

    expect(res.status).toBe(409);
    expect(w.dispatchesTo(first.workerSessionId)).toBe(0);
  });

  test('a session its task replaced while the sweep was running is not resumed', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'task A' });
    const second = await w.dispatch({ prompt: 'task B' });
    let finishHandoff!: () => void;
    const handoffGate = new Promise<void>((resolve) => {
      finishHandoff = resolve;
    });
    const deps = {
      ...w.s.svc,
      oarWorkers: () =>
        ({
          ...oarWorkerDispatchOf(w.s.ctx),
          handOffToRunner: async () => {
            await handoffGate;
            return { runEpoch: 99 };
          },
        }) as never,
    };
    w.s.db
      .update(session)
      .set({ runtimeSessionId: null })
      .where(eq(session.id, first.workerSessionId))
      .run();
    w.s.db
      .update(session)
      .set({ runtimeSessionId: 'runtime-b' })
      .where(eq(session.id, second.workerSessionId))
      .run();
    w.park(deps, first.workerSessionId);
    w.park(deps, second.workerSessionId);
    w.events.length = 0;

    const sweep = sweepQuotaWaitSteps(deps, Date.now() + 10_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w.dispatch({ taskId: second.todoId, prompt: 'start task B over' });
    finishHandoff();
    await sweep;

    expect(w.dispatchesTo(second.workerSessionId)).toBe(0);
    expect(quotaWaitForSession({ db: w.s.db }, second.workerSessionId)).toBeNull();
  });
});

describe('a message to a session its task replaced', () => {
  test('does not start a turn on the replaced session', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'research' });
    w.s.db
      .update(session)
      .set({ status: 'completed' })
      .where(eq(session.id, first.workerSessionId))
      .run();
    await w.dispatch({ taskId: first.todoId, prompt: 'start over' });
    w.events.length = 0;

    await relayOarWorkerInput(
      oarWorkerDispatchOf(w.s.ctx),
      first.workerSessionId,
      { text: 'one more thing', clientMessageId: 'owner-message-1' },
      { origin: 'user' },
    );

    expect(w.dispatchesTo(first.workerSessionId)).toBe(0);
  });
});
