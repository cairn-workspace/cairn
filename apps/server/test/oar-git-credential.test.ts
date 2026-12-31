import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { GITHUB_CONNECTION_OAUTH, type MachineStreamEvent } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  OAR_QUOTA_CONTROL_KIND,
  OAR_QUOTA_CONTROL_PREFIX,
} from '../src/accounts/providers/quota-classifier.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  machine as machineTable,
  oarSessionFollowup,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { dispatchOarWorker } from '../src/runtime/oar/oar-worker-dispatch.js';
import { stopActiveStepsAfterExit } from '../src/runtime/tasks/build-stop.js';
import { updateTodo } from '../src/runtime/tasks/todos.js';
import { githubAuthFake } from './fakes/github-auth.js';
import { bootServer, insertMachine, seedTaskModel, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setMachineToken(s: TestServer, machineId: string, token: string): void {
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
}

function postCredential(s: TestServer, token: string, body: Record<string, unknown>) {
  return s.app.request('/api/machine/oar/credential', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      requestId: `cred-${Math.random().toString(36).slice(2)}`,
      ...body,
    }),
  });
}

describe('control-plane OAR git credential and close-teardown parity', () => {
  test('GITHUB_CONNECTION_OAUTH requests workflow scope', () => {
    expect(GITHUB_CONNECTION_OAUTH.scope.split(/\s+/)).toContain('workflow');
  });

  test('POST /api/machine/oar/credential issues and refreshes GitHub and hosted credentials across github, hosted, and GitHub-backed local projects', async () => {
    const gh = githubAuthFake({ user: { id: 7, login: 'octo', name: 'Octo' } });
    gh.knowGrant('ghu_initial_session_token_secret', 'ghr_refresh_token_secret', 'octo');
    const logs: string[] = [];
    const s = bootServer({
      logger: pino({ level: 'trace' }, { write: (line) => logs.push(line) }),
      githubFetch: gh.fetch,
      oauthFetch: gh.fetch,
      oauthClient: { clientId: 'cid-oar-git', clientSecret: 'cs-oar-git' },
    });
    disposables.push(() => s.dispose());

    const oauthExpiresAt = Date.now() + 3600_000;
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        login: 'octo',
        githubUserId: 7,
        githubName: 'Octo',
        accessToken: 'ghu_initial_session_token_secret',
        refreshToken: 'ghr_refresh_token_secret',
        accessTokenExpiresAt: oauthExpiresAt,
        scope: 'read:user,repo,workflow',
      },
    );

    const machine1 = insertMachine(s, { name: 'tw-dev-local' });
    const machine2 = insertMachine(s, { name: 'mac-mini-remote' });
    setMachineToken(s, machine1, 'mach-tok-1');
    setMachineToken(s, machine2, 'mach-tok-2');
    const machine2Events: MachineStreamEvent[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machine1, () => {}),
      s.machineHub.subscribeMachine(s.team.id, machine2, (ev) => {
        machine2Events.push(ev);
      }),
    );
    seedTaskModel(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const localRepoDir = makeTestTempDir('cairn-local-git-');
    disposables.push(() => releaseTestTempDir(localRepoDir));
    mkdirSync(localRepoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: localRepoDir });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:xiechimon/cairn.git'], {
      cwd: localRepoDir,
    });

    const localProjId = 'proj-local-github';
    const githubProjId = 'proj-github-direct';
    const hostedProjId = 'proj-hosted-direct';
    s.db
      .insert(projectTable)
      .values([
        {
          id: localProjId,
          teamId: s.team.id,
          name: 'CairnLocal',
          repoKind: 'local',
          localPath: localRepoDir,
          localMachineId: machine1,
          baseBranch: 'main',
        },
        {
          id: githubProjId,
          teamId: s.team.id,
          name: 'OfferGithub',
          repoKind: 'github',
          githubRepo: 'xiechimon/offer',
          baseBranch: 'main',
        },
        {
          id: hostedProjId,
          teamId: s.team.id,
          name: 'HostedAlpha',
          repoKind: 'hosted',
          repoName: 'hosted-alpha',
          baseBranch: 'main',
        },
      ])
      .run();

    const remoteOnMacMini = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId: machine2,
      projectId: localProjId,
      prompt: 'Fix workflow on remote Mac mini',
      clientMessageId: 'dispatch-local-to-remote-1',
    });

    const startEv = machine2Events.find((ev) => ev.type === 'oar.worker');
    expect(startEv?.type === 'oar.worker' ? startEv.workspace : null).toMatchObject({
      repoKind: 'github',
      projectId: localProjId,
      cloneUrl: 'https://github.com/xiechimon/cairn.git',
    });

    const foreignRes = await postCredential(s, 'mach-tok-1', {
      sessionId: remoteOnMacMini.workerSessionId,
      runEpoch: 1,
    });
    expect(foreignRes.status).toBe(404);

    const staleRes = await postCredential(s, 'mach-tok-2', {
      sessionId: remoteOnMacMini.workerSessionId,
      runEpoch: 99,
    });
    expect(staleRes.status).toBe(409);

    const credRes1 = await postCredential(s, 'mach-tok-2', {
      sessionId: remoteOnMacMini.workerSessionId,
      runEpoch: 1,
    });
    expect(credRes1.status).toBe(200);
    const body1 = (await credRes1.json()) as {
      env: Record<string, string>;
      git?: { username: string; password: string; url: string; kind?: string };
    };
    expect(body1.git).toEqual({
      username: 'x-access-token',
      password: 'ghu_initial_session_token_secret',
      url: 'https://github.com/xiechimon/cairn.git',
      kind: 'unattributed',
      expiresAt: oauthExpiresAt,
    });
    expect(logs.join('')).not.toContain('ghu_initial_session_token_secret');

    const localOnHolder = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId: machine1,
      projectId: localProjId,
      prompt: 'Fix workflow locally on tw-dev',
      clientMessageId: 'dispatch-local-holder-1',
    });
    const localCredRes = await postCredential(s, 'mach-tok-1', {
      sessionId: localOnHolder.workerSessionId,
      runEpoch: 1,
    });
    expect(localCredRes.status).toBe(200);
    const localBody = (await localCredRes.json()) as {
      git?: { username: string; password: string; url: string; kind?: string };
    };
    expect(localBody.git?.url).toBe('https://github.com/xiechimon/cairn.git');

    const githubDirect = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId: machine1,
      projectId: githubProjId,
      prompt: 'Update workflow on github repo',
      clientMessageId: 'dispatch-gh-direct-1',
    });
    const credRes2 = await postCredential(s, 'mach-tok-1', {
      sessionId: githubDirect.workerSessionId,
      runEpoch: 1,
    });
    expect(credRes2.status).toBe(200);
    const body2 = (await credRes2.json()) as {
      git?: { username: string; password: string; url: string; kind?: string };
    };
    expect(body2.git).toEqual({
      username: 'x-access-token',
      password: 'ghu_initial_session_token_secret',
      url: 'https://github.com/xiechimon/offer.git',
      kind: 'unattributed',
      expiresAt: oauthExpiresAt,
    });

    const refreshRes1 = await postCredential(s, 'mach-tok-1', {
      sessionId: githubDirect.workerSessionId,
      runEpoch: 1,
      forceGitRefresh: true,
    });
    expect(refreshRes1.status).toBe(200);
    const refreshedAt = Date.now();
    const refreshBody1 = (await refreshRes1.json()) as {
      git?: { password: string; expiresAt?: number };
    };
    expect(refreshBody1.git?.password).not.toBe('ghu_initial_session_token_secret');
    expect(refreshBody1.git?.password).toMatch(/^ghu_/);
    expect(refreshBody1.git?.expiresAt).toBeGreaterThanOrEqual(refreshedAt + 28_000_000);
    expect(refreshBody1.git?.expiresAt).toBeLessThanOrEqual(Date.now() + 28_800_000);

    const refreshCallsAfterFirst = gh.calls.filter((c) =>
      c.url.endsWith('/login/oauth/access_token'),
    ).length;
    expect(refreshCallsAfterFirst).toBe(1);

    const refreshRes2 = await postCredential(s, 'mach-tok-1', {
      sessionId: githubDirect.workerSessionId,
      runEpoch: 1,
      forceGitRefresh: true,
    });
    expect(refreshRes2.status).toBe(200);
    const refreshBody2 = (await refreshRes2.json()) as { git?: { password: string } };
    expect(refreshBody2.git?.password).toBe(refreshBody1.git?.password);
    expect(gh.calls.filter((c) => c.url.endsWith('/login/oauth/access_token'))).toHaveLength(1);

    const hostedDispatch = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId: machine1,
      projectId: hostedProjId,
      prompt: 'Work on hosted repo',
      clientMessageId: 'dispatch-hosted-1',
    });
    const hostedCredRes = await postCredential(s, 'mach-tok-1', {
      sessionId: hostedDispatch.workerSessionId,
      runEpoch: 1,
    });
    expect(hostedCredRes.status).toBe(200);
    const hostedBody = (await hostedCredRes.json()) as {
      git?: { username: string; password: string; url: string; kind?: string };
    };
    expect(hostedBody.git).toMatchObject({
      username: 'git',
      kind: 'unattributed',
    });
    expect(hostedBody.git?.password).toMatch(/^cairn_/);
    expect(hostedBody.git?.url).toContain(`/git/${s.team.id}/hosted-alpha`);

    rmSync(localRepoDir, { recursive: true, force: true });
  });

  test('closing a task via updateTodo + stopActiveStepsAfterExit or Coordinator archive_tasks({ close: true }) both release shipping locks, cancel quota_wait, and cancel followups', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-close-parity' });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    seedTaskModel(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    s.db
      .insert(chief)
      .values({
        id: 'chief-row-close-parity',
        userId: s.user.id,
        teamId: s.team.id,
        createdAt: Date.now(),
      })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'chief-close-parity',
        chiefId: 'chief-row-close-parity',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Close Parity Thread',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sessionId: 'coord-close-parity',
        sessionOpenedAt: Date.now(),
      })
      .run();

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-close-parity',
      threadId: 'chief-close-parity',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
    const archiveTool = tools.find((t) => t.name === 'archive_tasks');
    if (dispatchTool === undefined || archiveTool === undefined) {
      throw new Error('required coordinator tools missing');
    }

    const first = (await dispatchTool.invoke({
      title: 'Close via REST path',
      prompt: 'First task closing via REST helpers',
      machineId,
    })) as { todoId: string; workerSessionId: string };
    const second = (await dispatchTool.invoke({
      title: 'Close via MCP archive_tasks',
      prompt: 'Second task closing via MCP archive_tasks',
      machineId,
    })) as { todoId: string; workerSessionId: string };

    for (const [idx, pair] of [first, second].entries()) {
      s.db
        .update(sessionTable)
        .set({ ship: { state: 'shipping', target: 'main', at: Date.now() } })
        .where(eq(sessionTable.id, pair.workerSessionId))
        .run();
      s.db
        .insert(oarSessionFollowup)
        .values({
          id: `followup-close-${idx}`,
          sessionId: pair.workerSessionId,
          teamId: s.team.id,
          machineId,
          clientMessageId: `msg-close-${idx}`,
          text: 'pending followup',
          state: 'queued_offline',
          targetEpoch: null,
          userRecordEmitted: 0,
          failureStreak: 0,
          failureCause: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
      s.db
        .insert(chiefMessage)
        .values({
          id: `${OAR_QUOTA_CONTROL_PREFIX}${pair.workerSessionId}`,
          threadId: 'chief-close-parity',
          role: 'assistant',
          content: JSON.stringify({
            kind: OAR_QUOTA_CONTROL_KIND,
            state: 'waiting',
            sessionId: pair.workerSessionId,
          }),
          createdAt: Date.now(),
        })
        .run();
    }

    const closedViaTodo = updateTodo(
      s.svc,
      first.todoId,
      { phase: 'closed' },
      { manualPhase: true },
    );
    expect(closedViaTodo?.phase).toBe('closed');
    expect(closedViaTodo?.archivedAt).not.toBeNull();
    stopActiveStepsAfterExit(s.svc, first.todoId, {
      actor: 'person',
      reason: 'closed by owner',
    });

    const mcpRes = (await archiveTool.invoke({
      taskIds: [second.todoId],
      close: true,
    })) as { ok: boolean; archived: Array<{ id: string }> };
    expect(mcpRes.ok).toBe(true);
    expect(mcpRes.archived.map((a) => a.id)).toEqual([second.todoId]);

    for (const pair of [first, second]) {
      const tRow = s.db.select().from(todoTable).where(eq(todoTable.id, pair.todoId)).get();
      expect(tRow?.phase).toBe('closed');
      expect(tRow?.archivedAt).not.toBeNull();

      const sRow = s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, pair.workerSessionId))
        .get();
      expect(sRow?.ship).toMatchObject({ state: 'failed' });

      const followups = s.db
        .select()
        .from(oarSessionFollowup)
        .where(
          and(
            eq(oarSessionFollowup.sessionId, pair.workerSessionId),
            eq(oarSessionFollowup.state, 'queued_offline'),
          ),
        )
        .all();
      expect(followups).toHaveLength(0);

      const qRow = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${pair.workerSessionId}`))
        .get();
      expect(JSON.parse(String(qRow?.content))).toMatchObject({ state: 'cancelled' });
    }
  });
});
