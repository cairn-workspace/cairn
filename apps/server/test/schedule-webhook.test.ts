import { chiefBackgroundThreadId } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { Db } from '../src/db/client.js';
import { automationRun, chiefThread, project, schedule, team, todo } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { createScheduleWebhookRoutes } from '../src/routes/schedule-webhook.js';
import { fireScheduleWebhook } from '../src/state/schedules/schedule-webhook.js';
import { setScheduleClockListener } from '../src/state/schedules/schedules.js';
import { TeamStreamHub } from '../src/system/events.js';
import { openMemoryDb } from './test-db.js';

function setupFixture() {
  const db = openMemoryDb();
  const hub = new TeamStreamHub();
  const now = 1_700_000_000_000;
  let clockTicks = 0;
  setScheduleClockListener(db, () => {
    clockTicks += 1;
  });

  db.insert(team)
    .values([
      { id: 'team-a', name: 'Team A', createdAt: now },
      { id: 'team-b', name: 'Team B', createdAt: now },
    ])
    .run();

  db.insert(project)
    .values([
      { id: 'proj-a', name: 'Project A', teamId: 'team-a' },
      { id: 'proj-a-arch', name: 'Project A Archived', teamId: 'team-a', archivedAt: now },
      { id: 'proj-b', name: 'Project B', teamId: 'team-b' },
    ])
    .run();

  return {
    db,
    hub,
    now,
    getClockTicks: () => clockTicks,
    resetClockTicks: () => {
      clockTicks = 0;
    },
  };
}

function insertChiefThread(
  db: Db,
  id: string,
  opts: { teamId?: string; projectId?: string | null; archivedAt?: number | null } = {},
) {
  const now = 1_700_000_000_000;
  db.insert(chiefThread)
    .values({
      id,
      chiefId: `chief-${id}`,
      userId: 'user-1',
      teamId: opts.teamId ?? 'team-a',
      projectId: opts.projectId ?? null,
      title: id,
      createdAt: now,
      updatedAt: now,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      archivedAt: opts.archivedAt ?? null,
    })
    .run();
}

function insertTodo(
  db: Db,
  id: string,
  seqNum: number,
  opts: { teamId?: string; projectId?: string; archivedAt?: number | null } = {},
) {
  const now = 1_700_000_000_000;
  db.insert(todo)
    .values({
      id,
      teamId: opts.teamId ?? 'team-a',
      projectId: opts.projectId ?? 'proj-a',
      title: id,
      phaseAt: now,
      seqNum,
      archivedAt: opts.archivedAt ?? null,
    })
    .run();
}

function insertSchedule(
  db: Db,
  id: string,
  token: string,
  opts: {
    teamId?: string;
    chiefThreadId?: string | null;
    todoId?: string | null;
    kind?: 'webhook' | 'cron' | 'once';
    enabled?: boolean;
    webhookDeliveries?: string[] | null;
    triggerSpec?: typeof schedule.$inferInsert.triggerSpec;
  } = {},
) {
  db.insert(schedule)
    .values({
      id,
      teamId: opts.teamId ?? 'team-a',
      chiefThreadId: opts.chiefThreadId ?? null,
      todoId: opts.todoId ?? null,
      kind: opts.kind ?? 'webhook',
      enabled: opts.enabled ?? true,
      tz: 'UTC',
      webhookTokenHash: sha256Hex(token),
      webhookDeliveries: opts.webhookDeliveries ?? null,
      triggerSpec: opts.triggerSpec ?? null,
      createdBy: 'user-1',
    })
    .run();
}

