import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import {
  DEFAULT_ARCHIVED_PROJECT_REPO_TTL_MS,
  DEFAULT_PUSHED_WORKTREE_WARM_WINDOW_MS,
  listReclaimableArchivedProjects,
  listReclaimableMachineWorkspaces,
} from '../src/services/machines/machine-workspaces.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-warm-affinity';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setCapabilities(s: TestServer, machineId: string, extra: Record<string, unknown>): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  if (!row) throw new Error(`missing machine ${machineId}`);
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(row.capabilities ?? { mcpServers: [], skills: [] }),
        ...extra,
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

function insertRunningWorker(
  s: TestServer,
  id: string,
  machineId: string,
  projectId: string | null = null,
): void {
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'opencode',
      machineId,
      projectId,
      status: 'active',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function dispatch(s: TestServer, body: Record<string, unknown>) {
  return s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      prompt: 'Warm affinity scheduling check',
      ...body,
    }),
  });
}

describe('warm-machine affinity scheduling with full-load spill', () => {
  test('prefers warm runner with cached projectId even when warm runner has load 1 vs cold load 0', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const coldId = insertMachine(s, { name: 'runner-cold' });
    const warmId = insertMachine(s, { name: 'runner-warm' });
    const projectId = 'proj-warm-affinity-1';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Warm Project',
      })
      .run();
    setCapabilities(s, coldId, { cachedProjectIds: [] });
    setCapabilities(s, warmId, { cachedProjectIds: [projectId] });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, coldId, () => {}));
    disposables.push(s.machineHub.subscribeMachine(s.team.id, warmId, () => {}));
    s.db
      .update(teamTable)
      .set({ defaultMachineId: coldId })
      .where(eq(teamTable.id, s.team.id))
      .run();

    insertRunningWorker(s, 'sess-warm-load-1', warmId, null);

    const res = await dispatch(s, { projectId, clientMessageId: 'warm-pick-1' });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { machineId: string };
    expect(json.machineId).toBe(warmId);
  });

  test('spills to cold runner when warm runner exceeds load delta threshold', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const coldId = insertMachine(s, { name: 'runner-cold-spill' });
    const warmId = insertMachine(s, { name: 'runner-warm-busy' });
    const projectId = 'proj-warm-spill-1';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Spill Project',
      })
      .run();
    setCapabilities(s, coldId, { cachedProjectIds: [] });
    setCapabilities(s, warmId, { cachedProjectIds: [projectId] });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, coldId, () => {}));
    disposables.push(s.machineHub.subscribeMachine(s.team.id, warmId, () => {}));

    insertRunningWorker(s, 'sess-busy-1', warmId, null);
    insertRunningWorker(s, 'sess-busy-2', warmId, null);

    const res = await dispatch(s, { projectId, clientMessageId: 'warm-spill-1' });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { machineId: string };
    expect(json.machineId).toBe(coldId);
  });
});

describe('archived project repo and pushed worktree reclamation', () => {
  test('reclaims archived project repos older than 7 days with no active sessions', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const now = 2_000_000_000_000;
    const oldArchivedId = 'proj-archived-old';
    const freshArchivedId = 'proj-archived-fresh';
    const busyArchivedId = 'proj-archived-busy';
    const machineId = insertMachine(s, { name: 'runner-reclaim' });

    s.db
      .insert(projectTable)
      .values([
        {
          id: oldArchivedId,
          teamId: s.team.id,
          name: 'Old Archived',
          archivedAt: now - DEFAULT_ARCHIVED_PROJECT_REPO_TTL_MS - 1_000,
        },
        {
          id: freshArchivedId,
          teamId: s.team.id,
          name: 'Fresh Archived',
          archivedAt: now - 2 * 86_400_000,
        },
        {
          id: busyArchivedId,
          teamId: s.team.id,
          name: 'Busy Archived',
          archivedAt: now - DEFAULT_ARCHIVED_PROJECT_REPO_TTL_MS - 1_000,
        },
      ])
      .run();

    insertRunningWorker(s, 'sess-busy-archived', machineId, busyArchivedId);

    const reclaimable = listReclaimableArchivedProjects(s.db, {
      teamId: s.team.id,
      projectIds: [oldArchivedId, freshArchivedId, busyArchivedId],
      now,
    });
    expect(reclaimable).toEqual([oldArchivedId]);
  });

  test('reclaims pushed completed worktree on an open review todo only after warm window expires', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const now = 2_000_000_000_000;
    const machineId = insertMachine(s, { name: 'runner-pushed' });
    const projectId = 'proj-pushed-1';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Pushed Project',
      })
      .run();

    const stalePushedId = 'sess-pushed-stale-111';
    const recentPushedId = 'sess-pushed-fresh-222';
    s.db
      .insert(sessionTable)
      .values([
        {
          id: stalePushedId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'opencode',
          machineId,
          projectId,
          status: 'completed',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          createdAt: now - DEFAULT_PUSHED_WORKTREE_WARM_WINDOW_MS - 60_000,
          updatedAt: now - DEFAULT_PUSHED_WORKTREE_WARM_WINDOW_MS - 1_000,
        },
        {
          id: recentPushedId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'opencode',
          machineId,
          projectId,
          status: 'completed',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          createdAt: now - 30 * 60_000,
          updatedAt: now - 30 * 60_000,
        },
      ])
      .run();

    s.db
      .insert(todoTable)
      .values([
        {
          id: 'todo-stale-pushed',
          teamId: s.team.id,
          projectId,
          seqNum: 1,
          title: 'Stale Pushed',
          phase: 'waiting_merge',
          phaseAt: now - 10_000_000,
          latestBuildId: stalePushedId,
        },
        {
          id: 'todo-recent-pushed',
          teamId: s.team.id,
          projectId,
          seqNum: 2,
          title: 'Recent Pushed',
          phase: 'waiting_merge',
          phaseAt: now - 10_000_000,
          latestBuildId: recentPushedId,
        },
      ])
      .run();

    const withReceipt = listReclaimableMachineWorkspaces(s.db, {
      machineId,
      teamId: s.team.id,
      conversationIds: [stalePushedId, recentPushedId],
      hasRequiredGitReceipt: () => true,
      now,
    });
    expect(withReceipt).toEqual([stalePushedId]);

    const withoutReceipt = listReclaimableMachineWorkspaces(s.db, {
      machineId,
      teamId: s.team.id,
      conversationIds: [stalePushedId, recentPushedId],
      hasRequiredGitReceipt: () => false,
      now,
    });
    expect(withoutReceipt).toEqual([]);
  });
});
