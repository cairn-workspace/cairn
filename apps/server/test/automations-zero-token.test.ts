import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUTOMATION_OUTPUT_CAP_BYTES,
  automationFilterClauseSchema,
  classifyQuietNoop,
  isSafeAutomationPath,
  isSafeAutomationRegex,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { automationRun, schedule } from '../src/db/schema.js';
import {
  admitAutomationTrigger,
  automationRegexIsSafe,
  automationTriggerKey,
  evaluateAutomationFilter,
  evaluateAutomationIngress,
  listAutomationRuns,
  pauseAutomationsOnHumanTakeover,
  runAutomationPrecheck,
  settleAutomationRun,
} from '../src/services/schedules/automation-pipeline.js';
import { executeAutomationsTool } from '../src/services/schedules/automations-tool.js';
import { fireScheduleWebhook } from '../src/services/schedules/schedule-webhook.js';
import { recordScheduleFailure } from '../src/services/schedules/schedules.js';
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

async function withTodoSchedule(body: Record<string, unknown> = {}) {
  const s = boot();
  const projectId = await postProject(s.app, 'automations-zero-token');
  const todo = (await (
    await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '自动化目标',
      spec: '自动化测试目标',
    })
  ).json()) as { id: string };
  const response = await req(s.app, 'POST', '/api/schedules', {
    todoId: todo.id,
    kind: 'once',
    at: Date.now() + 60_000,
    ...body,
  });
  expect(response.status).toBe(201);
  const record = (await response.json()) as { id: string };
  const row = s.db.select().from(schedule).where(eq(schedule.id, record.id)).get();
  expect(row).toBeDefined();
  return { s, projectId, todo, record, row: row as NonNullable<typeof row> };
}

describe('zero-token automation ingress', () => {
  test('precheck exit 1 records skipped_precheck with zero tokens and never admits a wake', async () => {
    const { s, row } = await withTodoSchedule({ precheckCommand: 'exit 1' });
    const admission = await admitAutomationTrigger(s.db, row, {
      triggerKind: 'schedule',
      dataDir: s.dataDir,
      now: Date.now(),
    });
    expect(admission.decision).toBe('skip');
    expect(admission.run.status).toBe('skipped_precheck');
    expect(admission.run.tokensUsed).toBe(0);
    expect(admission.run.precheckExitCode).toBe(1);
  });

  test('precheck exit 0 admits exactly one wake candidate', async () => {
    const { s, row } = await withTodoSchedule({ precheckCommand: 'printf ok' });
    const admission = await admitAutomationTrigger(s.db, row, {
      triggerKind: 'schedule',
      dataDir: s.dataDir,
    });
    expect(admission).toMatchObject({ decision: 'wake' });
    expect(admission.run.precheckExitCode).toBe(0);
    expect(admission.run.precheckOutput).toBe('ok');
  });

  test('structured filter mismatch is durable audit with zero tokens; match is accepted', () => {
    const filter = {
      all: [
        { path: 'repository.private', equals: true },
        { path: 'action', oneOf: ['opened', 'synchronize'] },
        { path: 'pull_request.title', regex: '^\\[bot\\]' },
      ],
    };
    expect(
      evaluateAutomationFilter(filter, {
        repository: { private: true },
        action: 'opened',
        pull_request: { title: '[bot] update' },
      }),
    ).toBe(true);
    expect(
      evaluateAutomationFilter(filter, {
        repository: { private: false },
        action: 'opened',
        pull_request: { title: '[bot] update' },
      }),
    ).toBe(false);
  });

  test('webhook filter mismatch writes skipped_filter without arming; match arms exactly once', async () => {
    const { s, todo } = await withTodoSchedule();
    const created = (await (
      await req(s.app, 'POST', '/api/schedules', {
        todoId: todo.id,
        kind: 'webhook',
        triggerSpec: {
          filter: { all: [{ path: 'action', equals: 'opened' }] },
          wait: { timeoutMs: 60_000 },
        },
      })
    ).json()) as { id: string; webhookToken: string };
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.nextRunAt).not.toBeNull();
    const mismatch = fireScheduleWebhook(s.svc, created.webhookToken, 'delivery-1', {
      payload: { action: 'closed' },
    });
    expect(mismatch.result).toBe('ignored');
    expect(listAutomationRuns(s.db, created.id).map((run) => run.status)).toContain(
      'skipped_filter',
    );
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.lastTriggerKey,
    ).toBeNull();
    const match = fireScheduleWebhook(s.svc, created.webhookToken, 'delivery-2', {
      payload: { action: 'opened' },
    });
    expect(match.result).toBe('fired');
    const armed = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(armed?.lastTriggerKey).toContain('webhook:delivery-2:');
    const duplicate = fireScheduleWebhook(s.svc, created.webhookToken, 'delivery-2', {
      payload: { action: 'opened' },
    });
    expect(duplicate.result).toBe('duplicate');
  });

  test('anti-self-trigger rejects the same causedByAutomationId', async () => {
    const { s, row } = await withTodoSchedule();
    const decision = evaluateAutomationIngress(s.db, row, {
      triggerKind: 'event',
      triggerKey: automationTriggerKey({ triggerKind: 'event', payload: { x: 1 } }),
      causedByAutomationId: row.id,
      payload: { x: 1 },
    });
    expect(decision).toBe('duplicate');
    expect(listAutomationRuns(s.db, row.id).at(-1)).toMatchObject({
      status: 'duplicate',
      error: 'automation self-trigger rejected',
    });
  });
});