describe('fireScheduleWebhook', () => {
  test('returns unknown for unmatched token and handles explicit vs generated delivery IDs', () => {
    const { db, hub, getClockTicks } = setupFixture();
    insertChiefThread(db, 'ct-1');
    insertSchedule(db, 'sched-1', 'tok-valid', { chiefThreadId: 'ct-1' });

    expect(fireScheduleWebhook({ db, hub }, 'tok-missing', 'del-1')).toEqual({
      result: 'unknown',
      deliveryId: null,
    });
    expect(getClockTicks()).toBe(0);

    const explicit = fireScheduleWebhook({ db, hub }, 'tok-valid', 'del-explicit');
    expect(explicit).toEqual({ result: 'fired', deliveryId: 'del-explicit' });
    expect(getClockTicks()).toBe(1);

    const emptyHeader = fireScheduleWebhook({ db, hub }, 'tok-valid', '');
    expect(emptyHeader.result).toBe('fired');
    expect(emptyHeader.deliveryId).toBeTruthy();
    expect(emptyHeader.deliveryId).not.toBe('');

    const undefHeader = fireScheduleWebhook({ db, hub }, 'tok-valid', undefined);
    expect(undefHeader.result).toBe('fired');
    expect(undefHeader.deliveryId).toBeTruthy();
    expect(getClockTicks()).toBe(3);
  });

  test('validates chiefThread target active rules across side threads, teams, archives, and projects', () => {
    const { db, hub, now, getClockTicks, resetClockTicks } = setupFixture();

    insertChiefThread(db, 'ct-no-proj', { teamId: 'team-a', projectId: null });
    insertChiefThread(db, 'ct-with-proj', { teamId: 'team-a', projectId: 'proj-a' });
    const sideId = chiefBackgroundThreadId('chief-1', 'bg');
    insertChiefThread(db, sideId, { teamId: 'team-a', projectId: null });
    insertChiefThread(db, 'ct-other-team', { teamId: 'team-b', projectId: null });
    insertChiefThread(db, 'ct-archived', { teamId: 'team-a', archivedAt: now });
    insertChiefThread(db, 'ct-missing-proj', { teamId: 'team-a', projectId: 'proj-missing' });
    insertChiefThread(db, 'ct-other-proj-team', { teamId: 'team-a', projectId: 'proj-b' });
    insertChiefThread(db, 'ct-arch-proj', { teamId: 'team-a', projectId: 'proj-a-arch' });

    insertSchedule(db, 's-no-proj', 'tok-no-proj', { chiefThreadId: 'ct-no-proj' });
    insertSchedule(db, 's-with-proj', 'tok-with-proj', { chiefThreadId: 'ct-with-proj' });
    insertSchedule(db, 's-missing-ct', 'tok-missing-ct', { chiefThreadId: 'ct-does-not-exist' });
    insertSchedule(db, 's-side', 'tok-side', { chiefThreadId: sideId });
    insertSchedule(db, 's-other-team', 'tok-other-team', { chiefThreadId: 'ct-other-team' });
    insertSchedule(db, 's-archived', 'tok-archived', { chiefThreadId: 'ct-archived' });
    insertSchedule(db, 's-missing-proj', 'tok-missing-proj', { chiefThreadId: 'ct-missing-proj' });
    insertSchedule(db, 's-other-proj', 'tok-other-proj', { chiefThreadId: 'ct-other-proj-team' });
    insertSchedule(db, 's-arch-proj', 'tok-arch-proj', { chiefThreadId: 'ct-arch-proj' });

    expect(fireScheduleWebhook({ db, hub }, 'tok-no-proj', 'd1')).toEqual({
      result: 'fired',
      deliveryId: 'd1',
    });
    expect(fireScheduleWebhook({ db, hub }, 'tok-with-proj', 'd2')).toEqual({
      result: 'fired',
      deliveryId: 'd2',
    });
    expect(getClockTicks()).toBe(2);
    resetClockTicks();

    for (const token of [
      'tok-missing-ct',
      'tok-side',
      'tok-other-team',
      'tok-archived',
      'tok-missing-proj',
      'tok-other-proj',
      'tok-arch-proj',
    ]) {
      expect(fireScheduleWebhook({ db, hub }, token, `del-${token}`)).toEqual({
        result: 'ignored',
        deliveryId: `del-${token}`,
      });
    }
    expect(getClockTicks()).toBe(0);
  });

  test('validates todo target active rules and rejects orphaned schedules without a target', () => {
    const { db, hub, now, getClockTicks, resetClockTicks } = setupFixture();

    insertTodo(db, 't-ok', 1, { teamId: 'team-a', projectId: 'proj-a' });
    insertTodo(db, 't-other-team', 2, { teamId: 'team-b', projectId: 'proj-b' });
    insertTodo(db, 't-archived', 3, { teamId: 'team-a', projectId: 'proj-a', archivedAt: now });
    insertTodo(db, 't-arch-proj', 4, { teamId: 'team-a', projectId: 'proj-a-arch' });
    insertTodo(db, 't-cross-proj', 5, { teamId: 'team-a', projectId: 'proj-b' });

    insertSchedule(db, 'st-ok', 'tok-t-ok', { todoId: 't-ok' });
    insertSchedule(db, 'st-missing', 'tok-t-missing', { todoId: 't-missing' });
    insertSchedule(db, 'st-other-team', 'tok-t-other-team', { todoId: 't-other-team' });
    insertSchedule(db, 'st-archived', 'tok-t-archived', { todoId: 't-archived' });
    insertSchedule(db, 'st-arch-proj', 'tok-t-arch-proj', { todoId: 't-arch-proj' });
    insertSchedule(db, 'st-cross-proj', 'tok-t-cross-proj', { todoId: 't-cross-proj' });

    db.run(sql`PRAGMA ignore_check_constraints = ON`);
    insertSchedule(db, 'st-orphan', 'tok-orphan', { chiefThreadId: null, todoId: null });
    db.run(sql`PRAGMA ignore_check_constraints = OFF`);

    expect(fireScheduleWebhook({ db, hub }, 'tok-t-ok', 'td1')).toEqual({
      result: 'fired',
      deliveryId: 'td1',
    });
    expect(getClockTicks()).toBe(1);
    resetClockTicks();

    for (const token of [
      'tok-t-missing',
      'tok-t-other-team',
      'tok-t-archived',
      'tok-t-arch-proj',
      'tok-t-cross-proj',
      'tok-orphan',
    ]) {
      expect(fireScheduleWebhook({ db, hub }, token, `del-${token}`)).toEqual({
        result: 'ignored',
        deliveryId: `del-${token}`,
      });
    }
    expect(getClockTicks()).toBe(0);
  });

  test('enforces kind, enabled, duplicate attribution, parseError with filter, and delivery history cap', () => {
    const { db, hub, getClockTicks, resetClockTicks } = setupFixture();
    insertChiefThread(db, 'ct-main');

    insertSchedule(db, 's-cron', 'tok-cron', { chiefThreadId: 'ct-main', kind: 'cron' });
    insertSchedule(db, 's-disabled', 'tok-disabled', { chiefThreadId: 'ct-main', enabled: false });
    insertSchedule(db, 's-dup', 'tok-dup', {
      chiefThreadId: 'ct-main',
      webhookDeliveries: Array.from({ length: 50 }, (_, i) => `old-${i}`),
    });
    insertSchedule(db, 's-filtered', 'tok-filtered', {
      chiefThreadId: 'ct-main',
      triggerSpec: {
        filter: { all: [{ path: 'event', equals: 'deploy' }] },
      },
    });
    insertSchedule(db, 's-unfiltered', 'tok-unfiltered', { chiefThreadId: 'ct-main' });

    expect(fireScheduleWebhook({ db, hub }, 'tok-cron', 'd-cron')).toEqual({
      result: 'ignored',
      deliveryId: 'd-cron',
    });
    expect(fireScheduleWebhook({ db, hub }, 'tok-disabled', 'd-dis')).toEqual({
      result: 'ignored',
      deliveryId: 'd-dis',
    });
    expect(getClockTicks()).toBe(0);

    expect(
      fireScheduleWebhook({ db, hub }, 'tok-dup', 'old-1', {
        payload: { causedByAutomationId: 'auto-from-body' },
        headers: { 'x-cairn-automation-id': 'auto-from-header' },
      }),
    ).toEqual({ result: 'duplicate', deliveryId: 'old-1' });

    expect(
      fireScheduleWebhook({ db, hub }, 'tok-dup', 'old-2', {
        payload: ['not-an-object'],
        headers: { 'x-cairn-automation-id': 'auto-from-header' },
      }),
    ).toEqual({ result: 'duplicate', deliveryId: 'old-2' });

    const runs = db.select().from(automationRun).where(eq(automationRun.scheduleId, 's-dup')).all();
    expect(runs.map((r) => r.causedByAutomationId).sort()).toEqual([
      'auto-from-body',
      'auto-from-header',
    ]);
    expect(getClockTicks()).toBe(0);

    expect(
      fireScheduleWebhook({ db, hub }, 'tok-filtered', 'd-parse-err', {
        parseError: true,
        payload: { event: 'deploy' },
      }),
    ).toEqual({ result: 'ignored', deliveryId: 'd-parse-err' });

    expect(
      fireScheduleWebhook({ db, hub }, 'tok-filtered', 'd-mismatch', {
        payload: { event: 'other' },
      }),
    ).toEqual({ result: 'ignored', deliveryId: 'd-mismatch' });

    expect(
      fireScheduleWebhook({ db, hub }, 'tok-filtered', 'd-match', {
        payload: { event: 'deploy' },
      }),
    ).toEqual({ result: 'fired', deliveryId: 'd-match' });

    expect(
      fireScheduleWebhook({ db, hub }, 'tok-unfiltered', 'd-unfiltered-parse-err', {
        parseError: true,
      }),
    ).toEqual({ result: 'fired', deliveryId: 'd-unfiltered-parse-err' });
    expect(getClockTicks()).toBe(2);
    resetClockTicks();

    expect(fireScheduleWebhook({ db, hub }, 'tok-dup', 'new-51')).toEqual({
      result: 'fired',
      deliveryId: 'new-51',
    });
    expect(getClockTicks()).toBe(1);

    const updated = db.select().from(schedule).where(eq(schedule.id, 's-dup')).get();
    expect(updated?.webhookDeliveries?.length).toBe(50);
    expect(updated?.webhookDeliveries?.[0]).toBe('old-1');
    expect(updated?.webhookDeliveries?.[49]).toBe('new-51');
  });
});

