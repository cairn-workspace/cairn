import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findDuplicateProjectRepository,
  gitReceiptStreamPayload,
  projectRepositoryKey,
  selectTaskRepositories,
  shipClientMessageId,
} from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { project, session, todo } from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import { invokeCoordinatorUpdateProject } from '../src/runtime/coordinator/coordinator-update-project.js';
import { deliveryFact } from '../src/runtime/coordinator/delivery-fact.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { buildOarWorkerEventPlan } from '../src/runtime/oar/worker-dispatch-event-plan.js';
import {
  buildCoordinatorShipPromptSection,
  settleOarSessionShipIfPending,
} from '../src/runtime/tasks/task-ship.js';
import { repositoriesOfProjectRow, toProjectRecord } from '../src/state/projects/git.js';
import { projectTurnContextTraced } from '../src/state/projects/project-instructions.js';
import { updateProject } from '../src/state/projects/project-update.js';
import { bootServer } from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function setupServer() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-multi-repo-'));
  const s = bootServer({ authToken: 'multi-repo-owner-token-0123456789abcdef' });
  cleanups.push(() => {
    s.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...s, dir };
}

describe('project repositories schema, migration and validation (#6369)', () => {
  test('migration 0363 turns existing github and local projects into 1-element repository lists', () => {
    const rawDb = new Database(':memory:');
    cleanups.push(() => rawDb.close());
    rawDb.exec(`
      CREATE TABLE project (
        id text PRIMARY KEY,
        repoKind text,
        githubRepo text,
        localPath text,
        localMachineId text,
        baseBranch text
      );
      INSERT INTO project VALUES ('p-gh', 'github', 'example/web', NULL, NULL, 'main');
      INSERT INTO project VALUES ('p-local', 'local', NULL, '/tmp/local-app', 'm-1', 'dev');
      INSERT INTO project VALUES ('p-plain', NULL, NULL, NULL, NULL, NULL);
    `);
    const sql = readFileSync(
      fileURLToPath(new URL('../drizzle/0363_project_repositories.sql', import.meta.url)),
      'utf8',
    );
    for (const stmt of sql.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed) rawDb.exec(trimmed);
    }
    const rows = rawDb.prepare('SELECT id, repositories FROM project ORDER BY id').all() as {
      id: string;
      repositories: string | null;
    }[];
    const byId = new Map(
      rows.map((r) => [r.id, r.repositories ? JSON.parse(r.repositories) : null]),
    );
    expect(byId.get('p-gh')).toEqual([
      { repoKind: 'github', githubRepo: 'example/web', baseBranch: 'main' },
    ]);
    expect(byId.get('p-local')).toEqual([
      {
        repoKind: 'local',
        localPath: '/tmp/local-app',
        localMachineId: 'm-1',
        baseBranch: 'dev',
      },
    ]);
    expect(byId.get('p-plain')).toBeNull();
  });

  test('PATCH /api/projects/:id replaces repositories, mirrors entry 0, and mirrors legacy patches back', async () => {
    const s = setupServer();
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'ghp_test_token', scope: 'repo' },
    );
    s.db
      .insert(project)
      .values({
        id: 'proj-mr',
        name: 'Shop',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'example/web',
        baseBranch: 'main',
      })
      .run();
    const okFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const match = /repos\/([^/]+\/[^/?]+)/.exec(url);
      return new Response(
        JSON.stringify({
          full_name: match?.[1] ?? 'example/web',
          default_branch: 'main',
          permissions: { push: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const updated = await updateProject(
      {
        db: s.db,
        box: s.secretBox,
        githubFetch: okFetch,
        githubBaseFetch: okFetch,
      },
      'proj-mr',
      {
        repositories: [
          { repoKind: 'github', githubRepo: 'example/api', baseBranch: 'release' },
          { repoKind: 'github', githubRepo: 'example/web', baseBranch: 'main' },
        ],
      },
    );
    expect(updated).not.toBeNull();
    expect(updated?.repoKind).toBe('github');
    expect(updated?.githubRepo).toBe('example/api');
    expect(updated?.baseBranch).toBe('release');
    expect(repositoriesOfProjectRow(updated!)).toEqual([
      { repoKind: 'github', githubRepo: 'example/api', baseBranch: 'release' },
      { repoKind: 'github', githubRepo: 'example/web', baseBranch: 'main' },
    ]);
    const record = toProjectRecord(updated!, undefined);
    expect(record.repositories).toHaveLength(2);
    expect(record.githubRepo).toBe('example/api');

    const legacyUpdated = await updateProject(
      {
        db: s.db,
        box: s.secretBox,
        githubFetch: okFetch,
        githubBaseFetch: okFetch,
      },
      'proj-mr',
      { baseBranch: 'trunk' },
    );
    expect(legacyUpdated?.baseBranch).toBe('trunk');
    expect(legacyUpdated?.repositories).toEqual([
      { repoKind: 'github', githubRepo: 'example/api', baseBranch: 'trunk' },
      { repoKind: 'github', githubRepo: 'example/web', baseBranch: 'main' },
    ]);
  });

  test('PATCH rejects duplicates and unreachable repositories with clear user-facing errors', async () => {
    const s = setupServer();
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'ghp_test_token', scope: 'repo' },
    );
    s.db
      .insert(project)
      .values({
        id: 'proj-val',
        name: 'Shop',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'example/web',
        baseBranch: 'main',
      })
      .run();
    const fetch404 = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('example/missing')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ full_name: 'example/web', default_branch: 'main' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await expect(
      updateProject(
        { db: s.db, box: s.secretBox, githubFetch: fetch404, githubBaseFetch: fetch404 },
        'proj-val',
        {
          repositories: [
            { repoKind: 'github', githubRepo: 'example/web', baseBranch: 'main' },
            { repoKind: 'github', githubRepo: 'Example/WEB', baseBranch: 'main' },
          ],
        },
      ),
    ).rejects.toThrow(/Duplicate repository:.*already in this project/i);

    await expect(
      updateProject(
        { db: s.db, box: s.secretBox, githubFetch: fetch404, githubBaseFetch: fetch404 },
        'proj-val',
        {
          repositories: [
            { repoKind: 'github', githubRepo: 'example/web', baseBranch: 'main' },
            { repoKind: 'github', githubRepo: 'example/missing', baseBranch: null },
          ],
        },
      ),
    ).rejects.toThrow(/Repository not reachable: example\/missing/i);

    expect(
      findDuplicateProjectRepository([
        { repoKind: 'github', githubRepo: 'a/b' },
        { repoKind: 'github', githubRepo: 'A/B' },
      ]),
    ).not.toBeNull();
    expect(projectRepositoryKey({ repoKind: 'github', githubRepo: 'Owner/Repo' })).toBe(
      'owner/repo',
    );
  });

  test('coordinator update_project refuses changing repositories and links to settings', async () => {
    const s = setupServer();
    s.db
      .insert(project)
      .values({
        id: 'proj-restrict',
        name: 'Docs',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'example/docs',
      })
      .run();
    const res = await invokeCoordinatorUpdateProject(
      {
        db: s.db,
        teamId: s.team.id,
        secretBox: s.secretBox,
        attachmentsDir: s.dir,
      },
      {
        projectId: 'proj-restrict',
        repositories: [{ repoKind: 'github', githubRepo: 'example/other' }],
      },
    );
    expect(res.ok).toBe(false);
    expect(res.restricted).toBe(true);
    expect(res.restrictedFields).toEqual(['repositories']);
    expect(String(res.settingsUrl)).toContain('/app/project/proj-restrict/settings');
  });
});

