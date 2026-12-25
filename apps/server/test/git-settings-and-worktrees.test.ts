import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  gitReceiptStreamPayload,
  type MachineStreamEvent,
  type MachineWorktreesRemoveResult,
} from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER } from '../src/db/client.js';
import { build, machine, project, session, threadPr, todo } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import type { FetchLike } from '../src/lib/github.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { deliveryFact } from '../src/services/coordinator/delivery-fact.js';
import { archiveCleanWorktreesForBuild } from '../src/services/machines/machine-worktrees.js';
import { redactStreamRecordPayload } from '../src/services/oar/oar-stream-file-io.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { buildOarWorkerEvent } from '../src/services/oar/oar-worker-dispatch.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { resolveOarWorkerPlacement } from '../src/services/oar/worker-dispatch-event-plan.js';
import { createPrAutoFixWatcher } from '../src/services/tasks/pr-autofix.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const temps: string[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function boot(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

function attachRunner(
  s: TestServer,
  name: string,
  answer?: (
    event: Extract<MachineStreamEvent, { type: 'machine.worktrees.remove' }>,
  ) => MachineWorktreesRemoveResult,
) {
  const id = insertMachine(s, { name });
  const token = `wt-token-${name}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machine.id, id))
    .run();
  const requests: Extract<MachineStreamEvent, { type: 'machine.worktrees.remove' }>[] = [];
  const unsubscribe =
    answer === undefined
      ? () => {}
      : s.machineHub.subscribeMachine(s.team.id, id, (event) => {
          if (event.type !== 'machine.worktrees.remove') return;
          requests.push(event);
          void s.app.request(`/api/machine/worktrees/remove/${event.requestId}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              connectionId: s.machineHub.connectionId(id),
              result: answer(event),
            }),
          });
        });
  return { id, token, requests, unsubscribe };
}