describe('createScheduleWebhookRoutes HTTP parsing and status codes', () => {
  test('handles unknown token (401), valid JSON, empty body, and malformed JSON on schedule & event webhooks', async () => {
    const { db, hub } = setupFixture();
    insertChiefThread(db, 'ct-main');
    insertSchedule(db, 's-route-filtered', 'tok-route-filtered', {
      chiefThreadId: 'ct-main',
      triggerSpec: {
        filter: { all: [{ path: 'event', equals: 'deploy' }] },
      },
    });
    insertSchedule(db, 's-route-unfiltered', 'tok-route-unfiltered', {
      chiefThreadId: 'ct-main',
    });
    const routes = createScheduleWebhookRoutes({ db, hub });

    const unknownRes = await routes.request('/api/webhook/schedule/does-not-exist', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(unknownRes.status).toBe(401);

    const validRes = await routes.request('/api/webhook/schedule/tok-route-filtered', {
      method: 'POST',
      headers: { 'x-cairn-delivery': 'route-del-valid' },
      body: JSON.stringify({ event: 'deploy' }),
    });
    expect(validRes.status).toBe(202);
    expect(await validRes.json()).toEqual({ result: 'fired', deliveryId: 'route-del-valid' });

    const badJsonRes = await routes.request('/api/webhook/schedule/tok-route-filtered', {
      method: 'POST',
      headers: { 'x-cairn-delivery': 'route-del-bad' },
      body: '{not-valid-json',
    });
    expect(badJsonRes.status).toBe(202);
    expect(await badJsonRes.json()).toEqual({ result: 'ignored', deliveryId: 'route-del-bad' });

    const emptyBodyRes = await routes.request('/api/webhook/schedule/tok-route-unfiltered', {
      method: 'POST',
      headers: { 'x-cairn-delivery': 'route-del-empty' },
      body: '   ',
    });
    expect(emptyBodyRes.status).toBe(202);
    expect(await emptyBodyRes.json()).toEqual({ result: 'fired', deliveryId: 'route-del-empty' });

    const seededTeamId = db.select().from(team).get()!.id;
    const badSourceRes = await routes.request('/api/webhook/events/unknown-source', {
      method: 'POST',
      body: '{}',
    });
    expect(badSourceRes.status).toBe(400);

    const validEventRes = await routes.request(
      `/api/webhook/events/github?teamId=${seededTeamId}`,
      {
        method: 'POST',
        headers: { 'x-github-event': 'issues', 'x-github-delivery': 'ev-valid-1' },
        body: JSON.stringify({ repository: { full_name: 'acme/demo' }, issue: { title: 'Hi' } }),
      },
    );
    expect(validEventRes.status).toBe(202);
    const validEventBody = (await validEventRes.json()) as {
      deliveryId: string;
      status: string;
      reason?: string;
    };
    expect(validEventBody.deliveryId).toBe('ev-valid-1');
    expect(validEventBody.reason).toBe('no_project_route');

    const badEventJsonRes = await routes.request(
      `/api/webhook/events/github?teamId=${seededTeamId}`,
      {
        method: 'POST',
        headers: { 'x-github-event': 'issues', 'x-github-delivery': 'ev-bad-1' },
        body: '{broken',
      },
    );
    expect(badEventJsonRes.status).toBe(202);
    const badEventBody = (await badEventJsonRes.json()) as { reason?: string; status: string };
    expect(badEventBody.status).toBe('unrouted');
    expect(badEventBody.reason).toBe('configuration_unavailable');

    const emptyEventRes = await routes.request(
      `/api/webhook/events/github?teamId=${seededTeamId}`,
      {
        method: 'POST',
        headers: { 'x-github-event': 'issues', 'x-github-delivery': 'ev-empty-1' },
        body: '   ',
      },
    );
    expect(emptyEventRes.status).toBe(202);
    const emptyEventBody = (await emptyEventRes.json()) as { reason?: string };
    expect(emptyEventBody.reason).toBe('no_project_route');
  });
});
