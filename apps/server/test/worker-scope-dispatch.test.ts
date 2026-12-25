import { machineCapabilitiesSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { oarWorkerDispatchOf, oarWorkerTodoSyncDepsOf } from '../src/routes/oar-streams.js';
import {
  dispatchOarWorker,
  resumeParkedOarWorkersForMachine,
} from '../src/services/oar/worker-dispatch-core.js';
import { listActiveWorkerScopeLeases } from '../src/services/oar/worker-scope-leases.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/worker-todo-sync-lifecycle.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupServerWithProject() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'scope-m', kind: 'local' });
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  const vendor = {
    activeAccountId: 'system',
    accounts: [{ id: 'system', label: 'default', state: 'signed-in' as const, paused: false }],
  };
  s.db
    .update(machineTable)
    .set({
      claudeCodeReport: { installed: true, hostname: machineId, models: [] },
      capabilities: machineCapabilitiesSchema.parse({
        ...(existing?.capabilities ?? {}),
        accounts: { claude: vendor, codex: vendor },
      }),
    })
    .where(eq(machineTable.id, machineId))
    .run();

  const dispatchedEvents: Array<{ type?: string; sessionId?: string }> = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    const rec = event as { type?: string; sessionId?: string };
    dispatchedEvents.push(rec);
  });
  disposables.push(release);

  const projectId = 'proj-scope-1';
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 'scope-repo',
      repoKind: 'local',
      localPath: '/tmp/scope-repo',
      localMachineId: machineId,
      baseBranch: 'main',
    })
    .run();

  return { s, machineId, projectId, dispatchedEvents };
}

describe('worker dispatch-time scope reservation (#7064)', () => {
  test('serializes two dispatches targeting the same repo and issueId and unblocks on completion', async () => {
    const { s, machineId, projectId, dispatchedEvents } = setupServerWithProject();
    const deps = oarWorkerDispatchOf(s.ctx);
    const syncDeps = oarWorkerTodoSyncDepsOf(s.ctx);

    const first = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Fix issue 7064 part 1',
      issueId: '#7064',
    });
    expect(first.status).toBe('opening');
    expect(first.machineId).toBe(machineId);
    expect(dispatchedEvents).toHaveLength(1);
    expect(listActiveWorkerScopeLeases(s.db, s.team.id).map((l) => l.sessionId)).toEqual([
      first.workerSessionId,
    ]);

    await syncOarWorkerTodoStatus(
      syncDeps,
      { id: first.workerSessionId, teamId: s.team.id, kind: 'worker' },
      'active',
    );
    expect(listActiveWorkerScopeLeases(s.db, s.team.id).map((l) => l.sessionId)).toEqual([
      first.workerSessionId,
    ]);

    const second = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Fix issue 7064 part 2',
      issueId: '7064',
    });
    expect(second.status).toBe('parked_offline');
    expect(second.machineId).toBeNull();
    expect(dispatchedEvents).toHaveLength(1);

    expect(resumeParkedOarWorkersForMachine(deps, machineId)).toBe(0);
    expect(dispatchedEvents).toHaveLength(1);

    await syncOarWorkerTodoStatus(
      syncDeps,
      { id: first.workerSessionId, teamId: s.team.id, kind: 'worker' },
      'completed',
    );

    const secondRow = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, second.workerSessionId))
      .get();
    expect(secondRow?.status).toBe('opening');
    expect(secondRow?.machineId).toBe(machineId);
    expect(dispatchedEvents).toHaveLength(2);
    expect(listActiveWorkerScopeLeases(s.db, s.team.id).map((l) => l.sessionId)).toEqual([
      second.workerSessionId,
    ]);
  });

  test('serializes overlapping plannedScopes and allows non-overlapping scopes concurrently', async () => {
    const { s, machineId, projectId, dispatchedEvents } = setupServerWithProject();
    const deps = oarWorkerDispatchOf(s.ctx);

    const first = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Refactor server oar',
      plannedScopes: ['apps/server/src/services/oar'],
    });
    expect(first.status).toBe('opening');

    const independent = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Update web UI',
      plannedScopes: ['apps/web/src/components'],
    });
    expect(independent.status).toBe('opening');
    expect(dispatchedEvents).toHaveLength(2);

    const colliding = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Edit worker-dispatch-core',
      plannedScopes: ['apps/server/src/services/oar/worker-dispatch-core.ts'],
    });
    expect(colliding.status).toBe('parked_offline');
    expect(colliding.machineId).toBeNull();
    expect(dispatchedEvents).toHaveLength(2);
  });

  test('chains three colliding dispatches strictly one at a time', async () => {
    const { s, machineId, projectId, dispatchedEvents } = setupServerWithProject();
    const deps = oarWorkerDispatchOf(s.ctx);
    const syncDeps = oarWorkerTodoSyncDepsOf(s.ctx);

    const first = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Chain step 1',
      issueId: '#999',
    });
    const second = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Chain step 2',
      issueId: '#999',
    });
    const third = await dispatchOarWorker(deps, {
      machineId,
      projectId,
      prompt: 'Chain step 3',
      issueId: '#999',
    });

    expect(first.status).toBe('opening');
    expect(second.status).toBe('parked_offline');
    expect(third.status).toBe('parked_offline');
    expect(dispatchedEvents).toHaveLength(1);

    await syncOarWorkerTodoStatus(
      syncDeps,
      { id: first.workerSessionId, teamId: s.team.id, kind: 'worker' },
      'completed',
    );
    expect(dispatchedEvents).toHaveLength(2);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, second.workerSessionId)).get()
        ?.status,
    ).toBe('opening');
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, third.workerSessionId)).get()
        ?.status,
    ).toBe('parked_offline');

    await syncOarWorkerTodoStatus(
      syncDeps,
      { id: second.workerSessionId, teamId: s.team.id, kind: 'worker' },
      'failed',
    );
    expect(dispatchedEvents).toHaveLength(3);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, third.workerSessionId)).get()
        ?.status,
    ).toBe('opening');
  });
});
