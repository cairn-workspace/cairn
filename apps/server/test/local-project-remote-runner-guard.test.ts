import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineOarWorkerEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import {
  chief,
  chiefThread,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { runGit } from '../src/lib/git.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  COORDINATOR_WORKSPACE_FOLDER_OFFLINE,
  coordinatorWorkspaceTarget,
} from '../src/services/coordinator/coordinator-workspace.js';
import {
  resumeParkedOarWorkersForMachine,
  sessionWorkspaceOnRunner,
} from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-local-project-remote-guard';
const disposables: Array<() => void> = [];
const tempDirs: string[] = [];

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'qa-5702',
  GIT_AUTHOR_EMAIL: 'qa-5702@localhost',
  GIT_COMMITTER_NAME: 'qa-5702',
  GIT_COMMITTER_EMAIL: 'qa-5702@localhost',
};

function makeTemp(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

async function makeLocalGitRepo(): Promise<string> {
  const dir = makeTemp('cairn-5702-repo-');
  expect((await runGit(['init', '-b', 'main', dir], { env: GIT_ENV })).code).toBe(0);
  writeFileSync(join(dir, 'README.md'), '# local repo\n');
  expect((await runGit(['add', '.'], { cwd: dir, env: GIT_ENV })).code).toBe(0);
  expect((await runGit(['commit', '-m', 'init'], { cwd: dir, env: GIT_ENV })).code).toBe(0);
  return realpathSync(dir);
}

afterEach(() => {
  for (const dispose of disposables.splice(0).reverse()) dispose();
  for (const dir of tempDirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

describe('local project ownership guard across cross-runner move, parked resume, and coordinator workspace (#5702)', () => {
  test('sessionWorkspaceOnRunner refuses moving an unbound local project to another remote runner while keeping same-runner resume', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const sourceRunnerId = insertMachine(s, { name: 'tw-dev', kind: 'local' });
    const remoteRunnerId = insertMachine(s, { name: 'mac-mini', kind: 'remote' });
    const repo = await makeLocalGitRepo();
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'unbound-local-handoff',
        repoKind: 'local',
        localPath: repo,
        localMachineId: null,
      })
      .run();

    const sessionId = newRecordId();
    const now = nowMs();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'rate_limited',
        machineId: sourceRunnerId,
        runEpoch: 1,
        epochCursors: {},
        dispatchClientMessageId: 'qa-5702-handoff-1',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const deps = { db: s.db, store: oarStreamStoreOf(s.ctx) };
    deps.store.writeSessionMetadata(sessionId, {
      prompt: 'Inspect local repo',
      projectId,
      workspace: {
        repoKind: 'local',
        projectId,
        localPath: repo,
        baseBranch: 'main',
      },
    });

    const row = { id: sessionId, machineId: sourceRunnerId, runEpoch: 1 };
    expect(sessionWorkspaceOnRunner(deps, row, projectId, remoteRunnerId)).toBe('unreachable');
    expect(sessionWorkspaceOnRunner(deps, row, projectId, sourceRunnerId)).toMatchObject({
      kind: 'repo-worktree',
      workspace: { repoKind: 'local', projectId, localPath: repo },
    });
  });

  test('resumeParkedOarWorkersForMachine never resumes an unbound local project onto a remote runner', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const remoteRunnerId = insertMachine(s, { name: 'mac-mini', kind: 'remote' });
    const localRunnerId = insertMachine(s, { name: 'tw-dev', kind: 'local' });
    const remoteEvents: MachineOarWorkerEvent[] = [];
    const localEvents: MachineOarWorkerEvent[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, remoteRunnerId, (ev) => {
        if (ev.type === 'oar.worker') remoteEvents.push(ev);
      }),
      s.machineHub.subscribeMachine(s.team.id, localRunnerId, (ev) => {
        if (ev.type === 'oar.worker') localEvents.push(ev);
      }),
    );

    const repo = await makeLocalGitRepo();
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'unbound-local-parked',
        repoKind: 'local',
        localPath: repo,
        localMachineId: null,
      })
      .run();

    const sessionId = newRecordId();
    const now = nowMs();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'parked_offline',
        machineId: null,
        runEpoch: 1,
        epochCursors: {},
        dispatchClientMessageId: 'qa-5702-parked-1',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      prompt: 'Resume parked task on local repo',
      projectId,
      workspace: {
        repoKind: 'local',
        projectId,
        localPath: repo,
        baseBranch: 'main',
      },
    });

    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    expect(resumeParkedOarWorkersForMachine(dispatchDeps, remoteRunnerId)).toBe(0);
    expect(remoteEvents).toHaveLength(0);
    expect(
      s.db
        .select({ status: sessionTable.status })
        .from(sessionTable)
        .where(eq(sessionTable.id, sessionId))
        .get()?.status,
    ).toBe('parked_offline');

    expect(resumeParkedOarWorkersForMachine(dispatchDeps, localRunnerId)).toBe(1);
    expect(localEvents).toHaveLength(1);
    expect(localEvents[0]?.workspace).toMatchObject({ repoKind: 'local', localPath: repo });
  });

  test('coordinatorWorkspaceTarget routes bound local projects only to localMachineId and refuses remote runners for unbound local projects', () => {
    const db = openMemoryDb();
    const { user, team } = seed(db);
    const now = Date.now();
    db.insert(chief)
      .values({ id: 'chief-5702', userId: user.id, teamId: team.id, createdAt: now })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'thread-5702',
        chiefId: 'chief-5702',
        userId: user.id,
        teamId: team.id,
        projectId: null,
        title: 'Coordinator',
        sessionId: 'sess-5702',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    db.insert(machineTable)
      .values([
        {
          id: 'm-owner-local',
          teamId: team.id,
          name: 'tw-dev',
          kind: 'local',
          tokenHash: 'h-owner',
          lastSeenAt: now,
          retiredAt: null,
          capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
        },
        {
          id: 'm-other-remote',
          teamId: team.id,
          name: 'mac-mini',
          kind: 'remote',
          tokenHash: 'h-remote',
          lastSeenAt: now,
          retiredAt: null,
          capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
        },
      ])
      .run();

    db.insert(projectTable)
      .values([
        {
          id: 'proj-bound-local',
          teamId: team.id,
          name: 'Bound Local',
          repoKind: 'local',
          localPath: '/home/alice/cairn-project-main',
          localMachineId: 'm-owner-local',
        },
        {
          id: 'proj-unbound-local',
          teamId: team.id,
          name: 'Unbound Local',
          repoKind: 'local',
          localPath: '/home/alice/cairn-project-main',
          localMachineId: null,
        },
      ])
      .run();

    const connected = new Set<string>(['m-owner-local', 'm-other-remote']);
    const deps = {
      db,
      machineHub: {
        isConnected: (id: string) => connected.has(id),
      } as never,
    };

    const boundTarget = coordinatorWorkspaceTarget(
      deps,
      {
        id: 'step-bound',
        buildId: 'conv-bound',
        prompt: 'check files',
        scopeProjectId: 'proj-bound-local',
        targetMachineId: 'm-other-remote',
      },
      team.id,
    );
    expect(boundTarget).toMatchObject({
      kind: 'ready',
      machineId: 'm-owner-local',
    });

    connected.delete('m-owner-local');
    const boundOffline = coordinatorWorkspaceTarget(
      deps,
      {
        id: 'step-bound-offline',
        buildId: 'conv-bound',
        prompt: 'check files',
        scopeProjectId: 'proj-bound-local',
        targetMachineId: 'm-other-remote',
      },
      team.id,
    );
    expect(boundOffline).toEqual({
      kind: 'refused',
      text: COORDINATOR_WORKSPACE_FOLDER_OFFLINE,
    });

    const unboundRemote = coordinatorWorkspaceTarget(
      deps,
      {
        id: 'step-unbound-remote',
        buildId: 'conv-unbound',
        prompt: 'check files',
        scopeProjectId: 'proj-unbound-local',
        targetMachineId: 'm-other-remote',
      },
      team.id,
    );
    expect(unboundRemote).toEqual({
      kind: 'refused',
      text: COORDINATOR_WORKSPACE_FOLDER_OFFLINE,
    });
  });
});
