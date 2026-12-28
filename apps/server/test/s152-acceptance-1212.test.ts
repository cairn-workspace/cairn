import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineOarWorkerEvent } from '@cairn/shared';
import { formatGitReceiptLine, type GitReceipt } from '@cairn/shared';
import { runGit } from '@cairn/shared/git';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import {
  browserSession,
  coordinatorInput,
  machine as machineTable,
  pairedDevice,
  pairingGrant,
  project as projectTable,
  secret as secretTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { resolveCoordinatorReplyFileSource } from '../src/services/coordinator/index.js';
import { renderWakeState } from '../src/services/coordinator/wake-state.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import * as ownership from '../src/services/system/owner.js';
import { bootServer, insertMachine, redeemTestPairing } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s152-acceptance-1212';
const disposables: Array<() => void> = [];
const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 's152-test',
  GIT_AUTHOR_EMAIL: 's152@localhost',
  GIT_COMMITTER_NAME: 's152-test',
  GIT_COMMITTER_EMAIL: 's152@localhost',
};

async function makeLocalGitRepo(): Promise<string> {
  const dir = makeTemp('cairn-s152-repo-');
  expect((await runGit(['init', '-b', 'main', dir], { env: GIT_ENV })).code).toBe(0);
  writeFileSync(join(dir, 'README.md'), '# s152 repo\n');
  expect((await runGit(['add', '.'], { cwd: dir, env: GIT_ENV })).code).toBe(0);
  expect((await runGit(['commit', '-m', 'init'], { cwd: dir, env: GIT_ENV })).code).toBe(0);
  return realpathSync(dir);
}