describe('multi-repo dispatch, briefs and partial ship reporting (#6369)', () => {
  test('selectTaskRepositories prepares default only by default and adds named secondary repos', () => {
    const repos = [
      { repoKind: 'github' as const, githubRepo: 'example/server', baseBranch: 'main' },
      { repoKind: 'github' as const, githubRepo: 'example/website', baseBranch: 'main' },
      { repoKind: 'github' as const, githubRepo: 'example/docs', baseBranch: 'main' },
    ];
    expect(selectTaskRepositories(repos, 'Fix login rate limit')).toEqual({
      primary: repos[0],
      secondary: [],
    });
    expect(
      selectTaskRepositories(repos, 'Update auth endpoint and adjust example/website plus docs'),
    ).toEqual({
      primary: repos[0],
      secondary: [repos[1], repos[2]],
    });
  });

  test('worker brief, coordinator ship section and dispatch plan expose all repos and separate branches', () => {
    const s = setupServer();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dir, 'streams') });
    s.db
      .insert(project)
      .values({
        id: 'proj-dispatch',
        name: 'Platform',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'example/server',
        baseBranch: 'main',
        repositories: [
          { repoKind: 'github', githubRepo: 'example/server', baseBranch: 'main' },
          { repoKind: 'github', githubRepo: 'example/website', baseBranch: 'release' },
        ],
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: 'sess-mr-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'opening',
        runEpoch: 1,
        projectId: 'proj-dispatch',
        epochCursors: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const ctx = projectTurnContextTraced(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId: 'proj-dispatch',
    });
    expect(ctx?.text).toContain('example/server (default)');
    expect(ctx?.text).toContain('example/website');
    expect(ctx?.text).toContain('base: release');

    const shipSection = buildCoordinatorShipPromptSection(s.db, s.team.id, 'proj-dispatch');
    expect(shipSection).toContain('example/server (default)');
    expect(shipSection).toContain('example/website');

    s.db
      .insert(project)
      .values({
        id: 'proj-local-ship',
        teamId: s.team.id,
        name: 'local-multi',
        repoKind: 'local',
        localPath: '/tmp/secret-ship-root/app',
        repositories: [
          {
            repoKind: 'local',
            githubRepo: null,
            localPath: '/tmp/secret-ship-root/app',
            localMachineId: 'mach-1',
            baseBranch: 'main',
          },
          {
            repoKind: 'local',
            githubRepo: null,
            localPath: '/tmp/secret-ship-root/docs',
            localMachineId: 'mach-1',
            baseBranch: 'main',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
    const localShipSection = buildCoordinatorShipPromptSection(s.db, s.team.id, 'proj-local-ship');
    expect(localShipSection).toContain('local (default), local');
    expect(localShipSection).not.toContain('/tmp/secret-ship-root');

    const defaultOnly = buildOarWorkerEventPlan(
      { db: s.db, store, secretBox: s.secretBox },
      {
        sessionId: 'sess-mr-1',
        runtime: 'codex',
        runEpoch: 1,
        clientMessageId: 'cm-1',
        prompt: 'Fix timeout in webhook handler',
        projectId: 'proj-dispatch',
        runner: null,
      },
    );
    expect(defaultOnly.event.workspace?.repoKind).toBe('github');
    expect(defaultOnly.event.additionalWorkspaces).toBeUndefined();

    const multi = buildOarWorkerEventPlan(
      { db: s.db, store, secretBox: s.secretBox },
      {
        sessionId: 'sess-mr-1',
        runtime: 'codex',
        runEpoch: 1,
        clientMessageId: 'cm-2',
        prompt: 'Update API schema and update example/website to match',
        projectId: 'proj-dispatch',
        runner: null,
      },
    );
    expect(multi.event.additionalWorkspaces).toHaveLength(1);
    const extra = multi.event.additionalWorkspaces?.[0];
    expect(extra?.repoKind).toBe('github');
    if (extra?.repoKind === 'github') {
      expect(extra.cloneUrl).toBe('https://github.com/example/website.git');
      expect(extra.baseBranch).toBe('release');
      expect(extra.branch).not.toBe(multi.event.workspace?.branch);
      expect(extra.branch).toContain('website');
    }
  });

  test('shipping and deliveryFact report partial merge clearly when one repo merged and another did not', async () => {
    const s = setupServer();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dir, 'streams') });
    s.db
      .insert(project)
      .values({
        id: 'proj-ship',
        name: 'Suite',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'example/server',
        baseBranch: 'main',
        repositories: [
          { repoKind: 'github', githubRepo: 'example/server', baseBranch: 'main' },
          { repoKind: 'github', githubRepo: 'example/website', baseBranch: 'main' },
        ],
      })
      .run();
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: 'sess-ship-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'active',
        runEpoch: 2,
        projectId: 'proj-ship',
        epochCursors: {},
        ship: { state: 'shipping', target: 'main', at: now },
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-ship-1',
        teamId: s.team.id,
        projectId: 'proj-ship',
        title: 'Multi-repo ship',
        phase: 'waiting_merge',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: 'sess-ship-1',
      })
      .run();
    store.writeSessionMetadata('sess-ship-1', {
      projectId: 'proj-ship',
      pendingShip: {
        shipId: 'ship-1',
        targetBranch: 'main',
        customInstruction: false,
        startedAt: now,
      },
    });
    const { oarSessionFollowup } = await import('../src/db/schema.js');
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'f-1',
        teamId: s.team.id,
        sessionId: 'sess-ship-1',
        machineId: 'm-1',
        clientMessageId: shipClientMessageId('ship-1'),
        text: 'ship',
        state: 'delivered',
        targetEpoch: 2,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const shaA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const shaB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const receipt = {
      repo: 'example/server',
      branch: 'cairn/task-sess-ship-1',
      headSha: shaA,
      ahead: 1,
      files: ['src/index.ts'],
      pushed: true,
      reason: null,
      ship: {
        state: 'shipped' as const,
        target: 'main',
        headSha: shaA,
        prUrl: 'https://github.com/example/server/pull/10',
        at: now,
      },
      additionalReceipts: [
        {
          repo: 'example/website',
          branch: 'cairn/task-sess-ship-1-website',
          headSha: shaB,
          ahead: 1,
          files: ['src/app.tsx'],
          pushed: false,
          reason: 'push_refused' as const,
          ship: {
            state: 'failed' as const,
            target: 'main',
            headSha: shaB,
            reason: 'branch protection rejected push',
            at: now,
          },
        },
      ],
    };
    await store.append({
      sessionId: 'sess-ship-1',
      runEpoch: 2,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'tool',
          payload: gitReceiptStreamPayload(receipt),
        },
      ],
    });
    const settled = settleOarSessionShipIfPending({
      db: s.db,
      store,
      sessionId: 'sess-ship-1',
      runEpoch: 2,
      terminalStatus: 'completed',
    });
    expect(settled?.state).toBe('failed');
    expect(settled?.reason).toContain('Partial ship:');
    expect(settled?.reason).toContain('example/server shipped');
    expect(settled?.reason).toContain('example/website unmerged');

    const fact = deliveryFact({
      db: s.db,
      projectId: 'proj-ship',
      sessionId: 'sess-ship-1',
      ship: settled,
      receipt,
      hasChanges: true,
    });
    expect(fact.landed).toBe(false);
    expect(fact.text).toContain('example/server');
    expect(fact.text).toContain('example/website');
    expect(fact.text).toContain('merge failed');
    expect(
      s.db.select({ ship: session.ship }).from(session).where(eq(session.id, 'sess-ship-1')).get()
        ?.ship?.state,
    ).toBe('failed');
  });
});