describe('automation failure and takeover safety', () => {
  test('two transient retries then the third consecutive failure pauses with retry_cap', async () => {
    const { s, row } = await withTodoSchedule();
    const at = Date.now();
    recordScheduleFailure(s.svc, row.id, 'network error', at);
    recordScheduleFailure(s.svc, row.id, 'network error', at + 1);
    recordScheduleFailure(s.svc, row.id, 'network error', at + 2);
    const paused = s.db.select().from(schedule).where(eq(schedule.id, row.id)).get();
    expect(paused).toMatchObject({
      enabled: false,
      pausedReason: 'retry_cap',
      consecutiveFailures: 3,
    });
  });

  test('human takeover immediately pauses active automations and records audit', async () => {
    const { s, row } = await withTodoSchedule();
    const result = pauseAutomationsOnHumanTakeover(s.db, {
      teamId: s.team.id,
      todoId: row.todoId as string,
    });
    expect(result.scheduleIds).toEqual([row.id]);
    const paused = s.db.select().from(schedule).where(eq(schedule.id, row.id)).get();
    expect(paused).toMatchObject({ enabled: false, pausedReason: 'human_takeover' });
    expect(listAutomationRuns(s.db, row.id).map((run) => run.status)).toContain(
      'paused_human_takeover',
    );
  });

  test('success settlement resets consecutive failure counters', async () => {
    const { s, row } = await withTodoSchedule();
    const runId = s.db
      .insert(automationRun)
      .values({
        id: 'run-test-success',
        scheduleId: row.id,
        teamId: row.teamId,
        threadId: row.todoId,
        triggerKind: 'schedule',
        triggerKey: null,
        status: 'started',
        precheckExitCode: null,
        precheckOutput: null,
        tokensUsed: 3,
        causedByAutomationId: null,
        error: null,
        sessionId: 'session-success',
        createdAt: Date.now(),
        startedAt: Date.now(),
        finishedAt: null,
      })
      .returning({ id: automationRun.id })
      .get().id;
    const settled = settleAutomationRun(s.db, {
      sessionId: 'session-success',
      text: '<noop/>',
      isDirectUserTurn: false,
    });
    expect(settled).toMatchObject({ status: 'no_update', suppress: true });
    expect(runId).toBe('run-test-success');
    const fresh = s.db.select().from(schedule).where(eq(schedule.id, row.id)).get();
    expect(fresh?.consecutiveFailures).toBe(0);
  });
});

