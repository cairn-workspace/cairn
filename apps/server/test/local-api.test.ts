import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER_AUTH_HEADER, connectorActionId, ENV_VARS } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chief, chiefMessage, chiefThread, schedule } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { createServerLogger } from '../src/lib/logger.js';
import { proposeAction } from '../src/runtime/actions/proposal-store.js';
import {
  OAR_METERED_DISPATCH_ACTION,
  type OarWorkerDispatchDeps,
} from '../src/runtime/oar/oar-worker-dispatch.js';
import { createLocalApiService } from '../src/system/local-api.js';
import { bootServer, postProject, seedRoute } from './helpers.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

describe('Local Scripts Safe HTTP API (127.0.0.1 + Bearer + CSRF/Host guard)', () => {
  test('creates 0700 state dir and 0600 files, enforces Origin/Host 403 before 401 auth, and cleans up on stop', async () => {
    const homeDir = tempDir('local-api-home-');
    const dataDir = join(homeDir, 'server');
    const stateDir = join(homeDir, 'local-api');
    mkdirSync(dataDir, { recursive: true });

    const s = bootServer({ homeDir, dataDir });
    const logLines: string[] = [];
    const logSecrets: string[] = [];
    const logger = createServerLogger(
      logSecrets,
      { level: 'info' },
      {
        write(chunk: string) {
          logLines.push(chunk);
        },
      },
    );

    const localApi = createLocalApiService(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        secretBox: s.secretBox,
        vapidKeys: null,
        user: s.user,
        team: s.team,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        homeDir,
        logger,
      },
      {
        env: { [ENV_VARS.localApi]: '1', [ENV_VARS.localApiDir]: stateDir },
        onToken: (token) => logSecrets.push(token),
      },
    );
    cleanups.push(() => localApi.stop());

    await localApi.sync();
    const status = localApi.status();
    expect(status.enabled).toBe(true);
    expect(status.running).toBe(true);
    expect(status.envControlled).toBe(true);
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const dirMode = statSync(stateDir).mode & 0o777;
    expect(dirMode).toBe(0o700);
    for (const name of ['url', 'token', 'headers']) {
      const filePath = join(stateDir, name);
      expect(existsSync(filePath)).toBe(true);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    const baseUrl = readFileSync(join(stateDir, 'url'), 'utf8').trim();
    const token = readFileSync(join(stateDir, 'token'), 'utf8').trim();
    const headersFile = readFileSync(join(stateDir, 'headers'), 'utf8');
    expect(baseUrl).toBe(status.url);
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(headersFile).toBe(`Authorization: Bearer ${token}\n`);

    const port = new URL(baseUrl).port;

    const originNoAuth = await fetch(`${baseUrl}/v1/status`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(originNoAuth.status).toBe(403);

    const originWithAuth = await fetch(`${baseUrl}/v1/status`, {
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${token}`,
      },
    });
    expect(originWithAuth.status).toBe(403);

    const wrongHost = await fetch(`http://localhost:${port}/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(wrongHost.status).toBe(403);

    const noAuth = await fetch(`${baseUrl}/v1/status`);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('cache-control')).toBe('no-store');

    const badAuth = await fetch(`${baseUrl}/v1/status`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(badAuth.status).toBe(401);

    const okRes = await fetch(`${baseUrl}/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; teamId: string; port: number };
    expect(okBody.ok).toBe(true);
    expect(okBody.teamId).toBe(s.team.id);
    expect(okBody.port).toBe(Number(port));

    const nonJson = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'text/plain',
      },
      body: 'hello',
    });
    expect(nonJson.status).toBe(415);

    const bigBody = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'a'.repeat(40 * 1024) }),
    });
    expect(bigBody.status).toBe(413);

    logger.info({ leaked: token }, 'synthetic leak check');
    const joinedLogs = logLines.join('\n');
    expect(joinedLogs).not.toContain(token);

    await localApi.stop();
    expect(localApi.status().running).toBe(false);
    expect(existsSync(join(stateDir, 'url'))).toBe(false);
    expect(existsSync(join(stateDir, 'token'))).toBe(false);
    expect(existsSync(join(stateDir, 'headers'))).toBe(false);
  });

  test('serves projects, schedules, pending, coordinator messages, schedule run, question answer, and approval respond', async () => {
    const homeDir = tempDir('local-api-routes-');
    const dataDir = join(homeDir, 'server');
    const stateDir = join(homeDir, 'local-api');
    mkdirSync(dataDir, { recursive: true });

    const s = bootServer({ homeDir, dataDir });
    seedRoute(s, 'coordinator', {
      id: 'agent-chief-1',
      provider: 'stub-gw',
      modelId: 'stub-model',
    });
    const projectId = await postProject(s.app, 'Alpha');

    const logLines: string[] = [];
    const logSecrets: string[] = [];
    const logger = createServerLogger(
      logSecrets,
      { level: 'info' },
      {
        write(chunk: string) {
          logLines.push(chunk);
        },
      },
    );

    const localApi = createLocalApiService(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        secretBox: s.secretBox,
        vapidKeys: null,
        user: s.user,
        team: s.team,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        homeDir,
        logger,
      },
      {
        env: { [ENV_VARS.localApi]: '1', [ENV_VARS.localApiDir]: stateDir },
        onToken: (token) => logSecrets.push(token),
      },
    );
    cleanups.push(() => localApi.stop());
    await localApi.sync();

    const baseUrl = readFileSync(join(stateDir, 'url'), 'utf8').trim();
    const token = readFileSync(join(stateDir, 'token'), 'utf8').trim();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const projRes = await fetch(`${baseUrl}/v1/projects`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(projRes.status).toBe(200);
    const projects = (await projRes.json()) as Array<{ id: string; name: string }>;
    expect(projects.some((p) => p.id === projectId && p.name === 'Alpha')).toBe(true);

    const secretPayloadText = 'TOP_SECRET_BODY_SHOULD_NOT_BE_LOGGED_12345';
    const msgRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: secretPayloadText,
        projectId,
        clientMessageId: 'cli-msg-1',
      }),
    });
    expect(msgRes.status).toBe(202);
    const msgBody = (await msgRes.json()) as {
      ok: boolean;
      threadId: string;
      messageId: string;
      replayed: boolean;
    };
    expect(msgBody.ok).toBe(true);
    expect(msgBody.replayed).toBe(false);

    const replayRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: secretPayloadText,
        projectId,
        clientMessageId: 'cli-msg-1',
      }),
    });
    expect(replayRes.status).toBe(202);
    const replayBody = (await replayRes.json()) as { messageId: string; replayed: boolean };
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.messageId).toBe(msgBody.messageId);

    const futureMs = nowMs() + 3_600_000;
    const chiefRow = s.db.select().from(chief).get();
    if (chiefRow === undefined) throw new Error('chief row missing');
    const schedThreadId = `chief-${newRecordId()}`;
    s.db
      .insert(chiefThread)
      .values({
        id: schedThreadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: 'Scheduled check',
        createdAt: nowMs(),
        updatedAt: nowMs(),
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: nowMs(),
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    const schedId = newRecordId();
    s.db
      .insert(schedule)
      .values({
        id: schedId,
        teamId: s.team.id,
        projectId,
        todoId: null,
        chiefThreadId: schedThreadId,
        kind: 'daily',
        cron: null,
        prompt: 'Check build status',
        enabled: true,
        at: futureMs,
        tz: 'UTC',
        nextRunAt: futureMs,
        lastRunAt: null,
        lastRunStatus: null,
        lastRunError: null,
        pausedReason: null,
        triggerSpec: null,
        webhookTokenHash: null,
        webhookMasked: null,
        webhookLastUsedAt: null,
        missedRunWindowMs: 1_800_000,
        createdAt: nowMs(),
        createdBy: s.user.id,
      })
      .run();

    const schedListRes = await fetch(`${baseUrl}/v1/schedules`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(schedListRes.status).toBe(200);
    const schedList = (await schedListRes.json()) as Array<{ id: string }>;
    expect(schedList.some((row) => row.id === schedId)).toBe(true);

    const runSchedRes = await fetch(`${baseUrl}/v1/schedules/${schedId}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(runSchedRes.status).toBe(202);
    const runSchedBody = (await runSchedRes.json()) as { ok: boolean; schedule: { id: string } };
    expect(runSchedBody.ok).toBe(true);
    expect(runSchedBody.schedule.id).toBe(schedId);

    const runSchedAgain = await fetch(`${baseUrl}/v1/schedules/${schedId}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(runSchedAgain.status).toBe(202);
    const runSchedAgainBody = (await runSchedAgain.json()) as {
      ok: boolean;
      schedule: { id: string; lastTriggerKey: string | null };
    };
    expect(runSchedAgainBody.schedule.id).toBe(schedId);

    const qId = `ask-${newRecordId()}`;
    s.db
      .insert(chiefMessage)
      .values({
        id: qId,
        threadId: msgBody.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: qId,
          status: 'pending',
          questions: [
            {
              header: 'Target',
              question: 'Which build?',
              options: [
                { label: 'Debug', description: 'Debug build' },
                { label: 'Release', description: 'Release build' },
              ],
            },
          ],
          answers: null,
          parkedAt: nowMs(),
        }),
        projectId,
        createdAt: nowMs(),
      })
      .run();

    const safeProposal = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'todo.delete',
      targetId: 'todo-1',
      input: { todoIds: [], versions: {} },
      threadId: msgBody.threadId,
      scopeProjectId: projectId,
    });
    const ownerOnlyProposal = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: connectorActionId('gmail', 'send_email'),
      targetId: 'mail-1',
      input: { to: 'lena@example.com', subject: 'Quote' },
      threadId: msgBody.threadId,
      scopeProjectId: projectId,
    });

    const pendingRes = await fetch(`${baseUrl}/v1/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(pendingRes.status).toBe(200);
    const pending = (await pendingRes.json()) as {
      questions: Array<{ requestId: string; threadId: string }>;
      approvals: Array<{ requestId: string; actionId: string; requiresPersonInApp: boolean }>;
    };
    expect(pending.questions.some((q) => q.requestId === qId)).toBe(true);
    expect(
      pending.approvals.find((a) => a.requestId === safeProposal.proposalId)?.requiresPersonInApp,
    ).toBe(false);
    expect(
      pending.approvals.find((a) => a.requestId === ownerOnlyProposal.proposalId)
        ?.requiresPersonInApp,
    ).toBe(true);

    const ansRes = await fetch(`${baseUrl}/v1/questions/${qId}/answer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ answers: [{ header: 'Target', choices: ['Debug'] }] }),
    });
    expect(ansRes.status).toBe(200);
    const ansBody = (await ansRes.json()) as { ok: boolean };
    expect(ansBody.ok).toBe(true);

    const ansAgain = await fetch(`${baseUrl}/v1/questions/${qId}/answer`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ answers: [{ header: 'Target', choices: ['Debug'] }] }),
    });
    expect(ansAgain.status).toBe(409);

    const ownerOnlyAccept = await fetch(
      `${baseUrl}/v1/approvals/${ownerOnlyProposal.proposalId}/respond`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'accept' }),
      },
    );
    expect(ownerOnlyAccept.status).toBe(403);

    const safeDecline = await fetch(`${baseUrl}/v1/approvals/${safeProposal.proposalId}/respond`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'decline' }),
    });
    expect(safeDecline.status).toBe(200);
    const safeDeclineBody = (await safeDecline.json()) as { ok: boolean; status: string };
    expect(safeDeclineBody).toEqual({ ok: true, status: 'refused' });

    const logs = logLines.join('\n');
    expect(logs).not.toContain(token);
    expect(logs).not.toContain(secretPayloadText);
  });

  test('enables on 127.0.0.1 by default, ignores legacy local-api.json, exposes status without token, and retires PUT /api/local-api', async () => {
    const homeDir = tempDir('local-api-default-');
    const dataDir = join(homeDir, 'server');
    const stateDir = join(homeDir, 'local-api');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'local-api.json'),
      JSON.stringify({ enabled: false, updatedAt: 1 }),
    );

    const s = bootServer({
      homeDir,
      dataDir,
      authToken: 'owner-auth-token',
      loopbackOwner: true,
    });
    const localApi = createLocalApiService(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        secretBox: s.secretBox,
        vapidKeys: null,
        user: s.user,
        team: s.team,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        homeDir,
      },
      { env: { [ENV_VARS.localApiDir]: stateDir } },
    );
    cleanups.push(() => localApi.stop());
    await localApi.sync();
    s.ctx.localApi = localApi;

    const getRes = await s.app.request('/api/local-api', {
      headers: { Authorization: 'Bearer owner-auth-token' },
    });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    const status = JSON.parse(getText) as {
      enabled: boolean;
      running: boolean;
      url: string | null;
      envControlled: boolean;
      stateDir: string;
    };
    expect(status.enabled).toBe(true);
    expect(status.running).toBe(true);
    expect(status.envControlled).toBe(false);
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(status.stateDir).toBe(stateDir);

    const token = readFileSync(join(stateDir, 'token'), 'utf8').trim();
    expect(getText).not.toContain(token);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, 'token')).mode & 0o777).toBe(0o600);

    const port = new URL(status.url ?? '').port;
    const wrongHost = await fetch(`http://localhost:${port}/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(wrongHost.status).toBe(403);
    const withOrigin = await fetch(`${status.url}/v1/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
    });
    expect(withOrigin.status).toBe(403);
    const noAuth = await fetch(`${status.url}/v1/status`);
    expect(noAuth.status).toBe(401);
    const okRes = await fetch(`${status.url}/v1/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okRes.status).toBe(200);

    const retiredPut = await s.app.request('/api/local-api', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer owner-auth-token',
        'Content-Type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(retiredPut.status).toBe(404);
  });

  test.each(['0', 'false', 'no', 'off', ' OFF '])(
    'disables loopback listener and cleans stale state files when CAIRN_LOCAL_API=%j',
    async (envValue) => {
      const homeDir = tempDir('local-api-disabled-');
      const dataDir = join(homeDir, 'server');
      const stateDir = join(homeDir, 'local-api');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(stateDir, 'url'), 'http://127.0.0.1:1', { mode: 0o600 });
      writeFileSync(join(stateDir, 'token'), 'stale-token', { mode: 0o600 });
      writeFileSync(join(stateDir, 'headers'), 'Authorization: Bearer stale-token\n', {
        mode: 0o600,
      });

      const s = bootServer({
        homeDir,
        dataDir,
        authToken: 'owner-auth-token',
        loopbackOwner: true,
      });
      const localApi = createLocalApiService(
        {
          db: s.db,
          hub: s.hub,
          machineHub: s.machineHub,
          convHub: s.convHub,
          secretBox: s.secretBox,
          vapidKeys: null,
          user: s.user,
          team: s.team,
          reposDir: s.reposDir,
          attachmentsDir: s.attachmentsDir,
          homeDir,
        },
        { env: { [ENV_VARS.localApi]: envValue, [ENV_VARS.localApiDir]: stateDir } },
      );
      cleanups.push(() => localApi.stop());
      await localApi.sync();
      s.ctx.localApi = localApi;

      expect(localApi.status()).toEqual({
        enabled: false,
        running: false,
        url: null,
        envControlled: true,
        stateDir,
      });
      expect(existsSync(join(stateDir, 'url'))).toBe(false);
      expect(existsSync(join(stateDir, 'token'))).toBe(false);
      expect(existsSync(join(stateDir, 'headers'))).toBe(false);

      const getRes = await s.app.request('/api/local-api', {
        headers: { Authorization: 'Bearer owner-auth-token' },
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({
        enabled: false,
        running: false,
        url: null,
        envControlled: true,
        stateDir,
      });
    },
  );

  test('validates CAIRN_LOCAL_API_PORT, recursively creates custom nested CAIRN_LOCAL_API_DIR, and keeps listener stopped after stop()+sync()', async () => {
    const homeDir = tempDir('local-api-lifecycle-');
    const dataDir = join(homeDir, 'server');
    const nestedStateDir = join(homeDir, 'custom', 'nested', 'state-dir');
    mkdirSync(dataDir, { recursive: true });

    const s = bootServer({ homeDir, dataDir });
    const baseDeps = {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      secretBox: s.secretBox,
      vapidKeys: null,
      user: s.user,
      team: s.team,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      homeDir,
    };

    for (const invalidPort of ['-1', '3.14', 'abc', '65536']) {
      expect(() =>
        createLocalApiService(baseDeps, {
          env: { [ENV_VARS.localApiPort]: invalidPort },
        }),
      ).toThrow(`${ENV_VARS.localApiPort} must be an integer between 0 and 65535`);
    }

    const localApi = createLocalApiService(baseDeps, {
      env: { [ENV_VARS.localApiDir]: nestedStateDir },
    });
    cleanups.push(() => localApi.stop());

    await localApi.sync();
    expect(localApi.status().stateDir).toBe(nestedStateDir);
    expect(localApi.status().running).toBe(true);
    expect(existsSync(join(nestedStateDir, 'url'))).toBe(true);
    expect(existsSync(join(homeDir, 'local-api', 'url'))).toBe(false);

    await localApi.stop();
    expect(localApi.status().running).toBe(false);
    await localApi.sync();
    expect(localApi.status().running).toBe(false);
    expect(existsSync(join(nestedStateDir, 'url'))).toBe(false);
  });

  test('routes project channel messages, preserves main-thread replays and explicit threadId, and handles carded & metered approvals', async () => {
    const homeDir = tempDir('local-api-routing-');
    const dataDir = join(homeDir, 'server');
    const stateDir = join(homeDir, 'state');
    mkdirSync(dataDir, { recursive: true });

    const s = bootServer({ homeDir, dataDir });
    seedRoute(s, 'coordinator', {
      id: 'agent-chief-1',
      provider: 'stub-gw',
      modelId: 'stub-model',
    });
    const projectId = await postProject(s.app, 'Beta');

    const localApi = createLocalApiService(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        secretBox: s.secretBox,
        vapidKeys: null,
        user: s.user,
        team: s.team,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        oarWorkers: () => ({}) as OarWorkerDispatchDeps,
        homeDir,
      },
      { env: { [ENV_VARS.localApi]: '1', [ENV_VARS.localApiDir]: stateDir } },
    );
    cleanups.push(() => localApi.stop());
    await localApi.sync();

    const baseUrl = readFileSync(join(stateDir, 'url'), 'utf8').trim();
    const token = readFileSync(join(stateDir, 'token'), 'utf8').trim();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const mainRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Initial main thread message',
        projectId,
        clientMessageId: 'main-msg-replay-1',
      }),
    });
    expect(mainRes.status).toBe(202);
    const mainBody = (await mainRes.json()) as {
      threadId: string;
      messageId: string;
      replayed: boolean;
    };
    expect(mainBody.replayed).toBe(false);

    const chiefRow = s.db.select().from(chief).get();
    if (chiefRow === undefined) throw new Error('chief row missing');
    const channelThreadId = `chief-${newRecordId()}`;
    s.db
      .insert(chiefThread)
      .values({
        id: channelThreadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: 'Beta channel',
        createdAt: nowMs(),
        updatedAt: nowMs(),
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: nowMs(),
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();

    const chanRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Channel routed message',
        projectId,
        clientMessageId: 'chan-msg-1',
      }),
    });
    expect(chanRes.status).toBe(202);
    const chanBody = (await chanRes.json()) as { threadId: string; replayed: boolean };
    expect(chanBody.threadId).toBe(channelThreadId);
    expect(chanBody.replayed).toBe(false);

    const replayMainRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Initial main thread message',
        projectId,
        clientMessageId: 'main-msg-replay-1',
      }),
    });
    expect(replayMainRes.status).toBe(202);
    const replayMainBody = (await replayMainRes.json()) as {
      threadId: string;
      messageId: string;
      replayed: boolean;
    };
    expect(replayMainBody.threadId).toBe(mainBody.threadId);
    expect(replayMainBody.messageId).toBe(mainBody.messageId);
    expect(replayMainBody.replayed).toBe(true);

    const explicitRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Pinned to global thread',
        projectId,
        threadId: mainBody.threadId,
        clientMessageId: 'explicit-main-1',
      }),
    });
    expect(explicitRes.status).toBe(202);
    const explicitBody = (await explicitRes.json()) as { threadId: string; replayed: boolean };
    expect(explicitBody.threadId).toBe(mainBody.threadId);
    expect(explicitBody.replayed).toBe(false);

    const cardedProposal = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'todo.delete',
      targetId: 'todo-carded-1',
      input: { todoIds: [], versions: {} },
      threadId: mainBody.threadId,
      scopeProjectId: projectId,
      card: [
        {
          header: 'Confirm',
          question: 'Delete empty todo batch?',
          options: [
            { label: 'Allow once', description: 'Run once' },
            { label: 'Refuse', description: 'Cancel' },
          ],
        },
      ],
    });
    const cardedRes = await fetch(`${baseUrl}/v1/approvals/${cardedProposal.proposalId}/respond`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'decline' }),
    });
    expect(cardedRes.status).toBe(200);
    expect(await cardedRes.json()).toEqual({ ok: true, status: 'refused' });

    const meteredProposal = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: OAR_METERED_DISPATCH_ACTION,
      targetId: 'todo-metered-1',
      input: { todoId: 'todo-metered-1', provider: 'anthropic-api', modelId: 'claude-sonnet' },
      threadId: mainBody.threadId,
      scopeProjectId: projectId,
    });
    const meteredRes = await fetch(
      `${baseUrl}/v1/approvals/${meteredProposal.proposalId}/respond`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'decline' }),
      },
    );
    expect(meteredRes.status).toBe(200);
    expect(await meteredRes.json()).toEqual({ ok: true, status: 'refused' });

    vi.spyOn(s.convHub, 'publishMessage').mockImplementationOnce(() => {
      throw new HttpError(409, 'stream busy', 'stream_busy');
    });
    const reasonRes = await fetch(`${baseUrl}/v1/coordinator/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Trigger HttpError reason',
        clientMessageId: 'reason-err-1',
      }),
    });
    expect(reasonRes.status).toBe(409);
    expect(await reasonRes.json()).toEqual({ error: 'stream busy', reason: 'stream_busy' });
  });
});
