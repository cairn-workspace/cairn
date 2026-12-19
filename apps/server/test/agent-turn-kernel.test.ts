import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chiefMessage,
  type MessageFileSource,
  message,
  notification,
  schedule,
} from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import type { MachineDeps, StepRow } from '../src/services/machines/machine-deps.js';
import {
  agentTurnKind,
  chiefStepAgent,
  emitTurnRow,
  emitTurnTextDelta,
  readTurnTranscriptContents,
  recordTurnProviderOutcome,
  settleCoordinatorTurn,
} from '../src/services/oar/agent-turn-kernel.js';
import { providerHealth } from '../src/services/providers/provider-health.js';
import {
  bootServer,
  insertMachine,
  ownBuildConversation,
  seedRoute,
  type TestServer,
} from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposables.splice(0)) dispose();
});

function world() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  insertMachine(s, { name: 'runner-1' });
  seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-4-6' });
  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadRow = coordinatorThreadRow(s.svc, chiefRow);
  return { s, chiefRow, threadRow };
}

function machineDeps(s: TestServer): MachineDeps {
  return {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
  };
}

function makeStepRow(overrides: Partial<StepRow> & { id: string; buildId: string }): StepRow {
  const now = Date.now();
  return {
    kind: 'chief',
    machineId: null,
    status: 'claimed',
    archiveStop: null,
    stallState: null,
    sessionId: null,
    checkpointCommit: null,
    claimedAt: now - 500,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    finishedAt: null,
    prompt: 'Coordinator turn',
    turnOrigin: null,
    promptOrigin: null,
    scopeProjectId: null,
    ownerMessageIds: null,
    ownerSaid: null,
    byPerson: true,
    freshSession: false,
    holdReason: null,
    holdUntil: null,
    holdCount: 0,
    claimCount: 1,
    failureCode: null,
    mcpGrant: null,
    claimedRepo: null,
    claimedRepoId: null,
    targetMachineId: null,
    routedFromMachineId: null,
    routedReason: null,
    createdAt: now - 1_000,
    ...overrides,
  };
}

