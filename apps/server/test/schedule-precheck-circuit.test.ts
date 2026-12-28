import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES } from '@cairn/shared';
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
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { ensureAutomationChiefThread } from '../src/services/schedules/automation-conversation.js';
import { admitAutomationTrigger } from '../src/services/schedules/automation-pipeline.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import {
  finishScheduledStep,
  recordScheduleFailure,
  setScheduleEnabled,
  updateSchedule,
} from '../src/services/schedules/schedules.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedTaskModel,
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
    seedTaskModel(s);
    const now = Date.now();

    const projectId = 'precheck-hosted-project';
    s.db
      .insert(project)
      .values({
        id: projectId,
        name: 'precheck-hosted',
        teamId: s.team.id,
        repoKind: 'hosted',
        repoName: 'precheck-hosted',
      })
      .run();
    const hostedDir = join(s.reposDir, s.team.id, 'precheck-hosted.git');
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
      cron: '*/5 * * * *',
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
    const schedRow = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    const targetThread = s.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, thread.id))
      .get()!;
    const runThread = ensureAutomationChiefThread(s.db, schedRow, targetThread, now);
    s.db
      .update(chiefThread)
      .set({ activeRun: { stepId: 'running-step', phase: 'thinking', startedAt: now - 5_000 } })
      .where(eq(chiefThread.id, runThread))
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
        cron: '*/5 * * * *',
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

  test('skipIfRunning on a webhook target clears the armed slot instead of replaying it', async () => {
    const s = boot();
    const now = Date.now();
    const projectId = await postProject(s.app, 'skip-webhook-slot');
    const target = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Busy webhook target',
        spec: 'Stay busy while the webhook fires',
      })
    ).json()) as { id: string };
    const machineId = insertMachine(s);
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const workerId = 'worker-skip-webhook';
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
        kind: 'webhook',
        prompt: 'Check the busy worker',
        skipIfRunning: true,
      })
    ).json()) as { id: string; webhookToken: string };
    const delivery = await req(s.app, 'POST', `/api/webhook/schedule/${created.webhookToken}`, {
      method: 'POST',
      headers: { 'x-cairn-delivery': 'skip-delivery-1' },
    });
    expect(delivery.status).toBe(202);

    const armed = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    const scheduler = createScheduler(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    await scheduler.tick(armed.nextRunAt!);

    const updated = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(updated.nextRunAt).toBeNull();
    expect(updated.lastRunStatus).toBe('skipped_running');

    await scheduler.tick(armed.nextRunAt! + 60_000);
    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, created.id))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped_running', tokensUsed: 0 });
    scheduler.stop();
  });

  test('skipIfRunning on a wait timeout disables the schedule after one skip', async () => {
    const s = boot();
    const now = Date.now();
    const projectId = await postProject(s.app, 'skip-timeout-slot');
    const target = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Busy timeout target',
        spec: 'Stay busy until the wait timeout',
      })
    ).json()) as { id: string };
    const machineId = insertMachine(s);
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const workerId = 'worker-skip-timeout';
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
        kind: 'webhook',
        prompt: 'Wait then check the busy worker',
        skipIfRunning: true,
        triggerSpec: { wait: { timeoutMs: 60_000 } },
      })
    ).json()) as { id: string };

    const scheduled = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    const scheduler = createScheduler(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );
    await scheduler.tick(scheduled.nextRunAt!);

    const updated = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(updated.nextRunAt).toBeNull();
    expect(updated.enabled).toBe(false);
    expect(updated.lastRunStatus).toBe('skipped_running');

    await scheduler.tick(scheduled.nextRunAt! + 60_000);
    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, created.id))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'skipped_running', tokensUsed: 0 });
    scheduler.stop();
  });

  test('a skip recorded during a run does not consume the circuit-breaker status', async () => {
    const s = boot();
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chiefRow);
    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        chiefThreadId: thread.id,
        kind: 'cron',
        cron: '*/5 * * * *',
        prompt: 'Run check',
        skipIfRunning: true,
      })
    ).json()) as { id: string };

    const now = Date.now();
    const stepId = 'step-under-run';
    s.db
      .update(schedule)
      .set({ consecutiveFailures: 2, lastRunStepId: stepId })
      .where(eq(schedule.id, created.id))
      .run();
    const failedRunId = 'run-failed-under-cap';
    const skippedRunId = 'run-skipped-during-cap';
    s.db
      .insert(automationRun)
      .values({
        id: failedRunId,
        scheduleId: created.id,
        teamId: s.team.id,
        triggerKind: 'schedule',
        triggerKey: null,
        status: 'failed',
        tokensUsed: 0,
        sessionId: stepId,
        createdAt: now - 1_000,
        finishedAt: now,
      })
      .run();
    s.db
      .insert(automationRun)
      .values({
        id: skippedRunId,
        scheduleId: created.id,
        teamId: s.team.id,
        triggerKind: 'schedule',
        triggerKey: null,
        status: 'skipped_running',
        tokensUsed: 0,
        sessionId: null,
        createdAt: now,
        finishedAt: now,
      })
      .run();

    recordScheduleFailure(s.svc, created.id, 'ECONNRESET: timeout 3', now + 1, stepId);

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.pausedReason).toBe('retry_cap');
    const failedRun = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.id, failedRunId))
      .get()!;
    const skippedRun = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.id, skippedRunId))
      .get()!;
    expect(failedRun.status).toBe('paused_retry_cap');
    expect(skippedRun.status).toBe('skipped_running');
  });

  test('the retry cap marks only its own schedule run when another schedule steered the same session', async () => {
    const s = boot();
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chiefRow);
    const mk = async () =>
      (await (
        await req(s.app, 'POST', '/api/schedules', {
          chiefThreadId: thread.id,
          kind: 'cron',
          cron: '*/5 * * * *',
          prompt: 'Run check',
        })
      ).json()) as { id: string };
    const s1 = await mk();
    const s2 = await mk();
    const now = Date.now();
    const sharedSession = 'shared-worker-session';
    s.db
      .update(schedule)
      .set({ consecutiveFailures: 2, lastRunStepId: sharedSession })
      .where(eq(schedule.id, s1.id))
      .run();
    const insertRun = (
      id: string,
      scheduleId: string,
      status: 'failed' | 'completed',
      createdAt: number,
    ) =>
      s.db
        .insert(automationRun)
        .values({
          id,
          scheduleId,
          teamId: s.team.id,
          triggerKind: 'schedule',
          triggerKey: null,
          status,
          tokensUsed: 0,
          sessionId: sharedSession,
          createdAt,
          finishedAt: createdAt,
        })
        .run();
    insertRun('run-s1', s1.id, 'failed', now - 1_000);
    insertRun('run-s2', s2.id, 'completed', now);

    recordScheduleFailure(s.svc, s1.id, 'ECONNRESET: timeout 3', now + 1, sharedSession);

    const status = (id: string) =>
      s.db.select().from(automationRun).where(eq(automationRun.id, id)).get()!.status;
    expect(status('run-s1')).toBe('paused_retry_cap');
    expect(status('run-s2')).toBe('completed');
  });

  test('3-strike circuit breaker auto-pauses schedule and notifies Owner on 3 consecutive failures', async () => {
    expect(AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES).toBe(3);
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

  test('a failed chief turn counts once, so two failures stay enabled at consecutiveFailures=2', async () => {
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

    const failThroughChiefStep = (stepId: string, error: string): void => {
      s.db
        .insert(automationRun)
        .values({
          id: `run-${stepId}`,
          scheduleId: created.id,
          teamId: s.team.id,
          threadId: thread.id,
          triggerKind: 'schedule',
          triggerKey: null,
          status: 'started',
          precheckExitCode: null,
          precheckOutput: null,
          tokensUsed: 0,
          causedByAutomationId: null,
          error: null,
          sessionId: stepId,
          createdAt: Date.now(),
          startedAt: Date.now(),
          finishedAt: null,
        })
        .run();
      s.db
        .update(schedule)
        .set({ lastRunStepId: stepId, lastRunStatus: 'started' })
        .where(eq(schedule.id, created.id))
        .run();
      finishScheduledStep(
        s.svc,
        { id: stepId, buildId: thread.id, kind: 'chief' },
        { status: 'failed', error },
      );
    };

    failThroughChiefStep('chief-step-1', 'ECONNRESET: timeout 1');
    failThroughChiefStep('chief-step-2', 'ECONNRESET: timeout 2');

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.enabled).toBe(true);
    expect(row.consecutiveFailures).toBe(2);
    expect(row.pausedReason).toBeNull();
    expect(row.retryNotBefore).toBeGreaterThan(0);
  });

  test('a precheck without an explicit timeout stores the 60 s default', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'precheck-default-timeout');
    const todo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Default timeout target',
        spec: 'Check repo before waking',
      })
    ).json()) as { id: string };

    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: todo.id,
        kind: 'once',
        at: Date.now() + 60_000,
        precheckCommand: 'exit 0',
      })
    ).json()) as { id: string; precheckTimeoutMs: number };

    expect(created.precheckTimeoutMs).toBe(60_000);
  });

  test('a once worker schedule retries after the 5 minute backoff instead of stalling with nextRunAt=null', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'once-retry', { localPath: s.homeDir });
    const todo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Once retry target',
        spec: 'Retry after a failed run',
      })
    ).json()) as { id: string };

    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: todo.id,
        kind: 'once',
        at: Date.now() + 60_000,
      })
    ).json()) as { id: string };

    // Dispatching a once worker schedule clears nextRunAt, so the failure is
    // the only thing that can arm the retry.
    s.db
      .update(schedule)
      .set({ nextRunAt: null, lastRunStatus: 'started', lastRunStepId: 'worker-sess-1' })
      .where(eq(schedule.id, created.id))
      .run();

    const deps = s.svc;
    recordScheduleFailure(deps, created.id, 'OAR worker session failed', 1_000);
    let row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.enabled).toBe(true);
    expect(row.consecutiveFailures).toBe(1);
    expect(row.retryNotBefore).toBe(1_000 + 5 * 60_000);
    expect(row.nextRunAt).toBe(row.retryNotBefore);

    recordScheduleFailure(deps, created.id, 'OAR worker session failed', 2_000);
    row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.enabled).toBe(true);
    expect(row.consecutiveFailures).toBe(2);
    expect(row.nextRunAt).not.toBeNull();
    expect(row.nextRunAt!).toBeLessThanOrEqual(row.retryNotBefore!);

    recordScheduleFailure(deps, created.id, 'OAR worker session failed', 3_000);
    row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(row.enabled).toBe(false);
    expect(row.pausedReason).toBe('retry_cap');
    expect(row.consecutiveFailures).toBe(3);
  });

  test('resuming a paused schedule clears the failure streak on every resume path', async () => {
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
    const rowOf = () => s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    const failToPause = (at: number): void => {
      s.db
        .update(schedule)
        .set({ consecutiveFailures: AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES - 1 })
        .where(eq(schedule.id, created.id))
        .run();
      recordScheduleFailure(deps, created.id, 'ECONNRESET: timeout', at);
      expect(rowOf().pausedReason).toBe('retry_cap');
    };

    failToPause(1_000);
    const patched = await req(s.app, 'PATCH', `/api/schedules/${created.id}`, { enabled: true });
    expect(patched.status).toBe(200);
    expect(rowOf()).toMatchObject({ enabled: true, consecutiveFailures: 0, retryCount: 0 });

    recordScheduleFailure(deps, created.id, 'ECONNRESET: timeout', 2_000);
    expect(rowOf()).toMatchObject({ enabled: true, consecutiveFailures: 1 });

    failToPause(3_000);
    setScheduleEnabled(deps, created.id, { enabled: true }, s.team.id);
    expect(rowOf()).toMatchObject({ enabled: true, consecutiveFailures: 0, retryCount: 0 });

    failToPause(5_000);
    const updated = updateSchedule(deps, created.id, {
      kind: 'cron',
      cron: '*/5 * * * *',
      prompt: 'Run check',
      enabled: true,
      teamId: s.team.id,
    });
    expect(updated?.record).toMatchObject({ enabled: true, consecutiveFailures: 0, retryCount: 0 });
  });

  test('two due prechecks run concurrently so one tick finishes them in about 2 s, not 4 s', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'precheck-concurrent', { localPath: s.homeDir });
    const scheduleIds: string[] = [];
    for (const n of [1, 2]) {
      const todo = (await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
          title: `Parallel precheck ${n}`,
          spec: 'Check repo before waking',
        })
      ).json()) as { id: string };
      const created = (await (
        await req(s.app, 'POST', '/api/schedules', {
          todoId: todo.id,
          kind: 'once',
          at: Date.now() + 60_000,
          precheckCommand: 'sleep 2; exit 1',
        })
      ).json()) as { id: string };
      scheduleIds.push(created.id);
    }

    const now = Date.now();
    for (const id of scheduleIds) {
      s.db
        .update(schedule)
        .set({ nextRunAt: now - 1_000 })
        .where(eq(schedule.id, id))
        .run();
    }

    const scheduler = createScheduler(
      {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      } as unknown as Parameters<typeof createScheduler>[0],
      { tickMs: 60_000 },
    );

    const started = Date.now();
    await scheduler.tick(now);
    const elapsed = Date.now() - started;
    scheduler.stop();

    const runs = s.db
      .select()
      .from(automationRun)
      .all()
      .filter((run) => scheduleIds.includes(run.scheduleId));
    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.status === 'skipped_precheck')).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
  });
});
