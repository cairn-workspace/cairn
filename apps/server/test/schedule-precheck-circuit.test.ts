import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  automationRun,
  chiefThread,
  notification,
  project,
  schedule,
  session,
  todo,
} from '../src/db/schema.js';
import { admitAutomationTrigger } from '../src/services/automation-pipeline.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import { createScheduler, DISPATCH_CIRCUIT_BREAK_FAILURES } from '../src/services/scheduler.js';
import { recordScheduleFailure } from '../src/services/schedules.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedSessionRoute,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('Area 3: Zero-Token Precheck Gate + skipIfRunning + 3-Strike Circuit Breaker', () => {
  test('manual trigger bypasses precheckCommand while scheduled trigger records skipped_precheck with 0 tokens', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'precheck-manual-bypass');
    const todo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Precheck target',
        spec: 'Check repo before waking',
      })
    ).json()) as { id: string };

    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: todo.id,
        kind: 'once',
        at: Date.now() + 60_000,
        precheckCommand: 'exit 1',
      })
    ).json()) as { id: string };

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    const scheduledAdmission = await admitAutomationTrigger(s.db, row, {
      triggerKind: 'schedule',
      triggerKey: 'sched-1',
    });
    expect(scheduledAdmission.decision).toBe('skip');
    expect(scheduledAdmission.run.status).toBe('skipped_precheck');
    expect(scheduledAdmission.run.tokensUsed).toBe(0);

    const manualAdmission = await admitAutomationTrigger(s.db, row, {
      triggerKind: 'manual',
      triggerKey: 'manual:1',
    });
    expect(manualAdmission.decision).toBe('wake');
  });

  test('precheck runs in the hosted repo directory the scheduled worker uses', async () => {
    const s = boot();
    const machineId = insertMachine(s);
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    seedSessionRoute(s);
    const now = Date.now();

    const projectId = await postProject(s.app, 'precheck-hosted', { repoKind: 'hosted' });
    const projectRow = s.db.select().from(project).where(eq(project.id, projectId)).get();
    expect(projectRow?.localPath).toBeNull();
    expect(projectRow?.repoName).not.toBeNull();
    const hostedDir = join(s.reposDir, s.team.id, `${projectRow!.repoName}.git`);
    // A working clone at the hosted path has .git; the bare repository that
    // provisioning creates does not, so stand the marker up where the worker runs.
    mkdirSync(join(hostedDir, '.git'), { recursive: true });

    const todo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Precheck hosted target',
        spec: 'Check the hosted clone before waking',
      })
    ).json()) as { id: string };

    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: todo.id,
        kind: 'once',
        at: now + 60_000,
        precheckCommand: 'test -d .git',
      })
    ).json()) as { id: string };
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();

    const scheduler = createScheduler(
      { ...s.svc } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    await scheduler.tick(now);

    const run = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, created.id))
      .get();
    expect(run?.precheckExitCode).toBe(0);
    expect(run?.status).toBe('started');
    scheduler.stop();
  });

  test('skipIfRunning prevents overlapping dispatch when chief thread already has an active run', async () => {
    const s = boot();
    const now = Date.now();
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chiefRow);

    const res = await req(s.app, 'POST', '/api/schedules', {
      chiefThreadId: thread.id,
      kind: 'cron',
      cron: '* * * * *',
      prompt: 'Check status',
      skipIfRunning: true,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; skipIfRunning?: boolean };
    expect(created.skipIfRunning).toBe(true);

    // Mark schedule due now and thread busy with an activeRun
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { stepId: 'running-step', phase: 'thinking', startedAt: now - 5_000 } })
      .where(eq(chiefThread.id, thread.id))
      .run();

    const scheduler = createScheduler(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );

    await scheduler.tick(now);

    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, created.id))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped_running', tokensUsed: 0 });
    expect(runs[0]?.finishedAt).not.toBeNull();

    const updated = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(updated.nextRunAt).toBeGreaterThan(now);
    expect(updated.lastRunStatus).toBe('skipped_running');
    scheduler.stop();
  });

  test('skipIfRunning records a skipped_running run for a busy worker target', async () => {
    const s = boot();
    const now = Date.now();
    const projectId = await postProject(s.app, 'skip-worker-history');
    const target = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Busy worker target',
        spec: 'Stay busy while the schedule fires',
      })
    ).json()) as { id: string };
    const machineId = insertMachine(s);
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const workerId = 'worker-skip-history';
    s.db
      .insert(session)
      .values({
        id: workerId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId,
        status: 'active',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .update(todo)
      .set({ latestBuildId: workerId, phase: 'building' })
      .where(eq(todo.id, target.id))
      .run();

    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: target.id,
        kind: 'cron',
        cron: '* * * * *',
        prompt: 'Check the worker',
        skipIfRunning: true,
      })
    ).json()) as { id: string };
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();

    const scheduler = createScheduler(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    await scheduler.tick(now);

    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, created.id))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped_running', tokensUsed: 0 });
    expect(runs[0]?.finishedAt).not.toBeNull();

    const updated = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(updated.nextRunAt).toBeGreaterThan(now);
    expect(updated.lastRunStatus).toBe('skipped_running');
    scheduler.stop();
  });

  test('3-strike circuit breaker auto-pauses schedule and notifies Owner on 3 consecutive failures', async () => {
    expect(DISPATCH_CIRCUIT_BREAK_FAILURES).toBe(3);
    const s = boot();
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chiefRow);

    const res = await req(s.app, 'POST', '/api/schedules', {
      chiefThreadId: thread.id,
      kind: 'cron',
      cron: '*/5 * * * *',
      prompt: 'Run check',
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };

    const deps = s.svc;
    recordScheduleFailure(deps, created.id, 'ECONNRESET: timeout 1', 1_000);
    recordScheduleFailure(deps, created.id, 'ECONNRESET: timeout 2', 2_000);
    let row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.enabled).toBe(true);
    expect(row.consecutiveFailures).toBe(2);

    recordScheduleFailure(deps, created.id, 'ECONNRESET: timeout 3', 3_000);
    row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.enabled).toBe(false);
    expect(row.pausedReason).toBe('retry_cap');
    expect(row.consecutiveFailures).toBe(3);

    const notices = s.db.select().from(notification).all();
    expect(
      notices.some((n) => JSON.stringify(n).includes('paused after 3 consecutive failures')),
    ).toBe(true);
  });
});