function bootFileBacked(opts: { name: string; authToken?: string }) {
  const root = makeTemp(opts.name);
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  const skillsDir = join(root, 'skills');
  const attachmentsDir = join(root, 'attachments');
  const reposDir = join(root, 'repos');
  const workspacesDir = join(root, 'workspaces');
  for (const d of [dataDir, homeDir, skillsDir, attachmentsDir, reposDir, workspacesDir]) {
    mkdirSync(d, { recursive: true });
  }
  const { db } = openDbWithHandle(join(dataDir, 'server.db'));
  const server = bootServer({
    db,
    dataDir,
    homeDir,
    skillsDir,
    attachmentsDir,
    reposDir,
    workspacesDir,
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
  });
  disposables.push(() => server.dispose());
  return { ...server, root, dataDir, homeDir, skillsDir, attachmentsDir };
}

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('s152 #7: host migration preserves target sign-in tables and does not carry source pairings', () => {
  test('pairing a device on an empty target and importing a bundle keeps target paired_device, pairing_grant, and browser_session intact', async () => {
    const source = bootFileBacked({ name: 's152-hm-src-', authToken: 'src-admin-token' });
    const target = bootFileBacked({ name: 's152-hm-tgt-', authToken: 'tgt-admin-token' });

    // Source has a secret and its own paired device + browser session that must NOT travel.
    source.db
      .insert(secretTable)
      .values({
        id: newRecordId(),
        teamId: source.team.id,
        name: 'ACC_1212_MOVED',
        description: 'moved secret',
        valueCipher: source.secretBox.seal('moved-value'),
        delivery: 'plaintext',
        policyRevision: 1,
        updatedAt: nowMs(),
      })
      .run();
    const sourceDeviceToken = `cairn_dev_src_${newRecordId()}`;
    source.db
      .insert(pairedDevice)
      .values({
        id: `dev-src-${newRecordId()}`,
        teamId: source.team.id,
        name: 'Source Old Mac',
        tokenHash: hashCredential(sourceDeviceToken),
        masked: 'cairn_dev_…src',
        createdAt: nowMs(),
      })
      .run();
    source.db
      .insert(browserSession)
      .values({
        id: `bs-src-${newRecordId()}`,
        tokenHash: hashCredential(`src-cookie-${newRecordId()}`),
        kind: 'token',
        deviceId: null,
        createdAt: nowMs(),
        expiresAt: nowMs() + 60_000,
      })
      .run();

    // Target has a newly paired device, an open pairing grant, and a browser session.
    const pairStart = await target.app.request('http://localhost/api/remote/pairing', {
      method: 'POST',
      headers: { authorization: 'Bearer tgt-admin-token' },
    });
    expect(pairStart.status).toBe(201);
    const { code } = (await pairStart.json()) as { code: string };

    const exchange = await redeemTestPairing(target.app, code, 'Mac mini desktop');
    expect(exchange.status).toBe(201);
    const { token: targetDeviceToken } = (await exchange.json()) as { token: string };

    // Also create a second unredeemed pairing_grant and a browser_session on target.
    const grant2Res = await target.app.request('http://localhost/api/remote/pairing', {
      method: 'POST',
      headers: { authorization: 'Bearer tgt-admin-token' },
    });
    expect(grant2Res.status).toBe(201);
    const targetSessionId = `bs-tgt-${newRecordId()}`;
    target.db
      .insert(browserSession)
      .values({
        id: targetSessionId,
        tokenHash: hashCredential(`tgt-cookie-${newRecordId()}`),
        kind: 'token',
        deviceId: null,
        createdAt: nowMs(),
        expiresAt: nowMs() + 60_000,
      })
      .run();

    // Verify paired device token authenticates before migration.
    const preAuth = await target.app.request('http://localhost/api/teams', {
      headers: { authorization: `Bearer ${targetDeviceToken}` },
    });
    expect(preAuth.status).toBe(200);
    const preGrants = target.db.select().from(pairingGrant).all().length;
    const preSessions = target.db.select().from(browserSession).all().length;
    expect(preGrants).toBeGreaterThanOrEqual(1);
    expect(preSessions).toBeGreaterThanOrEqual(2);

    // Export from source and import into target using the paired device token.
    const exportRes = await source.app.request(
      'http://localhost/api/server/host-migration/export',
      {
        method: 'POST',
        headers: { authorization: 'Bearer src-admin-token' },
      },
    );
    expect(exportRes.status).toBe(200);
    const bundle = Buffer.from(await exportRes.arrayBuffer());

    const importRes = await target.app.request(
      'http://localhost/api/server/host-migration/import',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${targetDeviceToken}`,
          'content-type': 'application/octet-stream',
        },
        body: bundle,
      },
    );
    expect(importRes.status).toBe(200);

    // Target's paired device MUST still authenticate after import!
    const postAuth = await target.app.request('http://localhost/api/teams', {
      headers: { authorization: `Bearer ${targetDeviceToken}` },
    });
    expect(postAuth.status).toBe(200);

    // Source's paired device MUST NOT authenticate on target!
    const srcAuthOnTarget = await target.app.request('http://localhost/api/teams', {
      headers: { authorization: `Bearer ${sourceDeviceToken}` },
    });
    expect(srcAuthOnTarget.status).toBe(401);

    // Target's pairing grants and browser session remain intact; source's did not travel.
    expect(target.db.select().from(pairedDevice).all()).toHaveLength(1);
    expect(target.db.select().from(pairingGrant).all()).toHaveLength(preGrants);
    const targetSessions = target.db.select().from(browserSession).all();
    expect(targetSessions.some((r) => r.id === targetSessionId)).toBe(true);
    expect(targetSessions).toHaveLength(preSessions);

    // Migrated secret is present and readable on target.
    const movedSecret = target.db
      .select()
      .from(secretTable)
      .where(eq(secretTable.name, 'ACC_1212_MOVED'))
      .get();
    expect(movedSecret).toBeDefined();
    expect(target.secretBox.open(movedSecret!.valueCipher!)).toBe('moved-value');
  });
});

describe('s152 #3: local-folder project without server-host runner must not fall back to a random runner', () => {
  test('dispatch refuses a local project whose localMachineId is null when only remote runners exist', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev', kind: 'remote' });
    const miniId = insertMachine(s, { name: 'mac-mini', kind: 'remote' });

    const twEvents: MachineOarWorkerEvent[] = [];
    const miniEvents: MachineOarWorkerEvent[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, twDevId, (ev) => {
        if (ev.type === 'oar.worker') twEvents.push(ev);
      }),
      s.machineHub.subscribeMachine(s.team.id, miniId, (ev) => {
        if (ev.type === 'oar.worker') miniEvents.push(ev);
      }),
    );

    const repo = await makeLocalGitRepo();
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'demo-local-null-machine',
        repoKind: 'local',
        localPath: repo,
        localMachineId: null,
      })
      .run();

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        projectId,
        prompt: 'Inspect demo repo',
        clientMessageId: 's152-local-null-1',
      }),
    });
    expect(dispatchRes.status).toBe(409);
    const body = (await dispatchRes.json()) as { error?: string; reason?: string };
    expect(body.reason).toBe('project-local-machine-unset');
    expect(twEvents).toHaveLength(0);
    expect(miniEvents).toHaveLength(0);
  });

  test('POST /api/projects refuses local project without localMachineId when team has only remote runners, and PATCH can bind localMachineId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevId = insertMachine(s, { name: 'tw-dev', kind: 'remote' });
    const miniId = insertMachine(s, { name: 'mac-mini', kind: 'remote' });
    const repo = await makeLocalGitRepo();

    const missingRunnerRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'demo-no-runner',
        kind: 'local',
        localPath: repo,
      }),
    });
    expect(missingRunnerRes.status).toBe(400);

    const withRunnerRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'demo-with-runner',
        kind: 'local',
        localPath: repo,
        localMachineId: miniId,
      }),
    });
    expect(withRunnerRes.status).toBe(201);
    const created = (await withRunnerRes.json()) as { id: string; localMachineId: string | null };
    expect(created.localMachineId).toBe(miniId);

    const patchRes = await s.app.request(`/api/projects/${created.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ localMachineId: twDevId }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { localMachineId: string | null };
    expect(patched.localMachineId).toBe(twDevId);
  });
});

describe('s152 #6: failed tasks sit in failed section until closed, never in working', () => {
  test('sectionOf places failed tasks in failed regardless of coordinator ownership or null ownership', () => {
    const now = 1_800_000_000_000;
    expect(
      ownership.sectionOf(
        { phase: 'failed', phaseAt: now, archivedAt: null },
        { owner: 'coordinator', reason: 'failed', workKey: 'failed:s1:1' },
        now,
      ),
    ).toBe('failed');

    expect(
      ownership.sectionOf({ phase: 'failed', phaseAt: now, archivedAt: null }, null, now),
    ).toBe('failed');

    expect(
      ownership.sectionOf(
        { phase: 'failed', phaseAt: now, archivedAt: null },
        { owner: 'owner', reason: 'handoff', from: 'failed', workKey: 'failed:s1:1:unclaimed' },
        now,
      ),
    ).toBe('failed');

    // Once closed or archived, it leaves needs_input.
    expect(
      ownership.sectionOf({ phase: 'closed', phaseAt: now, archivedAt: null }, null, now),
    ).toBe('resolved');
    expect(
      ownership.sectionOf({ phase: 'failed', phaseAt: now, archivedAt: now }, null, now),
    ).toBeNull();
  });
});

describe('s152 #5: Coordinator wake carries merge outcome after ship and owner follow-up instructions', () => {
  test('formatGitReceiptLine includes ship merge outcome and completedWakePrompt includes settled ship + owner follow-up', async () => {
    const shippedReceipt: GitReceipt = {
      branch: 'cairn/task-s1',
      headSha: '5e09274',
      ahead: 0,
      files: ['README.md'],
      pushed: true,
      reason: null,
      ship: {
        state: 'shipped',
        target: 'main',
        headSha: '5e09274',
        at: nowMs(),
      },
    };
    const line = formatGitReceiptLine(shippedReceipt);
    expect(line).toContain('ship=shipped');
    expect(line).toContain('shipTarget=main');

    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mini-runner' });
    const store = oarStreamStoreOf(s.ctx);
    const projectId = newRecordId();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Demo',
        repoKind: 'local',
        localPath: '/tmp/demo',
        localMachineId: machineId,
      })
      .run();

    const sessionId = `ses-s152-5-${newRecordId()}`;
    const todoId = `todo-s152-5-${newRecordId()}`;
    const at = nowMs();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        machineId,
        status: 'active',
        runEpoch: 2,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        ship: { state: 'shipped', target: 'main', headSha: '5e09274', at },
        createdAt: at,
        updatedAt: at,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Update README',
        spec: 'Initial task',
        phase: 'building',
        phaseAt: at,
        seqNum: 501,
        latestBuildId: sessionId,
        v: 1,
      })
      .run();

    store.writeSessionMetadata(sessionId, {
      prompt: 'Initial task',
      projectId,
      ownerInputs: [{ text: '再在 README.md 里加一行「第二轮」，提交即可。', at }],
    });
    await store.append({
      sessionId,
      runEpoch: 2,
      records: [
        {
          oarSeq: 0,
          at,
          kind: 'user',
          payload: { text: '再在 README.md 里加一行「第二轮」，提交即可。' },
        },
        {
          oarSeq: 1,
          at: at + 1,
          kind: 'assistant',
          payload: { text: '已添加第二轮并提交，处于可合并状态（尚未合并）。' },
        },
        {
          oarSeq: 2,
          at: at + 2,
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            title: 'Git receipt',
            stage: 'ended',
            result: 'ok',
            output: shippedReceipt,
            text: formatGitReceiptLine(shippedReceipt),
          },
        },
      ],
    });

    await syncOarWorkerTodoStatus(
      {
        db: s.db,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        store,
        wakeCoalesceMs: 0,
      },
      { id: sessionId, teamId: s.team.id, kind: 'worker', runEpoch: 2 },
      'completed',
      { fromStatus: 'active' },
    );

    const wakes = s.db.select().from(coordinatorInput).all();
    expect(wakes.length).toBeGreaterThan(0);
    const content = renderWakeState(s.db, wakes[wakes.length - 1]!.content);
    // Must carry both the settled merge outcome and the owner's follow-up instruction!
    expect(content).toContain('merged into main');
    expect(content).toContain('5e09274');
    expect(content).toContain('再在 README.md 里加一行「第二轮」，提交即可。');
  });
});

