import type { OarSessionStatus } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine, project, session, todo } from '../src/db/schema.js';
import { listReclaimableMachineWorkspaces } from '../src/services/machines/machine-workspaces.js';
import { bootServer, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-machine-workspaces';

function makeServer(): TestServer {
  return bootServer({ authToken: OWNER_TOKEN });
}

function seedMachine(s: TestServer, id = 'm1'): void {
  const now = Date.now();
  s.db
    .insert(machine)
    .values(
      readyMachine({
        id,
        teamId: s.team.id,
        name: id,
        online: true,
        lastSeenAt: now,
        retiredAt: null,
      }),
    )
    .run();
}

function seedProject(s: TestServer, id: string, archivedAt: number | null = null): void {
  s.db
    .insert(project)
    .values({
      id,
      name: id,
      teamId: s.team.id,
      archivedAt,
    })
    .run();
}

let seqCounter = 1;
function seedTodo(
  s: TestServer,
  input: {
    id: string;
    projectId: string;
    latestBuildId: string | null;
    archivedAt?: number | null;
    phase?: 'building' | 'waiting_merge' | 'done' | 'stopped' | 'closed' | 'failed';
  },
): void {
  const now = Date.now();
  s.db
    .insert(todo)
    .values({
      id: input.id,
      seqNum: seqCounter++,
      teamId: s.team.id,
      projectId: input.projectId,
      title: input.id,
      phase: input.phase ?? 'done',
      phaseAt: now,
      v: 1,
      latestBuildId: input.latestBuildId,
      archivedAt: input.archivedAt ?? null,
    })
    .run();
}

function seedWorker(
  s: TestServer,
  input: { id: string; machineId: string; status: OarSessionStatus; runEpoch?: number },
): void {
  const now = Date.now();
  s.db
    .insert(session)
    .values({
      id: input.id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId: input.machineId,
      status: input.status,
      runEpoch: input.runEpoch ?? 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
      closedAt: now,
    })
    .run();
}

describe('listReclaimableMachineWorkspaces', () => {
  test.each(['building', 'waiting_merge', 'failed'] as const)(
    'keeps terminal workspace while its unarchived todo is %s',
    (phase) => {
      const s = makeServer();
      seedMachine(s, 'm1');
      seedProject(s, 'p1', null);
      seedWorker(s, { id: 's1', machineId: 'm1', status: 'completed' });
      seedTodo(s, { id: 't1', projectId: 'p1', latestBuildId: 's1', phase });

      const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
      expect(ids).toEqual([]);
    },
  );

  test.each(['done', 'stopped', 'closed'] as const)(
    'reclaims the workspace of an unarchived %s todo (a follow-up rebuilds it from the pushed branch)',
    (phase) => {
      const s = makeServer();
      seedMachine(s, 'm1');
      seedProject(s, 'p1', null);
      seedWorker(s, { id: 's1', machineId: 'm1', status: 'completed' });
      seedTodo(s, { id: 't1', projectId: 'p1', latestBuildId: 's1', phase });

      const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
      expect(ids).toEqual(['s1']);
    },
  );

  test('reclaims terminal workspace when todo is archived', () => {
    const s = makeServer();
    seedMachine(s, 'm1');
    seedProject(s, 'p1', null);
    seedWorker(s, { id: 's1', machineId: 'm1', status: 'completed' });
    seedTodo(s, { id: 't1', projectId: 'p1', latestBuildId: 's1', archivedAt: Date.now() });

    const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
    expect(ids).toEqual(['s1']);
  });

  test('reclaims terminal workspace when project is archived', () => {
    const s = makeServer();
    seedMachine(s, 'm1');
    seedProject(s, 'p1', Date.now());
    seedWorker(s, { id: 's1', machineId: 'm1', status: 'failed' });
    seedTodo(s, { id: 't1', projectId: 'p1', latestBuildId: 's1', archivedAt: null });

    const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
    expect(ids).toEqual(['s1']);
  });

  test('reclaims terminal workspace when no todo references it as latest build', () => {
    const s = makeServer();
    seedMachine(s, 'm1');
    seedProject(s, 'p1', null);
    seedWorker(s, { id: 's1', machineId: 'm1', status: 'disposed' });
    seedWorker(s, { id: 's2', machineId: 'm1', status: 'completed' });
    seedTodo(s, {
      id: 't1',
      projectId: 'p1',
      latestBuildId: 's2',
      archivedAt: null,
      phase: 'building',
    });

    const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
    expect(ids).toEqual(['s1']);
  });

  test('does not reclaim active session', () => {
    const s = makeServer();
    seedMachine(s, 'm1');
    seedProject(s, 'p1', null);
    seedWorker(s, { id: 's1', machineId: 'm1', status: 'active' });
    seedTodo(s, { id: 't1', projectId: 'p1', latestBuildId: 's1', archivedAt: null });

    const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
    expect(ids).toEqual([]);
  });

  test('filters by conversationIds, skips other machines, and ignores non-terminal unlinked statuses', () => {
    const s = makeServer();
    seedMachine(s, 'm1');
    seedMachine(s, 'm2');
    seedProject(s, 'p1', null);
    seedWorker(s, { id: 's-m1-done', machineId: 'm1', status: 'completed' });
    seedWorker(s, { id: 's-m2-done', machineId: 'm2', status: 'completed' });
    seedWorker(s, { id: 's-unlinked-active', machineId: 'm1', status: 'active' });
    seedWorker(s, { id: 's-unlinked-queued', machineId: 'm1', status: 'opening' });

    expect(
      listReclaimableMachineWorkspaces(s.db, {
        machineId: 'm1',
        teamId: s.team.id,
        conversationIds: [],
      }),
    ).toEqual([]);

    expect(
      listReclaimableMachineWorkspaces(s.db, {
        machineId: 'm1',
        teamId: s.team.id,
        conversationIds: ['s-m1-done', 's-m2-done', 's-unlinked-queued'],
      }),
    ).toEqual(['s-m1-done']);
  });

  test('reclaims unlinked interrupted worker workspace', () => {
    const s = makeServer();
    seedMachine(s, 'm1');
    seedProject(s, 'p1', null);
    seedWorker(s, { id: 's-interrupted', machineId: 'm1', status: 'interrupted' });

    const ids = listReclaimableMachineWorkspaces(s.db, { machineId: 'm1', teamId: s.team.id });
    expect(ids).toEqual(['s-interrupted']);
  });
});