describe('agent-turn-kernel', () => {
  test('classifies coordinator and task turns uniformly', () => {
    expect(agentTurnKind({ kind: 'chief', buildId: 'chief-thread-1' })).toBe('coordinator');
    expect(agentTurnKind({ kind: 'chief', buildId: 'build-1' })).toBe('task');
    expect(agentTurnKind({ kind: 'build', buildId: 'build-1' })).toBe('task');
  });

  test('emitTurnRow forwards origin and fileSource for both chief and task conversations', () => {
    const { s, threadRow } = world();
    const deps = machineDeps(s);
    const now = Date.now();
    const chiefFileSource: MessageFileSource = {
      stepId: 'step-chief-1',
      machineId: null,
      generation: 1,
    };
    const chiefStep = makeStepRow({ id: 'step-chief-1', buildId: threadRow.id });

    emitTurnRow(
      deps,
      chiefStep,
      { id: 'cm-1', role: 'user', content: 'hello chief', createdAt: now },
      { origin: 'synthetic', fileSource: chiefFileSource },
    );

    const savedChief = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'cm-1')).get();
    expect(savedChief?.origin).toBe('synthetic');
    expect(savedChief?.fileSource).toEqual(chiefFileSource);

    ownBuildConversation(s, 'build-emit-1');
    const taskFileSource: MessageFileSource = {
      stepId: 'step-task-1',
      machineId: null,
      generation: 2,
    };
    const taskStep = makeStepRow({ id: 'step-task-1', buildId: 'build-emit-1', kind: 'build' });

    emitTurnRow(
      deps,
      taskStep,
      { id: 'tm-1', role: 'user', content: 'hello task', createdAt: now },
      { origin: 'task-prompt', fileSource: taskFileSource },
    );

    const savedTask = s.db.select().from(message).where(eq(message.id, 'tm-1')).get();
    expect(savedTask?.origin).toBe('task-prompt');
    expect(savedTask?.fileSource).toEqual(taskFileSource);
  });

  test('emitTurnTextDelta ignores empty strings and publishes non-empty deltas', () => {
    const { s, threadRow } = world();
    const deps = machineDeps(s);
    const stepRow = makeStepRow({ id: 'step-delta-1', buildId: threadRow.id });
    const spy = vi.spyOn(s.convHub, 'publishTextDelta');

    emitTurnTextDelta(deps, stepRow, '');
    expect(spy).not.toHaveBeenCalled();

    emitTurnTextDelta(deps, stepRow, 'chunk');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(threadRow.id, 'chunk');
  });

  test('readTurnTranscriptContents reads chiefMessage for coordinator turns and message for task turns', () => {
    const { s, threadRow } = world();
    const deps = machineDeps(s);
    const now = Date.now();
    const chiefStep = makeStepRow({ id: 'step-read-chief', buildId: threadRow.id });
    ownBuildConversation(s, 'build-read-1');
    const taskStep = makeStepRow({ id: 'step-read-task', buildId: 'build-read-1', kind: 'build' });

    emitTurnRow(deps, chiefStep, {
      id: 'cm-read-1',
      role: 'assistant',
      content: 'chief-only-text',
      createdAt: now,
    });
    emitTurnRow(deps, taskStep, {
      id: 'tm-read-1',
      role: 'assistant',
      content: 'task-only-text',
      createdAt: now,
    });

    expect(readTurnTranscriptContents(s.db, chiefStep)).toEqual([
      expect.objectContaining({ kind: 'chief_notice', provenance: 'system' }),
      'chief-only-text',
    ]);
    expect(readTurnTranscriptContents(s.db, taskStep)).toEqual(['task-only-text']);
  });

  test('recordTurnProviderOutcome defers via commitEffects by default', () => {
    const { s, threadRow } = world();
    const baseDeps = machineDeps(s);
    const scheduleEffect = vi.fn<(name: string, run: () => void) => void>();
    const deps: MachineDeps = {
      ...baseDeps,
      commitEffects: { hubs: baseDeps, schedule: scheduleEffect, defer: undefined },
    };
    const chiefStep = makeStepRow({ id: 'step-defer-1', buildId: threadRow.id });
    const agent = chiefStepAgent(baseDeps, chiefStep);
    expect(agent).not.toBeNull();
    if (agent === null) return;

    recordTurnProviderOutcome(deps, chiefStep, agent, { status: 'success' }, false);

    expect(scheduleEffect).toHaveBeenCalledTimes(1);
    expect(scheduleEffect.mock.calls[0]?.[0]).toBe('recordProviderOutcome');
  });

  test('chiefStepAgent returns null for task steps and resolves coordinator profile for chief steps', () => {
    const { s, threadRow } = world();
    const deps = machineDeps(s);
    const taskStep = makeStepRow({ id: 'step-task-agent', buildId: 'build-1', kind: 'build' });
    const chiefStep = makeStepRow({ id: 'step-chief-agent', buildId: threadRow.id });

    expect(chiefStepAgent(deps, taskStep)).toBeNull();
    expect(chiefStepAgent(deps, chiefStep)?.provider).toBe('anthropic');
  });

  test('settleCoordinatorTurn records non-silent immediate provider outcome, respects explicit chiefAgent, records stop notices, and forwards assistantText', () => {
    const { s, threadRow } = world();
    const baseDeps = machineDeps(s);
    const scheduleEffect = vi.fn<(name: string, run: () => void) => void>();
    const depsWithEffects: MachineDeps = {
      ...baseDeps,
      commitEffects: { hubs: baseDeps, schedule: scheduleEffect, defer: undefined },
    };
    const successSpy = vi.spyOn(providerHealth, 'recordSuccess');
    const step1 = makeStepRow({ id: 'step-settle-1', buildId: threadRow.id });

    const settled = settleCoordinatorTurn(depsWithEffects, step1, { status: 'success' });

    expect(settled).toEqual({ fellBack: false });
    expect(successSpy).toHaveBeenCalledWith(`${s.team.id}/anthropic`);
    expect(scheduleEffect.mock.calls.map((call) => call[0])).not.toContain('recordProviderOutcome');

    successSpy.mockClear();
    const step2 = makeStepRow({ id: 'step-settle-2', buildId: threadRow.id });
    settleCoordinatorTurn(baseDeps, step2, { status: 'success' }, { chiefAgent: null });
    expect(successSpy).not.toHaveBeenCalled();

    const stepStopped = makeStepRow({ id: 'step-settle-stopped', buildId: threadRow.id });
    settleCoordinatorTurn(baseDeps, stepStopped, { status: 'stopped' }, { chiefAgent: null });
    const stopRows = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadRow.id))
      .all()
      .filter((row) => row.role === 'system' && row.id.includes(stepStopped.id));
    expect(stopRows.length).toBe(1);

    const stepSched = makeStepRow({ id: 'step-settle-sched', buildId: threadRow.id });
    const now = Date.now();
    s.db
      .insert(schedule)
      .values({
        id: 'sched-kernel-1',
        teamId: s.team.id,
        projectId: null,
        todoId: null,
        chiefThreadId: threadRow.id,
        kind: 'once',
        cron: null,
        prompt: 'Check status',
        enabled: true,
        at: now - 1_000,
        tz: 'UTC',
        nextRunAt: now - 1_000,
        lastRunAt: now - 500,
        lastRunStatus: 'running',
        lastRunStepId: stepSched.id,
        createdBy: s.user.id,
        createdAt: now - 2_000,
      })
      .run();

    settleCoordinatorTurn(
      baseDeps,
      stepSched,
      { status: 'success' },
      { chiefAgent: null, assistantText: 'Scheduled summary from kernel' },
    );

    const notifications = s.db
      .select()
      .from(notification)
      .where(eq(notification.teamId, s.team.id))
      .all();
    expect(notifications.some((row) => row.snippet === 'Scheduled summary from kernel')).toBe(true);
  });
});
