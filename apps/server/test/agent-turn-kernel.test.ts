import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chiefMessage, notification, schedule } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import type { MachineDeps, StepRow } from '../src/services/machines/machine-deps.js';
import {
  agentTurnKind,
  chiefStepAgent,
  recordTurnProviderOutcome,
  settleCoordinatorTurn,
} from '../src/services/oar/agent-turn-kernel.js';
import { providerHealth } from '../src/services/providers/provider-health.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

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
