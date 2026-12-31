import { describe, expect, test } from 'vitest';
import { machine, session } from '../src/db/schema.js';
import { syncWorkerSessionModel } from '../src/runtime/conversations/conversation-model.js';
import { handoffOarSession } from '../src/runtime/oar/oar-session-handoff.js';
import {
  oarHandoffDepsOf,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { buildOarWorkerEventPlan } from '../src/runtime/oar/worker-dispatch-event-plan.js';
import { bootServer } from './helpers.js';

function seedSession(
  s: ReturnType<typeof bootServer>,
  input: {
    id: string;
    machineId: string;
    runtime: 'claude' | 'codex';
    status: 'warm_idle' | 'rate_limited';
    accountId: string;
    model: string;
  },
): void {
  const now = Date.now();
  s.ctx.db
    .insert(session)
    .values({
      id: input.id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: input.runtime,
      status: input.status,
      machineId: input.machineId,
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const store = oarStreamStoreOf(s.ctx);
  store.writeSessionMetadata(input.id, {
    prompt: `task for ${input.id}`,
    projectId: null,
    model: input.model,
    accountId: input.accountId,
  });
}

function seedMachine(
  s: ReturnType<typeof bootServer>,
  input: { id: string; name: string; runtimes: readonly ('claude' | 'codex')[] },
): void {
  const now = Date.now();
  s.ctx.db
    .insert(machine)
    .values({
      id: input.id,
      teamId: s.team.id,
      name: input.name,
      tokenHash: `hash-${input.id}`,
      online: true,
      lastSeenAt: now,
      capabilities: {
        runnerProtocolVersion: 99,
        mcpServers: [],
        skills: [],
        runtimes: input.runtimes.map((runtime) => ({
          runtime,
          installState: 'available' as const,
          installable: false,
          authState: 'logged_in' as const,
          probedAt: now,
          models: [],
        })),
      },
    })
    .run();
}

describe('issue #9015: preserve accountId across syncWorkerSessionModel, resume, and handoff', () => {
  test('syncWorkerSessionModel preserves accountId on same-runtime model update while leaving sibling untouched, and clears on cross-runtime switch', () => {
    const s = bootServer();
    try {
      seedMachine(s, { id: 'm-1', name: 'runner-1', runtimes: ['claude', 'codex'] });
      seedSession(s, {
        id: 'sess-a',
        machineId: 'm-1',
        runtime: 'claude',
        status: 'warm_idle',
        accountId: 'acct-claude-a',
        model: 'claude-opus-4-6',
      });
      seedSession(s, {
        id: 'sess-b',
        machineId: 'm-1',
        runtime: 'claude',
        status: 'warm_idle',
        accountId: 'acct-claude-b',
        model: 'claude-opus-4-6',
      });

      const store = oarStreamStoreOf(s.ctx);
      syncWorkerSessionModel(
        { db: s.ctx.db, store, machineHub: s.ctx.machineHub },
        {
          teamId: s.team.id,
          sessionId: 'sess-a',
          choice: { provider: 'claude', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
        },
      );

      expect(store.readSessionMetadata('sess-a')?.accountId).toBe('acct-claude-a');
      expect(store.readSessionMetadata('sess-b')?.accountId).toBe('acct-claude-b');

      syncWorkerSessionModel(
        { db: s.ctx.db, store, machineHub: s.ctx.machineHub },
        {
          teamId: s.team.id,
          sessionId: 'sess-a',
          choice: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null },
        },
      );

      expect(store.readSessionMetadata('sess-a')?.accountId).toBeUndefined();
      expect(store.readSessionMetadata('sess-b')?.accountId).toBe('acct-claude-b');
    } finally {
      s.dispose();
    }
  });

  test('buildOarWorkerEventPlan resume path preserves existing accountId when model is supplied without accountId, and honors explicit switch', () => {
    const s = bootServer();
    try {
      seedMachine(s, { id: 'm-1', name: 'runner-1', runtimes: ['claude'] });
      seedSession(s, {
        id: 'sess-resume-a',
        machineId: 'm-1',
        runtime: 'claude',
        status: 'warm_idle',
        accountId: 'acct-claude-a',
        model: 'claude-opus-4-6',
      });
      seedSession(s, {
        id: 'sess-resume-b',
        machineId: 'm-1',
        runtime: 'claude',
        status: 'warm_idle',
        accountId: 'acct-claude-b',
        model: 'claude-opus-4-6',
      });

      const deps = oarWorkerDispatchOf(s.ctx);
      const plan = buildOarWorkerEventPlan(deps, {
        sessionId: 'sess-resume-a',
        runtime: 'claude',
        runEpoch: 2,
        clientMessageId: 'resume-msg-1',
        prompt: 'Continue after pause',
        projectId: null,
        runner: { id: 'm-1', name: 'runner-1' },
        model: 'claude-sonnet-4-6',
        resumesTurn: true,
      });
      plan.recordMetadata();

      expect(plan.event.accountId).toBe('acct-claude-a');
      expect(deps.store.readSessionMetadata('sess-resume-a')?.accountId).toBe('acct-claude-a');
      expect(deps.store.readSessionMetadata('sess-resume-b')?.accountId).toBe('acct-claude-b');

      const switchPlan = buildOarWorkerEventPlan(deps, {
        sessionId: 'sess-resume-a',
        runtime: 'claude',
        runEpoch: 3,
        clientMessageId: 'resume-msg-2',
        prompt: 'Continue on switched account',
        projectId: null,
        runner: { id: 'm-1', name: 'runner-1' },
        model: 'claude-sonnet-4-6',
        accountId: 'acct-claude-other',
        resumesTurn: true,
      });
      switchPlan.recordMetadata();

      expect(switchPlan.event.accountId).toBe('acct-claude-other');
      expect(deps.store.readSessionMetadata('sess-resume-a')?.accountId).toBe('acct-claude-other');
      expect(deps.store.readSessionMetadata('sess-resume-b')?.accountId).toBe('acct-claude-b');
    } finally {
      s.dispose();
    }
  });

  test('handoffOarSession preserves accountId when moving to another runner on the same runtime without explicit account pool override', async () => {
    const s = bootServer();
    try {
      seedMachine(s, { id: 'm-1', name: 'runner-1', runtimes: ['claude'] });
      seedMachine(s, { id: 'm-2', name: 'runner-2', runtimes: ['claude'] });
      seedSession(s, {
        id: 'sess-handoff-a',
        machineId: 'm-1',
        runtime: 'claude',
        status: 'rate_limited',
        accountId: 'acct-claude-a',
        model: 'claude-opus-4-6',
      });
      seedSession(s, {
        id: 'sess-handoff-b',
        machineId: 'm-1',
        runtime: 'claude',
        status: 'warm_idle',
        accountId: 'acct-claude-b',
        model: 'claude-opus-4-6',
      });

      const deps = {
        ...oarHandoffDepsOf(s.ctx),
        machineHub: { isConnected: () => true, sendToMachine: () => true },
      };
      await handoffOarSession(deps, {
        sessionId: 'sess-handoff-a',
        machineId: 'm-2',
      });

      expect(deps.store.readSessionMetadata('sess-handoff-a')?.accountId).toBe('acct-claude-a');
      expect(deps.store.readSessionMetadata('sess-handoff-b')?.accountId).toBe('acct-claude-b');
    } finally {
      s.dispose();
    }
  });
});