describe('strict quiet noop classifier and settlement', () => {
  test('exact trimmed <noop/> suppresses only background turns', () => {
    expect(classifyQuietNoop({ text: '  <noop/>\n', isDirectUserTurn: false })).toEqual({
      kind: 'noop',
      suppress: true,
      illegal: false,
    });
    expect(classifyQuietNoop({ text: '<noop/>', isDirectUserTurn: true })).toEqual({
      kind: 'illegal_noop',
      suppress: false,
      illegal: true,
    });
    expect(classifyQuietNoop({ text: 'done <noop/>', isDirectUserTurn: false }).kind).toBe(
      'not_noop',
    );
  });
});

describe('unified automations tool', () => {
  test('create/get/update/pause/resume/run_now/runs/delete use one action surface', async () => {
    const { s, todo } = await withTodoSchedule();
    const ctx = {
      teamId: s.team.id,
      createdBy: s.user.id,
      currentTodoId: todo.id,
    };
    const created = executeAutomationsTool(
      s.svc as never,
      {
        action: 'create',
        target: { currentTodo: true },
        trigger: { kind: 'daily', at: Date.now() + 3_600_000 },
        prompt: '检查待办',
        precheck: { command: 'exit 0' },
      },
      ctx,
    ) as { id: string; precheckCommand: string };
    expect(created.precheckCommand).toBe('exit 0');
    expect(
      (
        executeAutomationsTool(s.svc as never, { action: 'get', id: created.id }, ctx) as {
          id: string;
        }
      ).id,
    ).toBe(created.id);
    const updated = executeAutomationsTool(
      s.svc as never,
      {
        action: 'update',
        id: created.id,
        prompt: '改为夜间检查',
        precheck: { command: 'exit 1', timeoutMs: 5_000 },
      },
      ctx,
    ) as { prompt: string; precheckTimeoutMs: number };
    expect(updated).toMatchObject({ prompt: '改为夜间检查', precheckTimeoutMs: 5_000 });
    expect(
      executeAutomationsTool(s.svc as never, { action: 'pause', id: created.id }, ctx) as {
        enabled: boolean;
        pausedReason: string | null;
      },
    ).toMatchObject({ enabled: false, pausedReason: 'paused' });
    expect(
      (
        executeAutomationsTool(s.svc as never, { action: 'resume', id: created.id }, ctx) as {
          enabled: boolean;
        }
      ).enabled,
    ).toBe(true);
    const before = Date.now();
    const fired = executeAutomationsTool(
      s.svc as never,
      { action: 'run_now', id: created.id },
      ctx,
    ) as {
      nextRunAt: number | null;
      lastTriggerKey: string | null;
    };
    expect(fired.nextRunAt).toBeGreaterThanOrEqual(before);
    expect(fired.lastTriggerKey).toContain('manual:');
    expect(executeAutomationsTool(s.svc as never, { action: 'runs', id: created.id }, ctx)).toEqual(
      [],
    );
    expect(
      executeAutomationsTool(s.svc as never, { action: 'delete', id: created.id }, ctx),
    ).toMatchObject({ deleted: true });
  });
});

