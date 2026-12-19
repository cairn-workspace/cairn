import type { ScheduleRecord, ScheduleTriggerSpec } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { scheduleBody, scheduleDraft } from '../src/schedules/schedule-model.js';

const NOW = Date.UTC(2026, 10, 4, 12);

const baseRecord: ScheduleRecord = {
  id: 'schedule-1',
  teamId: 'team-1',
  projectId: 'project-1',
  todoId: 'todo-1',
  chiefThreadId: null,
  kind: 'webhook',
  cron: null,
  prompt: 'Handle release webhook',
  enabled: true,
  at: null,
  tz: 'Asia/Shanghai',
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  lastRunError: null,
  pausedReason: null,
  createdBy: 'user-1',
  triggerSpec: null,
  precheckCommand: null,
  precheckTimeoutMs: 30_000,
  consecutiveFailures: 0,
  retryCount: 0,
  lastTriggerKey: null,
  lastPrecheckAt: null,
  lastPrecheckExitCode: null,
  lastPrecheckError: null,
  webhookMasked: 'cairn_wh_****',
  webhookLastUsedAt: null,
  missedRunWindowMs: null,
  createdAt: NOW - 10_000,
  todo: null,
  thread: null,
};

describe('scheduleBody triggerSpec preservation', () => {
  test('preserves existing webhook triggerSpec filter and wait when editing prompt', () => {
    const spec: ScheduleTriggerSpec = {
      filter: { all: [{ path: 'status', equals: 'released' }] },
      wait: { timeoutMs: 60_000 },
    };
    const existing: ScheduleRecord = { ...baseRecord, kind: 'webhook', triggerSpec: spec };
    const draft = { ...scheduleDraft(existing, NOW, existing.tz), prompt: 'Handle release webhook v2' };

    const body = scheduleBody(draft, existing, NOW);

    expect(body.kind).toBe('webhook');
    expect(body.triggerSpec).toEqual(spec);
  });

  test('preserves existing event triggerSpec topic, filter and wait when editing prompt', () => {
    const spec: ScheduleTriggerSpec = {
      topic: 'todo.build.completed',
      filter: { all: [{ path: 'branch', equals: 'main' }] },
      wait: { timeoutMs: 120_000 },
    };
    const existing: ScheduleRecord = { ...baseRecord, kind: 'event', triggerSpec: spec };
    const draft = { ...scheduleDraft(existing, NOW, existing.tz), prompt: 'Handle build event v2' };

    const body = scheduleBody(draft, existing, NOW);

    expect(body.kind).toBe('event');
    expect(body.triggerSpec).toEqual(spec);
  });

  test('does not leak triggerSpec across trigger kind switches', () => {
    const eventSpec: ScheduleTriggerSpec = {
      topic: 'todo.build.completed',
      filter: { all: [{ path: 'branch', equals: 'main' }] },
    };
    const existingEvent: ScheduleRecord = { ...baseRecord, kind: 'event', triggerSpec: eventSpec };
    const toWebhook = scheduleBody(
      { ...scheduleDraft(existingEvent, NOW, existingEvent.tz), trigger: 'webhook' },
      existingEvent,
      NOW,
    );
    expect(toWebhook.kind).toBe('webhook');
    expect(toWebhook.triggerSpec).toBeUndefined();

    const webhookSpec: ScheduleTriggerSpec = {
      filter: { all: [{ path: 'status', equals: 'released' }] },
    };
    const existingWebhook: ScheduleRecord = { ...baseRecord, kind: 'webhook', triggerSpec: webhookSpec };
    const toEvent = scheduleBody(
      { ...scheduleDraft(existingWebhook, NOW, existingWebhook.tz), trigger: 'event' },
      existingWebhook,
      NOW,
    );
    expect(toEvent.kind).toBe('event');
    expect(toEvent.triggerSpec).toEqual({ topic: 'todo.build.completed' });
  });
});