describe('git settings and team worktrees (#6370)', () => {
  test('bootstrap exposes default gitSettings and PATCH updates one or both fields with validation', async () => {
    const s = boot();
    const initial = (await (await s.app.request('/api/bootstrap')).json()) as {
      gitSettings?: { branchPrefix: string; autoFixNewPrs: boolean; autoArchiveMerged: boolean };
    };
    expect(initial.gitSettings).toEqual({
      branchPrefix: 'cairn',
      autoFixNewPrs: true,
      autoArchiveMerged: false,
    });

    const disableFix = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      autoFixNewPrs: false,
    });
    expect(disableFix.status).toBe(200);
    expect(await disableFix.json()).toEqual({
      branchPrefix: 'cairn',
      autoFixNewPrs: false,
      autoArchiveMerged: false,
    });

    const enableArchive = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      autoArchiveMerged: true,
    });
    expect(enableArchive.status).toBe(200);
    expect(await enableArchive.json()).toEqual({
      branchPrefix: 'cairn',
      autoFixNewPrs: false,
      autoArchiveMerged: true,
    });

    const setPrefix = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      branchPrefix: '  alex/dev  ',
    });
    expect(setPrefix.status).toBe(200);
    expect(await setPrefix.json()).toEqual({
      branchPrefix: 'alex/dev',
      autoFixNewPrs: false,
      autoArchiveMerged: true,
    });

    const both = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      branchPrefix: 'team-x',
      autoFixNewPrs: true,
    });
    expect(both.status).toBe(200);
    expect(await both.json()).toEqual({
      branchPrefix: 'team-x',
      autoFixNewPrs: true,
      autoArchiveMerged: true,
    });

    const after = (await (await s.app.request('/api/bootstrap')).json()) as {
      gitSettings?: { branchPrefix: string; autoFixNewPrs: boolean; autoArchiveMerged: boolean };
    };
    expect(after.gitSettings).toEqual({
      branchPrefix: 'team-x',
      autoFixNewPrs: true,
      autoArchiveMerged: true,
    });

    for (const bad of ['', '   ', 'bad prefix', 'a..b', 'foo/.bar', 'foo.lock', '/lead', 'tail/']) {
      const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
        branchPrefix: bad,
      });
      expect(res.status, `expected 400 for prefix ${JSON.stringify(bad)}`).toBe(400);
    }

    const unknown = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      extra: true,
    });
    expect(unknown.status).toBe(400);
  });

  test('migration 0362 preserves existing team and machine rows with defaults', () => {
    const dir = makeTestTempDir('cairn-6370-mig-');
    temps.push(dir);
    mkdirSync(join(dir, 'meta'), { recursive: true });
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as {
      entries: Array<{
        tag: string;
        when: number;
        idx: number;
        version: string;
        breakpoints: boolean;
      }>;
    };
    const idx = journal.entries.findIndex((entry) => entry.tag === '0362_team_git_settings');
    expect(idx).toBeGreaterThan(0);
    const prior = journal.entries.slice(0, idx);
    for (const entry of prior) {
      copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
    }
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: prior }),
    );
    const dbPath = join(dir, 'test.sqlite');
    const sqlite = new Database(dbPath);
    migrate(drizzle(sqlite), { migrationsFolder: dir });
    sqlite
      .prepare('INSERT INTO team (id, name, createdAt) VALUES (?, ?, ?)')
      .run('team-old', 'Legacy', 1700000000000);
    sqlite
      .prepare('INSERT INTO machine (id, teamId, name) VALUES (?, ?, ?)')
      .run('mach-old', 'team-old', 'Mini');
    sqlite.close();

    const upgraded = new Database(dbPath);
    migrate(drizzle(upgraded), { migrationsFolder: MIGRATIONS_FOLDER });
    const teamRow = upgraded
      .prepare('SELECT id, gitBranchPrefix, gitAutoFixNewPrs FROM team WHERE id = ?')
      .get('team-old') as { id: string; gitBranchPrefix: string; gitAutoFixNewPrs: number };
    expect(teamRow).toEqual({
      id: 'team-old',
      gitBranchPrefix: 'cairn',
      gitAutoFixNewPrs: 1,
    });
    const machineRow = upgraded
      .prepare('SELECT id, worktrees FROM machine WHERE id = ?')
      .get('mach-old') as { id: string; worktrees: string | null };
    expect(machineRow).toEqual({ id: 'mach-old', worktrees: null });
    upgraded.close();
  });

  test('autoFixNewPrs applies only to newly created thread_pr rows', async () => {
    const s = boot();
    const projectId = newRecordId();
    const now = nowMs();
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'autofix-proj',
        repoKind: 'github',
        githubRepo: 'acme/web',
        baseBranch: 'main',
      })
      .run();

    const existingTodo = newRecordId();
    const existingBuild = newRecordId();
    const newTodo = newRecordId();
    const newBuild = newRecordId();
    s.db
      .insert(todo)
      .values([
        {
          id: existingTodo,
          teamId: s.team.id,
          projectId,
          title: 'old pr',
          spec: '',
          phase: 'waiting_merge',
          phaseAt: now,
          seqNum: 1,
          latestBuildId: existingBuild,
        },
        {
          id: newTodo,
          teamId: s.team.id,
          projectId,
          title: 'new pr',
          spec: '',
          phase: 'waiting_merge',
          phaseAt: now,
          seqNum: 2,
          latestBuildId: newBuild,
        },
      ])
      .run();

    s.db
      .insert(build)
      .values([
        {
          id: existingBuild,
          todoId: existingTodo,
          withPlan: false,
          triggerSource: 'user',
          prNumber: 10,
          prUrl: 'https://github.com/acme/web/pull/10',
          createdAt: now,
        },
        {
          id: newBuild,
          todoId: newTodo,
          withPlan: false,
          triggerSource: 'user',
          prNumber: 11,
          prUrl: 'https://github.com/acme/web/pull/11',
          createdAt: now,
        },
      ])
      .run();

    s.db
      .insert(session)
      .values([
        {
          id: existingBuild,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'completed',
          runEpoch: 1,
          epochCursors: {},
          checkpointEveryRecords: 50,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: newBuild,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'completed',
          runEpoch: 1,
          epochCursors: {},
          checkpointEveryRecords: 50,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    s.db
      .insert(threadPr)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        threadId: existingTodo,
        buildId: existingBuild,
        repo: 'acme/web',
        number: 10,
        title: 'Old PR',
        url: 'https://github.com/acme/web/pull/10',
        state: 'open',
        headRef: 'cairn/task-old',
        baseRef: 'main',
        autoFix: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const patch = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      autoFixNewPrs: false,
    });
    expect(patch.status).toBe(200);

    const headSha = '1111111111111111111111111111111111111111';
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      const match = /\/pulls\/(\d+)/.exec(url);
      if (match) {
        const n = Number(match[1]);
        return new Response(
          JSON.stringify({
            state: 'open',
            merged: false,
            draft: false,
            title: `PR ${n}`,
            body: '',
            html_url: `https://github.com/acme/web/pull/${n}`,
            mergeable_state: 'clean',
            additions: 1,
            deletions: 0,
            head: { sha: headSha, ref: n === 10 ? 'cairn/task-old' : 'cairn/task-new' },
            base: { sha: '0000000000000000000000000000000000000000', ref: 'main' },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-remaining': '4990',
              'x-ratelimit-limit': '5000',
            },
          },
        );
      }
      if (url.includes('/check-runs')) {
        return new Response(JSON.stringify({ check_runs: [] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-remaining': '4990',
            'x-ratelimit-limit': '5000',
          },
        });
      }
      return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    };

    const watcher = createPrAutoFixWatcher(
      {
        db: s.db,
        hub: s.ctx.hub,
        machineHub: s.ctx.machineHub,
        user: s.user,
        convHub: s.ctx.convHub,
        box: s.ctx.secretBox,
        attachmentsDir: s.attachmentsDir,
        githubFetch,
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      },
      { githubFetch },
    );

    await watcher.sweep(now);

    const oldRow = s.db.select().from(threadPr).where(eq(threadPr.buildId, existingBuild)).get();
    const newRow = s.db.select().from(threadPr).where(eq(threadPr.buildId, newBuild)).get();
    expect(oldRow?.autoFix).toBe(true);
    expect(newRow?.autoFix).toBe(false);
  });

  test('dispatch carries custom branchPrefix while existing sessions keep their branch', async () => {
    const s = boot();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const projectId = newRecordId();
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'prefix-proj',
        repoKind: 'github',
        githubRepo: 'acme/api',
        baseBranch: 'main',
      })
      .run();

    const oldSession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
    });
    const oldEvent = buildOarWorkerEvent(
      { db: s.db, store, secretBox: s.secretBox },
      {
        sessionId: oldSession.id,
        runtime: 'claude',
        runEpoch: 1,
        clientMessageId: 'm-old',
        prompt: 'old task',
        projectId,
        runner: { id: 'm1', name: 'M1' },
      },
    );
    expect(oldEvent.workspace?.branch).toBe(`cairn/task-${oldSession.id}`);

    const patch = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
      branchPrefix: 'alex/work',
    });
    expect(patch.status).toBe(200);

    const newSession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
    });
    const newEvent = buildOarWorkerEvent(
      { db: s.db, store, secretBox: s.secretBox },
      {
        sessionId: newSession.id,
        runtime: 'claude',
        runEpoch: 1,
        clientMessageId: 'm-new',
        prompt: 'new task',
        projectId,
        runner: { id: 'm1', name: 'M1' },
      },
    );
    expect(newEvent.workspace?.branch).toBe(`alex/work/task-${newSession.id}`);

    const oldFollowup = resolveOarWorkerPlacement(
      { db: s.db, store },
      { sessionId: oldSession.id, projectId },
    );
    expect(oldFollowup.kind).toBe('repo-worktree');
    if (oldFollowup.kind === 'repo-worktree') {
      expect(oldFollowup.workspace.branch).toBe(`cairn/task-${oldSession.id}`);
    }

    const legacySession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
    });
    store.writeSessionMetadata(legacySession.id, {
      workspace: {
        repoKind: 'github',
        projectId,
        cloneUrl: 'https://github.com/acme/api.git',
        baseBranch: 'main',
      },
    });
    const legacyPlacement = resolveOarWorkerPlacement(
      { db: s.db, store },
      { sessionId: legacySession.id, projectId },
    );
    expect(legacyPlacement.kind).toBe('repo-worktree');
    if (legacyPlacement.kind === 'repo-worktree') {
      expect(legacyPlacement.workspace.branch).toBeUndefined();
    }

    const sid = '8sQmfu2OHk7duEx3FgMIG';
    const customBranch = `alex/work/task-${sid}`;
    const payload = gitReceiptStreamPayload({
      branch: customBranch,
      headSha: 'a'.repeat(40),
      ahead: 1,
      pushed: true,
      reason: 'push_refused',
      files: ['src/index.ts'],
      detail: `token sk-${'a1B2c3D4e5'.repeat(3)}`,
    });
    const redacted = redactStreamRecordPayload(sid, payload, customBranch);
    const out = (redacted.value as { output: { branch: string; detail: string } }).output;
    expect(out.branch).toBe(customBranch);
    expect(out.detail).toContain('[REDACTED]');

    const fact = deliveryFact({
      db: s.db,
      projectId,
      sessionId: sid,
      branch: customBranch,
      ship: null,
      receipt: null,
      hasChanges: true,
    });
    expect(fact.text).toContain(customBranch);
  });

  test('reports, enriches, and safely removes worktrees via runner reply', async () => {
    const s = boot();
    const projectId = newRecordId();
    const todoId = newRecordId();
    const doneSessionId = 'aaaaaaaaaaaaaaaaaaaaa';
    const busySessionId = 'bbbbbbbbbbbbbbbbbbbbb';
    const now = nowMs();

    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'wt-proj',
        repoKind: 'github',
        githubRepo: 'acme/wt',
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Task 1',
        spec: '',
        phase: 'waiting_merge',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: doneSessionId,
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: busySessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        checkpointEveryRecords: 50,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const online = attachRunner(s, 'studio', (ev) => {
      if (ev.worktreeId === busySessionId) {
        return { status: 'running', error: 'still active on runner' };
      }
      if (ev.worktreeId === 'ccccccccccccccccccccc') {
        return { status: 'not_found' };
      }
      return { status: 'removed' };
    });
    const offline = attachRunner(s, 'mini');

    try {
      const badReport = await s.app.request(`/api/machine/${offline.id}/worktrees`, {
        method: 'POST',
        headers: { authorization: `Bearer ${online.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ worktrees: [] }),
      });
      expect(badReport.status).toBe(401);

      const reportRes = await s.app.request(`/api/machine/${online.id}/worktrees`, {
        method: 'POST',
        headers: { authorization: `Bearer ${online.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          worktrees: [
            {
              id: doneSessionId,
              projectId,
              branch: `alex/task-${doneSessionId}`,
              lastUsedAt: 1700000000000,
              sizeBytes: 4096,
              running: false,
              onlyHere: false,
            },
            {
              id: busySessionId,
              projectId,
              branch: `alex/task-${busySessionId}`,
              running: false,
              onlyHere: true,
            },
            {
              id: 'ccccccccccccccccccccc',
              projectId,
              branch: 'cairn/task-stale',
            },
          ],
        }),
      });
      expect(reportRes.status).toBe(200);

      const listRes = await s.app.request(`/api/teams/${s.team.id}/worktrees`);
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as {
        worktrees: Array<{
          id: string;
          machineId: string;
          todoId: string | null;
          running: boolean;
          onlyHere: boolean;
          sizeBytes: number | null;
        }>;
      };
      expect(listed.worktrees).toHaveLength(3);
      expect(listed.worktrees.find((w) => w.id === doneSessionId)).toMatchObject({
        machineId: online.id,
        todoId,
        running: false,
        onlyHere: false,
        sizeBytes: 4096,
      });
      expect(listed.worktrees.find((w) => w.id === busySessionId)).toMatchObject({
        machineId: online.id,
        running: true,
        onlyHere: true,
      });

      const delBusy = await req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/worktrees/${online.id}/${busySessionId}`,
      );
      expect(delBusy.status).toBe(409);

      const delOffline = await req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/worktrees/${offline.id}/${doneSessionId}`,
      );
      expect(delOffline.status).toBe(409);

      const delStale = await req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/worktrees/${online.id}/ccccccccccccccccccccc`,
      );
      expect(delStale.status).toBe(404);

      const delOk = await req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/worktrees/${online.id}/${doneSessionId}`,
      );
      expect(delOk.status).toBe(200);
      expect(await delOk.json()).toEqual({ ok: true });

      const afterRes = await s.app.request(`/api/teams/${s.team.id}/worktrees`);
      const after = (await afterRes.json()) as { worktrees: Array<{ id: string }> };
      expect(after.worktrees.map((w) => w.id)).toEqual([busySessionId]);
    } finally {
      online.unsubscribe();
      offline.unsubscribe();
    }
  });

  test('archiveCleanWorktreesForBuild respects autoArchiveMerged and onlyIfClean', async () => {
    const s = boot();
    const cleanBuildId = 'ffffffffffffffffffff1';
    const dirtyBuildId = 'ffffffffffffffffffff2';
    const online = attachRunner(s, 'archive-box', (event) => {
      if (event.worktreeId === cleanBuildId && event.onlyIfClean) return { status: 'removed' };
      return { status: 'dirty', error: 'Worktree has uncommitted or unpushed changes' };
    });
    try {
      await s.app.request(`/api/machine/${online.id}/worktrees`, {
        method: 'POST',
        headers: { authorization: `Bearer ${online.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          worktrees: [
            {
              id: cleanBuildId,
              branch: `cairn/task-${cleanBuildId}`,
              running: false,
              onlyHere: false,
            },
            {
              id: dirtyBuildId,
              branch: `cairn/task-${dirtyBuildId}`,
              running: false,
              onlyHere: true,
            },
          ],
        }),
      });
      expect(await archiveCleanWorktreesForBuild(s, s.team.id, cleanBuildId)).toBe(0);
      expect(online.requests).toHaveLength(0);
      await req(s.app, 'PATCH', `/api/teams/${s.team.id}/git-settings`, {
        autoArchiveMerged: true,
      });
      expect(await archiveCleanWorktreesForBuild(s, s.team.id, dirtyBuildId)).toBe(0);
      expect(online.requests).toHaveLength(0);
      expect(await archiveCleanWorktreesForBuild(s, s.team.id, cleanBuildId)).toBe(1);
      expect(online.requests).toHaveLength(1);
      expect(online.requests[0]).toMatchObject({
        type: 'machine.worktrees.remove',
        worktreeId: cleanBuildId,
        onlyIfClean: true,
      });
      const afterRes = await s.app.request(`/api/teams/${s.team.id}/worktrees`);
      const after = (await afterRes.json()) as { worktrees: Array<{ id: string }> };
      expect(after.worktrees.map((w) => w.id)).toEqual([dirtyBuildId]);
    } finally {
      online.unsubscribe();
    }
  });
});