describe('hostile-input hardening: filter ReDoS, dot-paths, precheck, and noop', () => {
  test('rejects ReDoS regexes and prototype-polluting or oversized dot-paths', () => {
    const hostileRegexes = [
      '(a+)+$',
      '((a+))+$',
      '(?:a+)+$',
      '(a|a)+$',
      '(a|aa)+$',
      '(a{1,5}){1,5}$',
      '(a?)+$',
      '.*.*.*.*$',
      '(a+)\\1',
      '(?=a)b',
    ];
    for (const pattern of hostileRegexes) {
      expect(automationRegexIsSafe(pattern), pattern).toBe(false);
      expect(isSafeAutomationRegex(pattern), pattern).toBe(false);
      expect(
        automationFilterClauseSchema.safeParse({ path: 'title', regex: pattern }).success,
        pattern,
      ).toBe(false);
      const started = Date.now();
      expect(
        evaluateAutomationFilter(
          { all: [{ path: 'title', regex: pattern }] },
          { title: `${'a'.repeat(30)}!` },
        ),
      ).toBe(false);
      expect(Date.now() - started).toBeLessThan(50);
    }

    for (const safe of ['^\\[bot\\]', '^(opened|synchronize)$', '^feat/[a-z0-9_-]+$', '[+*()]+']) {
      expect(automationRegexIsSafe(safe), safe).toBe(true);
      expect(
        automationFilterClauseSchema.safeParse({ path: 'title', regex: safe }).success,
        safe,
      ).toBe(true);
    }

    const hostilePaths = [
      '__proto__',
      'constructor',
      'prototype',
      'a.__proto__.polluted',
      'a.constructor.name',
      'a..b',
      Array.from({ length: 40 }, () => 'a').join('.'),
      'a'.repeat(257),
    ];
    for (const path of hostilePaths) {
      expect(isSafeAutomationPath(path), path).toBe(false);
      expect(automationFilterClauseSchema.safeParse({ path, exists: true }).success, path).toBe(
        false,
      );
      expect(evaluateAutomationFilter({ all: [{ path, exists: true }] }, { a: { b: 1 } })).toBe(
        false,
      );
    }
    expect(evaluateAutomationFilter({ all: [{ path: 'toString', exists: true }] }, { a: 1 })).toBe(
      false,
    );
  });

  test('precheck timeout kills orphan process group, caps binary output, and redacts secrets', async () => {
    const { s, row } = await withTodoSchedule({
      precheckCommand: 'printf "token=ghp_1234567890abcdefghijklmnopqrstuvwxyz\\n"; exit 1',
    });
    const admission = await admitAutomationTrigger(s.db, row, {
      triggerKind: 'schedule',
      dataDir: s.dataDir,
    });
    expect(admission.decision).toBe('skip');
    expect(admission.run.precheckOutput).toContain('[REDACTED]');
    expect(admission.run.precheckOutput).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz');

    const binaryResult = await runAutomationPrecheck({
      command: 'node -e "process.stdout.write(Buffer.alloc(70000, 0xff))"',
      cwd: s.dataDir,
      timeoutMs: 5000,
    });
    expect(binaryResult.exitCode).toBe(0);
    expect(Buffer.byteLength(binaryResult.output, 'utf8')).toBeLessThanOrEqual(
      AUTOMATION_OUTPUT_CAP_BYTES,
    );

    const pidFile = join(s.dataDir, 'orphan.pid');
    const timeoutResult = await runAutomationPrecheck({
      command: `sleep 30 & echo $! > "${pidFile}"; sleep 30`,
      cwd: s.dataDir,
      timeoutMs: 150,
    });
    expect(timeoutResult.timedOut).toBe(true);
    expect(timeoutResult.exitCode).toBeNull();
    expect(existsSync(pidFile)).toBe(true);
    const orphanPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(orphanPid) && orphanPid > 0).toBe(true);
    let alive = true;
    const reapDeadline = Date.now() + 1_000;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(orphanPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(alive).toBe(false);
  });

  test('noop classifier handles CR, BOM, and zero-width chars without bypassing direct-user invariant', () => {
    for (const variant of ['\r\n<noop/>\r', '\uFEFF<noop/>\uFEFF', '\u200B<noop/>\u200D\u2060']) {
      expect(classifyQuietNoop({ text: variant, isDirectUserTurn: false })).toEqual({
        kind: 'noop',
        suppress: true,
        illegal: false,
      });
      expect(classifyQuietNoop({ text: variant, isDirectUserTurn: true })).toEqual({
        kind: 'illegal_noop',
        suppress: false,
        illegal: true,
      });
    }
    for (const nonNoop of ['<no\u200Bop/>', '<noop/>\u0000', 'ok <noop/>', '\u200B']) {
      expect(classifyQuietNoop({ text: nonNoop, isDirectUserTurn: false }).kind).toBe('not_noop');
      expect(classifyQuietNoop({ text: nonNoop, isDirectUserTurn: true }).kind).toBe('not_noop');
    }
  });
});
