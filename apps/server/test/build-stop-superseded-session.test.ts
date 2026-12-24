import type { QuotaBlock } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { bootServer, insertMachine } from './helpers.js';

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

type Dispatched = { todoId: string; workerSessionId: string };

function world() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner' });
  const events: Array<{ type?: unknown; sessionId?: unknown }> = [];
  const goOffline = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event as { type?: unknown; sessionId?: unknown });
  });
  disposables.push(goOffline);
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-superseded',
    threadId: 'chief-superseded',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
  if (dispatchTool === undefined) throw new Error('dispatch_task missing');
  const deps = { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) };
  const scheduler = createScheduler(deps, { tickMs: 60_000 });
  const dispatch = async (args: Record<string, unknown>) =>
    (await dispatchTool.invoke(args)) as Dispatched;
  const waitOnQuota = (sessionId: string) =>
    applyOarQuotaWait(deps, { sessionId, teamId: s.team.id, block: QUOTA });
  const statusOf = (sessionId: string) =>
    s.db.select({ status: session.status }).from(session).where(eq(session.id, sessionId)).get()
      ?.status;
  const sentTo = (sessionId: string, type: string) =>
    events.some((event) => event.type === type && event.sessionId === sessionId);
  return { s, events, scheduler, dispatch, waitOnQuota, statusOf, sentTo, goOffline };
}

describe('a task restarted on a new session retires the session it replaced', () => {
  test('the replaced session stops waiting on quota and never resumes, while the current one does', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'research the doubao CLI' });
    w.waitOnQuota(first.workerSessionId);
    const again = await w.dispatch({ todoId: first.todoId, prompt: 'pick the research back up' });
    w.waitOnQuota(again.workerSessionId);
    w.events.length = 0;

    await w.scheduler.tick(Date.now() + 60_000);

    expect(w.sentTo(first.workerSessionId, 'oar.worker')).toBe(false);
    expect(w.statusOf(first.workerSessionId)).toBe('disposed');
    expect(quotaWaitForSession({ db: w.s.db }, first.workerSessionId)).toBeNull();
    expect(w.sentTo(again.workerSessionId, 'oar.worker')).toBe(true);
  });

  test('a replaced session that is still running is stopped on the runner', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'ship the login fix' });
    w.s.db
      .update(session)
      .set({ status: 'active' })
      .where(eq(session.id, first.workerSessionId))
      .run();
    const again = await w.dispatch({ todoId: first.todoId, prompt: 'start the login fix over' });
    w.events.length = 0;

    await w.scheduler.tick(Date.now() + 1_000);

    expect(w.sentTo(first.workerSessionId, 'oar.worker.abort')).toBe(true);
    expect(w.statusOf(first.workerSessionId)).toBe('stopping');
    expect(w.sentTo(again.workerSessionId, 'oar.worker.abort')).toBe(false);
  });

  test('a replaced session is retired even when its runner is offline', async () => {
    const w = world();
    const first = await w.dispatch({ prompt: 'fix the flaky upload' });
    w.s.db
      .update(session)
      .set({ status: 'needs_attention' })
      .where(eq(session.id, first.workerSessionId))
      .run();
    await w.dispatch({ todoId: first.todoId, prompt: 'try the flaky upload again' });
    w.goOffline();

    await w.scheduler.tick(Date.now() + 1_000);

    expect(w.statusOf(first.workerSessionId)).toBe('disposed');
  });
});