describe('s152 #1: OAR runner workspace token is persisted on status and stamped as fileSource on Coordinator reply', () => {
  test('POST /api/machine/oar/sessions/:id/status stores workspace token in session metadata', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineToken = `tok-s152-1-${newRecordId()}`;
    const machineId = insertMachine(s, { name: 'mini-files' });
    s.db
      .update(machineTable)
      .set({ tokenHash: hashCredential(machineToken) })
      .where(eq(machineTable.id, machineId))
      .run();
    const sessionId = `ses-s152-1-${newRecordId()}`;
    const at = nowMs();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        machineId,
        status: 'opening',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: at,
        updatedAt: at,
      })
      .run();

    const sealedToken = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        status: 'active',
        workspace: sealedToken,
      }),
    });
    expect(res.status).toBe(200);
    const meta = oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId) as
      | (Record<string, unknown> & { workspaceFileInstance?: string })
      | null;
    expect(meta?.workspaceFileInstance).toBe(sealedToken);
  });

  test('resolveCoordinatorReplyFileSource resolves worker workspace without crashing on session schema', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mini-reply-files' });
    const sessionId = `ses-s152-reply-${newRecordId()}`;
    const threadId = `chief-${newRecordId()}`;
    const at = nowMs();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        machineId,
        parentChiefThreadId: threadId,
        status: 'completed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: at,
        updatedAt: at,
      })
      .run();

    const store = oarStreamStoreOf(s.ctx);
    const sealedToken = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    store.writeSessionMetadata(sessionId, { workspaceFileInstance: sealedToken });

    const source = resolveCoordinatorReplyFileSource(
      s.db,
      store,
      {
        id: 'step-1',
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'claimed',
        archiveStop: null,
        stallState: null,
        sessionId: null,
        checkpointCommit: null,
        claimedAt: at,
        lastHeartbeatAt: at,
        lastProgressAt: at,
        finishedAt: null,
        prompt: null,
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
        createdAt: at,
      },
      '已完成检查：![首页截图](shots/home.png)',
    );
    expect(source).toEqual({
      stepId: sessionId,
      machineId,
      generation: null,
      workspace: sealedToken,
    });
  });
});
