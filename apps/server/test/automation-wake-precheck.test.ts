import { chiefAutomationThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  automationRun,
  chief,
  chiefThread,
  coordinatorInput,
  machine,
  schedule,
  todo,
} from '../src/db/schema.js';
import { consumeCoordinatorInput } from '../src/runtime/coordinator/coordinator-inputs.js';
import { settleChiefActiveRun } from '../src/runtime/coordinator/coordinator-turns.js';
import {
  admitAutomationTrigger,
  markAutomationRunWakeFailed,
} from '../src/state/schedules/automation-pipeline.js';
import { createScheduleRunner } from '../src/state/schedules/scheduler-fire.js';
import {
  captureCoordinatorWakeSnapshot,
  injectCoordinatorWakeSnapshot,
  lastCheckedWakeDigest,
} from '../src/state/schedules/wake-state-snapshot.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function createChiefSchedule(
  s: TestServer,
  opts: {
    id: string;
    threadId: string;
    projectId?: string | null;
    prompt?: string;
    nextRunAt?: number;
  },
) {
  const now = Date.now();
  const existingChief = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
  const chiefId = existingChief?.id ?? `chief-${opts.id}`;
  if (existingChief === undefined) {
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        teamId: s.team.id,
        userId: s.user.id,
        createdAt: now,
      })
      .run();
  }
  if (
    s.db.select().from(chiefThread).where(eq(chiefThread.id, opts.threadId)).get() === undefined
  ) {
    s.db
      .insert(chiefThread)
      .values({
        id: opts.threadId,
        chiefId,
        teamId: s.team.id,
        userId: s.user.id,
        sessionId: `sess-${opts.threadId}`,
        sessionOpenedAt: now,
        title: 'Main',
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  s.db
    .insert(schedule)
    .values({
      id: opts.id,
      teamId: s.team.id,
      projectId: opts.projectId ?? null,
      todoId: null,
      chiefThreadId: opts.threadId,
      createdBy: 'owner',
      kind: 'cron',
      cron: '0 9 * * *',
      at: null,
      tz: 'UTC',
      prompt: opts.prompt ?? 'Check workspace status.',
      enabled: true,
      nextRunAt: opts.nextRunAt ?? now - 1_000,
      createdAt: now,
    })
    .run();
  const row = s.db.select().from(schedule).where(eq(schedule.id, opts.id)).get();
  if (row === undefined) throw new Error('missing schedule');
  return row;
}

describe('deterministic automation_wake pre-check and live snapshot injection (#7495 PR 2)', () => {
  test('short-circuits unchanged recurring coordinator wake with 0 tokens and wakes on state change', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'wake-precheck-proj');
    const createdTodo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Task Alpha',
        spec: 'Initial',
      })
    ).json()) as { id: string };
    const sched = createChiefSchedule(s, {
      id: 'sched-wake-1',
      threadId: 'thread-wake-1',
      prompt: 'Monitor tasks.',
    });

    const first = await admitAutomationTrigger(s.db, sched, { triggerKind: 'schedule', now: 1000 });
    expect(first.decision).toBe('wake');
    if (first.decision !== 'wake') throw new Error('expected wake');
    const firstDigest = first.wakeSnapshot?.digest;
    expect(firstDigest).toBeTruthy();
    expect(lastCheckedWakeDigest(s.db, sched.id)).toBe(firstDigest);

    const second = await admitAutomationTrigger(s.db, sched, {
      triggerKind: 'schedule',
      now: 2000,
    });
    expect(second.decision).toBe('skip');
    if (second.decision !== 'skip') throw new Error('expected skip');
    expect(second.status).toBe('skipped_precheck');
    expect(second.run.tokensUsed).toBe(0);

    s.db
      .update(todo)
      .set({ phase: 'waiting_merge', hasChanges: true, v: 2 })
      .where(eq(todo.id, createdTodo.id))
      .run();
    const third = await admitAutomationTrigger(s.db, sched, { triggerKind: 'schedule', now: 3000 });
    expect(third.decision).toBe('wake');
    if (third.decision !== 'wake') throw new Error('expected wake');
    expect(third.wakeSnapshot?.digest).not.toBe(firstDigest);
    expect(lastCheckedWakeDigest(s.db, sched.id)).toBe(third.wakeSnapshot?.digest);

    const manual = await admitAutomationTrigger(s.db, sched, { triggerKind: 'manual', now: 4000 });
    expect(manual.decision).toBe('wake');
    if (manual.decision !== 'wake') throw new Error('expected manual wake');
    expect(manual.wakeSnapshot?.digest).toBe(third.wakeSnapshot?.digest);
  });

  test('a wake that failed did not look at the state, so the next one still runs', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'wake-failed-proj');
    const task = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'T', spec: 'x' })
    ).json()) as { id: string };
    const sched = createChiefSchedule(s, { id: 'sched-failed', threadId: 'thread-failed' });
    const fire = (now: number) =>
      admitAutomationTrigger(s.db, sched, { triggerKind: 'schedule', now });

    expect((await fire(1_000)).decision).toBe('wake');
    s.db.update(todo).set({ phase: 'waiting_merge', v: 2 }).where(eq(todo.id, task.id)).run();
    const changed = await fire(2_000);
    expect(changed.decision).toBe('wake');
    // The model was down: nobody saw the change.
    markAutomationRunWakeFailed(s.db, changed.run.id, 'the model service disconnected', 2_500);

    expect((await fire(3_000)).decision).toBe('wake');
    expect((await fire(4_000)).decision).toBe('skip');
  });

  test('injects live read-only state snapshot into scheduled coordinator wake prompt and skips unchanged fire', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'wake-inject-proj');
    await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Deploy Check',
      spec: 'Verify',
    });
    s.db
      .insert(machine)
      .values({
        id: 'machine-live-1',
        teamId: s.team.id,
        name: 'mac-mini-qa',
        online: true,
        kind: 'remote',
      })
      .run();
    const sched = createChiefSchedule(s, {
      id: 'sched-inject-1',
      threadId: 'thread-inject-1',
      prompt: 'Inspect health.',
      nextRunAt: Date.now() - 5_000,
    });
    const runner = createScheduleRunner(s.svc);

    const runThreadId = chiefAutomationThreadId(sched.id);
    await runner.runSchedule(sched, Date.now());
    const inputs1 = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, runThreadId))
      .all();
    expect(inputs1).toHaveLength(1);
    expect(inputs1[0]?.content ?? '').toContain('<live_state_snapshot digest="');
    expect(inputs1[0]?.content ?? '').toContain('Deploy Check');
    expect(inputs1[0]?.content ?? '').toContain('mac-mini-qa');

    if (inputs1[0] === undefined) throw new Error('missing coordinator input');
    consumeCoordinatorInput(s.db, inputs1[0].id);
    settleChiefActiveRun(s.db, runThreadId);
    const refreshed = s.db.select().from(schedule).where(eq(schedule.id, sched.id)).get();
    if (refreshed === undefined) throw new Error('missing schedule');
    await runner.runSchedule(refreshed, refreshed.nextRunAt ?? Date.now() + 86_400_000);
    expect(
      s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, runThreadId)).all(),
    ).toHaveLength(1);
    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, sched.id))
      .all();
    expect(runs.some((r) => r.status === 'skipped_precheck' && r.tokensUsed === 0)).toBe(true);
  });

  test('sibling negative control: independent schedules and project scopes do not cross-contaminate digests', async () => {
    const s = boot();
    const projA = await postProject(s.app, 'sibling-proj-a');
    const projB = await postProject(s.app, 'sibling-proj-b');
    const todoA = (await (
      await req(s.app, 'POST', `/api/projects/${projA}/todos`, { title: 'Sibling A', spec: 'A' })
    ).json()) as { id: string };
    await req(s.app, 'POST', `/api/projects/${projB}/todos`, { title: 'Sibling B', spec: 'B' });
    const schedA = createChiefSchedule(s, {
      id: 'sched-sib-a',
      threadId: 'thread-sib',
      projectId: projA,
    });
    const schedB = createChiefSchedule(s, {
      id: 'sched-sib-b',
      threadId: 'thread-sib',
      projectId: projB,
    });

    expect(
      (await admitAutomationTrigger(s.db, schedA, { triggerKind: 'schedule', now: 10 })).decision,
    ).toBe('wake');
    expect(lastCheckedWakeDigest(s.db, schedB.id)).toBeNull();
    expect(
      (await admitAutomationTrigger(s.db, schedB, { triggerKind: 'schedule', now: 20 })).decision,
    ).toBe('wake');

    s.db.update(todo).set({ phase: 'building', v: 2 }).where(eq(todo.id, todoA.id)).run();
    expect(
      (await admitAutomationTrigger(s.db, schedA, { triggerKind: 'schedule', now: 30 })).decision,
    ).toBe('wake');
    expect(
      (await admitAutomationTrigger(s.db, schedB, { triggerKind: 'schedule', now: 40 })).decision,
    ).toBe('skip');
  });

  test('seeded randomized interleaving preserves NoUnchangedWake, FreshSnapshot, and ZeroTokenSkip', async () => {
    const s = boot();
    const projA = await postProject(s.app, 'prop-proj-a');
    const projB = await postProject(s.app, 'prop-proj-b');
    const todoA = (await (
      await req(s.app, 'POST', `/api/projects/${projA}/todos`, { title: 'Prop A', spec: 'A' })
    ).json()) as { id: string };
    const todoB = (await (
      await req(s.app, 'POST', `/api/projects/${projB}/todos`, { title: 'Prop B', spec: 'B' })
    ).json()) as { id: string };
    s.db
      .insert(machine)
      .values({ id: 'prop-m1', teamId: s.team.id, name: 'prop-box', online: false, kind: 'remote' })
      .run();
    const schedA = createChiefSchedule(s, {
      id: 'sched-prop-a',
      threadId: 'thread-prop',
      projectId: projA,
    });
    const schedB = createChiefSchedule(s, {
      id: 'sched-prop-b',
      threadId: 'thread-prop',
      projectId: projB,
    });
    const schedules = [schedA, schedB];
    const lastDigest = new Map<string, string | null>([
      [schedA.id, null],
      [schedB.id, null],
    ]);
    const phases = ['todo', 'building', 'waiting_merge', 'needs_input', 'done'] as const;
    let seed = 0x5f3759df;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    let online = false;
    let verA = 1;
    let verB = 1;

    for (let i = 0; i < 40; i++) {
      const op = nextRand() % 5;
      if (op === 0) {
        verA += 1;
        s.db
          .update(todo)
          .set({ phase: phases[verA % phases.length], v: verA })
          .where(eq(todo.id, todoA.id))
          .run();
      } else if (op === 1) {
        verB += 1;
        s.db
          .update(todo)
          .set({ phase: phases[verB % phases.length], v: verB })
          .where(eq(todo.id, todoB.id))
          .run();
      } else if (op === 2) {
        online = !online;
        s.db.update(machine).set({ online }).where(eq(machine.id, 'prop-m1')).run();
      } else {
        const target = schedules[nextRand() % schedules.length]!;
        const live = captureCoordinatorWakeSnapshot(s.db, {
          teamId: s.team.id,
          projectId: target.projectId,
        });
        const prev = lastDigest.get(target.id) ?? null;
        const triggerKind = op === 3 ? 'schedule' : 'manual';
        const res = await admitAutomationTrigger(s.db, target, {
          triggerKind,
          now: 10_000 + i * 100,
        });
        if (triggerKind === 'schedule' && prev !== null && prev === live.digest) {
          expect(res.decision).toBe('skip');
          if (res.decision === 'skip') {
            expect(res.status).toBe('skipped_precheck');
            expect(res.run.tokensUsed).toBe(0);
          }
        } else {
          expect(res.decision).toBe('wake');
          if (res.decision === 'wake') {
            expect(res.wakeSnapshot?.digest).toBe(live.digest);
            const injected = injectCoordinatorWakeSnapshot('Check status.', res.wakeSnapshot!);
            expect(injected).toContain(`digest="${live.digest}"`);
            expect(injectCoordinatorWakeSnapshot(injected, res.wakeSnapshot!)).toBe(injected);
          }
          lastDigest.set(target.id, live.digest);
        }
      }
    }
  });
});
