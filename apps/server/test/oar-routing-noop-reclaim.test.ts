import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newChiefThreadId, oarSessionListResponseSchema } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chiefMessage,
  chiefThread,
  machine as machineTable,
  notification,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { isStrictNoop } from '../src/lib/noop.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { promoteSilentResultReply } from '../src/services/coordinator/steps.js';
import { createImService } from '../src/services/im/core.js';
import { notifyChiefMessage } from '../src/services/notifications/notifications.js';
import {
  forwardOarApproval,
  forwardOarQuestion,
} from '../src/services/oar/oar-control-plane-hooks.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { forwardWorkerQuestions } from '../src/services/oar/worker-question-forward.js';
import { forwardCardId, writeWorkerQuestion } from '../src/services/oar/worker-question-store.js';
import { deleteProject } from '../src/services/projects/projects.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-w29b-test';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function createTestProject(s: TestServer, name: string): { id: string } {
  const id = newUuidv7();
  s.db.insert(projectTable).values({ id, name, teamId: s.team.id }).run();
  return { id };
}

function createChannelThread(s: TestServer, projectId: string): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
  const threadId = newChiefThreadId(newUuidv7());
  const now = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: `Channel ${projectId}`,
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return threadId;
}

describe('W29-B: parentChiefThreadId routing, <noop/> suppression, real sessions, and reclaim', () => {
  test('persists parentChiefThreadId on worker dispatch and routes questions/approvals to Web project channel', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'w29b-runner' });
    const fakeHub = { isConnected: () => true, sendToMachine: () => true };

    const proj = createTestProject(s, 'Alpha');
    const channelId = createChannelThread(s, proj.id);
    const globalThread = coordinatorThreadRow(
      { db: s.db, hub: s.ctx.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id),
    );

    const dispatched = await dispatchOarWorker(
      {
        db: s.db,
        machineHub: fakeHub,
        store: oarStreamStoreOf(s.ctx),
        teamId: s.team.id,
        secretBox: s.secretBox,
        hub: s.ctx.hub,
      },
      {
        prompt: 'Implement feature X',
        cwd: '/tmp/alpha',
        projectId: proj.id,
        parentChiefThreadId: channelId,
      },
    );

    const stored = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .get();
    expect(stored?.parentChiefThreadId).toBe(channelId);

    const qRes = forwardOarQuestion(
      {
        db: s.db,
        hub: s.ctx.hub,
        convHub: s.ctx.convHub,
        user: s.user,
      },
      {
        teamId: s.team.id,
        sessionId: dispatched.workerSessionId,
        record: {
          kind: 'ask_user',
          requestId: 'req-channel-1',
          questions: [{ header: 'Pick', question: 'Which option?', options: [{ label: 'A' }] }],
        },
      },
    );
    expect(qRes.threadId).toBe(channelId);
    expect(qRes.threadId).not.toBe(globalThread.id);

    const aRes = forwardOarApproval(
      {
        db: s.db,
        hub: s.ctx.hub,
        convHub: s.ctx.convHub,
        user: s.user,
      },
      {
        teamId: s.team.id,
        sessionId: dispatched.workerSessionId,
        record: {
          requestId: 'appr-channel-1',
          text: 'Run deploy?',
        },
      },
    );
    expect(aRes.threadId).toBe(channelId);

    // Worker question store forwarding also respects parentChiefThreadId
    const todoId = newUuidv7();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: proj.id,
        seqNum: 1,
        title: 'Task 1',
        spec: 'Task 1 spec',
        phase: 'building',
        latestBuildId: dispatched.workerSessionId,
        phaseAt: nowMs(),
      })
      .run();
    writeWorkerQuestion(
      { db: s.db },
      dispatched.workerSessionId,
      'wq-channel-1',
      {
        kind: 'ask_user_question',
        requestId: 'wq-channel-1',
        status: 'pending',
        questions: [{ header: 'Confirm', question: 'Proceed?', options: [{ label: 'Yes' }] }],
        answers: null,
      },
      nowMs(),
    );
    const todoRow = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
    forwardWorkerQuestions(
      { db: s.db, hub: s.ctx.hub, convHub: s.ctx.convHub, user: s.user },
      todoRow,
    );
    const forwardedCard = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, forwardCardId('wq-channel-1')))
      .get();
    expect(forwardedCard?.threadId).toBe(channelId);

    // Unlinked / null parentChiefThreadId falls back to Global Coordinator
    const unlinked = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    const fallbackQ = forwardOarQuestion(
      { db: s.db, hub: s.ctx.hub, convHub: s.ctx.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: unlinked.id,
        record: {
          kind: 'question',
          requestId: 'req-global-1',
          questions: [{ header: 'Global', question: 'Global?', options: [{ label: 'OK' }] }],
        },
      },
    );
    expect(fallbackQ.threadId).toBe(globalThread.id);
  });

  test('isStrictNoop suppresses background <noop/> across promoteSilentResultReply, notifications, and IM, but never on direct user turns', () => {
    expect(isStrictNoop('<noop/>')).toBe(true);
    expect(isStrictNoop('  <noop/>\n')).toBe(true);
    expect(isStrictNoop('<noop/> extra')).toBe(false);
    expect(isStrictNoop('<noop/>', { isDirectUserTurn: true })).toBe(false);

    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const globalThread = coordinatorThreadRow(
      { db: s.db, hub: s.ctx.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id),
    );
    const now = nowMs();

    // 1. promoteSilentResultReply never promotes <noop/>
    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-noop-settle',
        threadId: globalThread.id,
        role: 'assistant',
        content: '<noop/>',
        createdAt: now + 5,
      })
      .run();
    promoteSilentResultReply(
      { db: s.db, hub: s.ctx.hub, convHub: s.ctx.convHub, user: s.user },
      {
        id: 'step-settle-noop',
        buildId: globalThread.id,
        prompt: '[trigger:settle] worker finished',
        claimedAt: now,
        createdAt: now,
      },
    );
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, 'notice-result-step-settle-noop'))
        .get(),
    ).toBeUndefined();

    // 1b. promoteSilentResultReply skips OAR chief-msg-<stepId> when no silent-wake echo row exists
    s.db
      .insert(chiefMessage)
      .values({
        id: 'chief-msg-step-settle-oar',
        threadId: globalThread.id,
        role: 'assistant',
        content: [{ type: 'text', text: 'Worker finished cleanly.' }],
        createdAt: now + 10,
      })
      .run();
    promoteSilentResultReply(
      { db: s.db, hub: s.ctx.hub, convHub: s.ctx.convHub, user: s.user },
      {
        id: 'step-settle-oar',
        buildId: globalThread.id,
        prompt: '[trigger:settle] worker finished',
        claimedAt: now + 6,
        createdAt: now + 6,
      },
    );
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, 'notice-result-step-settle-oar'))
        .get(),
    ).toBeUndefined();

    // 2. routeNotificationDelivery suppresses background <noop/>, preserves direct user turn
    const bgNotif = notifyChiefMessage(
      { db: s.db, hub: s.ctx.hub, user: s.user },
      {
        threadId: globalThread.id,
        message: '<noop/>',
        agent: { name: 'Coordinator', avatarUrl: null },
        isDirectUserTurn: false,
      },
    );
    const bgRow = s.db.select().from(notification).where(eq(notification.id, bgNotif.id)).get();
    expect(bgRow?.deliveryStatus).toBe('suppressed');

    const directNotif = notifyChiefMessage(
      { db: s.db, hub: s.ctx.hub, user: s.user },
      {
        threadId: globalThread.id,
        message: '<noop/>',
        agent: { name: 'Coordinator', avatarUrl: null },
        isDirectUserTurn: true,
      },
    );
    const directRow = s.db
      .select()
      .from(notification)
      .where(eq(notification.id, directNotif.id))
      .get();
    expect(directRow?.deliveryStatus).not.toBe('suppressed');

    // 3. IM sendAwayNotice suppresses <noop/>
    const im = createImService({
      db: s.db,
      hub: s.ctx.hub,
      convHub: s.ctx.convHub,
      user: s.user,
      box: s.ctx.secretBox,
      env: {
        fetch,
        now: () => Date.now(),
        sleep: async () => {},
        connectSocket: (() => {}) as never,
      },
      attachmentsDir: s.dataDir,
      reposDir: s.reposDir,
      adapters: {},
    });
    const awayResult = im.runtime.sendAwayNotice?.({
      teamId: s.team.id,
      entityId: globalThread.id,
      type: 'chief_message',
      notificationId: bgNotif.id,
      title: 'Coordinator',
      body: ' <noop/> ',
      href: '/app',
      deliveryId: 'deliv-away-1',
    });
    expect(awayResult).toEqual({ sent: false });
  });

  test('GET /api/oar/sessions returns real session rows only and GET /api/machines/:id/workspaces/reclaimable excludes active and cross-team sessions', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'reclaim-runner' });
    const machineToken = 'tok-reclaim-runner';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(machineToken), devicePublicKey: null })
      .where(eq(machineTable.id, machineId))
      .run();

    const store = oarStreamStoreOf(s.ctx);
    const coord = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
    });
    const completed = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await store.updateSessionStatus({ sessionId: completed.id, status: 'completed' });

    const waitingQ = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await store.updateSessionStatus({ sessionId: waitingQ.id, status: 'waiting_question' });

    const rateLimited = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await store.updateSessionStatus({ sessionId: rateLimited.id, status: 'rate_limited' });

    // Other team session must be strictly excluded
    const otherTeamId = newUuidv7();
    s.db.insert(teamTable).values({ id: otherTeamId, name: 'Other', createdAt: nowMs() }).run();
    const otherMachineId = newUuidv7();
    s.db
      .insert(machineTable)
      .values(
        readyMachine({
          id: otherMachineId,
          teamId: otherTeamId,
          name: 'other-m',
          online: false,
        }),
      )
      .run();
    const otherCompleted = await store.createSession({
      teamId: otherTeamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: otherMachineId,
    });
    await store.updateSessionStatus({ sessionId: otherCompleted.id, status: 'completed' });

    // Real /api/oar/sessions includes real coordinator & worker sessions
    const listRes = await s.app.request('/api/oar/sessions', { headers: ownerHeaders() });
    expect(listRes.status).toBe(200);
    const parsedList = oarSessionListResponseSchema.parse(await listRes.json());
    const ids = parsedList.sessions.map((row) => row.id);
    expect(ids).toEqual(
      expect.arrayContaining([coord.id, completed.id, waitingQ.id, rateLimited.id]),
    );
    expect(ids).not.toContain(otherCompleted.id);

    // Archived project marks disposed/idle workspace reclaimable
    const proj = createTestProject(s, 'Archived Proj');
    const archivedSession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await store.updateSessionStatus({ sessionId: archivedSession.id, status: 'disposed' });
    const todoId = newUuidv7();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: proj.id,
        seqNum: 2,
        title: 'Archived work',
        spec: 'Archived spec',
        phase: 'done',
        latestBuildId: archivedSession.id,
        phaseAt: nowMs(),
      })
      .run();
    s.db
      .update(projectTable)
      .set({ archivedAt: nowMs() })
      .where(eq(projectTable.id, proj.id))
      .run();

    const reclaimRes = await s.app.request(
      `/api/machines/${machineId}/workspaces/reclaimable?ids=${[
        completed.id,
        waitingQ.id,
        rateLimited.id,
        archivedSession.id,
        otherCompleted.id,
      ].join(',')}`,
      { headers: { authorization: `Bearer ${machineToken}` } },
    );
    expect(reclaimRes.status).toBe(200);
    const reclaimBody = (await reclaimRes.json()) as { conversationIds: string[] };
    expect(reclaimBody.conversationIds).toEqual(
      expect.arrayContaining([completed.id, archivedSession.id]),
    );
    expect(reclaimBody.conversationIds).not.toContain(waitingQ.id);
    expect(reclaimBody.conversationIds).not.toContain(rateLimited.id);
    expect(reclaimBody.conversationIds).not.toContain(otherCompleted.id);
  });

  test('repo workspace is not reclaimable until its git receipt is present in the stream', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'receipt-gated-runner' });
    const machineToken = 'tok-receipt-gated-runner';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(machineToken), devicePublicKey: null })
      .where(eq(machineTable.id, machineId))
      .run();

    const store = oarStreamStoreOf(s.ctx);
    const worker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    store.writeSessionMetadata(worker.id, {
      prompt: 'Implement the task',
      projectId: 'project-local',
      workspace: {
        repoKind: 'local',
        projectId: 'project-local',
        localPath: '/tmp/owner-repo',
        baseBranch: 'main',
      },
      appendSystemPrompt: null,
    });
    await store.updateSessionStatus({ sessionId: worker.id, status: 'completed' });

    const url = `/api/machines/${machineId}/workspaces/reclaimable?ids=${worker.id}`;
    const headers = { authorization: `Bearer ${machineToken}` };
    const withoutReceipt = await s.app.request(url, { headers });
    expect(withoutReceipt.status).toBe(200);
    expect(
      ((await withoutReceipt.json()) as { conversationIds: string[] }).conversationIds,
    ).not.toContain(worker.id);

    // The Runner delivers the receipt before its terminal status; a closed session refuses late appends.
    const receipted = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    store.writeSessionMetadata(receipted.id, {
      prompt: 'Implement the task',
      projectId: 'project-local',
      workspace: {
        repoKind: 'local',
        projectId: 'project-local',
        localPath: '/tmp/owner-repo',
        baseBranch: 'main',
      },
      appendSystemPrompt: null,
    });
    await store.append({
      sessionId: receipted.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: nowMs(),
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: `cairn/task-${receipted.id}`,
              headSha: 'c'.repeat(40),
              ahead: 1,
              files: ['done.txt'],
              pushed: true,
              reason: null,
            },
          },
        },
      ],
    });
    await store.updateSessionStatus({ sessionId: receipted.id, status: 'completed' });

    const withReceipt = await s.app.request(
      `/api/machines/${machineId}/workspaces/reclaimable?ids=${receipted.id}`,
      { headers },
    );
    expect(withReceipt.status).toBe(200);
    expect(((await withReceipt.json()) as { conversationIds: string[] }).conversationIds).toContain(
      receipted.id,
    );
  });

  async function reclaimFixture() {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'receipt-epoch-runner' });
    const machineToken = 'tok-receipt-epoch-runner';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(machineToken), devicePublicKey: null })
      .where(eq(machineTable.id, machineId))
      .run();
    const store = oarStreamStoreOf(s.ctx);
    const newRepoWorker = async () => {
      const worker = await store.createSession({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
      });
      store.writeSessionMetadata(worker.id, {
        prompt: 'Implement the task',
        projectId: 'project-local',
        workspace: {
          repoKind: 'local',
          projectId: 'project-local',
          localPath: '/tmp/owner-repo',
          baseBranch: 'main',
        },
        appendSystemPrompt: null,
      });
      return worker;
    };
    const receiptRecord = (workerId: string, oarSeq: number, fields: Record<string, unknown>) => ({
      oarSeq,
      at: nowMs(),
      kind: 'tool' as const,
      payload: {
        type: 'git_receipt',
        name: 'git_receipt',
        stage: 'ended',
        output: {
          branch: `cairn/task-${workerId}`,
          headSha: 'c'.repeat(40),
          ahead: 1,
          files: ['done.txt'],
          pushed: true,
          reason: null,
          ...fields,
        },
      },
    });
    const reclaimable = async (workerId: string): Promise<boolean> => {
      const response = await s.app.request(
        `/api/machines/${machineId}/workspaces/reclaimable?ids=${workerId}`,
        { headers: { authorization: `Bearer ${machineToken}` } },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { conversationIds: string[] }).conversationIds.includes(
        workerId,
      );
    };
    return { store, newRepoWorker, receiptRecord, reclaimable };
  }

  test('an earlier epoch receipt does not unlock reclaim of a later epoch that has no receipt', async () => {
    const { store, newRepoWorker, receiptRecord, reclaimable } = await reclaimFixture();
    const worker = await newRepoWorker();
    await store.append({
      sessionId: worker.id,
      runEpoch: 1,
      records: [receiptRecord(worker.id, 0, {})],
    });
    await store.updateSessionStatus({ sessionId: worker.id, status: 'completed' });
    expect(await reclaimable(worker.id)).toBe(true);

    // The server dispatches the follow-up: it allocates epoch 2 and reopens the session.
    store.setRunEpoch(worker.id, 2);
    await store.updateSessionStatus({ sessionId: worker.id, status: 'active' });
    await store.append({
      sessionId: worker.id,
      runEpoch: 2,
      records: [{ oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text: 'follow-up work' } }],
    });
    await store.updateSessionStatus({ sessionId: worker.id, status: 'failed' });
    expect(await reclaimable(worker.id)).toBe(false);
  });

  test.each([
    ['push_refused', { pushed: false, reason: 'push_refused' }, false],
    ['repo_missing', { pushed: false, reason: 'repo_missing' }, false],
    ['commit_failed', { pushed: false, reason: 'commit_failed' }, false],
    ['receipt_failed', { pushed: false, reason: 'receipt_failed', headSha: null }, false],
    ['pushed with leftovers', { pushed: true, reason: 'commit_failed' }, false],
    ['no_changes', { pushed: false, reason: 'no_changes', ahead: 0, files: [] }, true],
    ['pushed', { pushed: true, reason: null }, true],
  ])('reclaim after a %s receipt', async (_name, fields, expected) => {
    const { store, newRepoWorker, receiptRecord, reclaimable } = await reclaimFixture();
    const worker = await newRepoWorker();
    await store.append({
      sessionId: worker.id,
      runEpoch: 1,
      records: [receiptRecord(worker.id, 0, fields)],
    });
    await store.updateSessionStatus({ sessionId: worker.id, status: 'completed' });
    expect(await reclaimable(worker.id)).toBe(expected);
  });

  test('stream redaction leaves receipt file names exactly as git reported them', async () => {
    const { store, newRepoWorker, receiptRecord } = await reclaimFixture();
    const worker = await newRepoWorker();
    const files = ['docs/risk-assessment-for-the-release.md', 'src/app.ts'];
    await store.append({
      sessionId: worker.id,
      runEpoch: 1,
      records: [receiptRecord(worker.id, 0, { files })],
    });
    const stored = store.readAll(worker.id).find((record) => record.kind === 'tool');
    const payload = stored?.payload as { output: { files: string[] }; text: string };
    expect(payload.output.files).toEqual(files);
    expect(payload.text).toContain('docs/risk-assessment-for-the-release.md');
  });

  test('a project-less scratch session stays reclaimable without a git receipt', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'scratch-reclaim-runner' });
    const machineToken = 'tok-scratch-reclaim-runner';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(machineToken), devicePublicKey: null })
      .where(eq(machineTable.id, machineId))
      .run();

    const store = oarStreamStoreOf(s.ctx);
    const worker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    store.writeSessionMetadata(worker.id, {
      prompt: 'Scratch task',
      projectId: null,
      appendSystemPrompt: null,
    });
    await store.updateSessionStatus({ sessionId: worker.id, status: 'completed' });

    const url = `/api/machines/${machineId}/workspaces/reclaimable?ids=${worker.id}`;
    const response = await s.app.request(url, {
      headers: { authorization: `Bearer ${machineToken}` },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { conversationIds: string[] }).conversationIds).toContain(
      worker.id,
    );
  });

  test('deleteProject blocks on active OAR worker and cleans up project memory directory and memory_fts', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const proj = createTestProject(s, 'Delete Guard');
    const machineId = insertMachine(s, { name: 'del-runner' });
    const store = oarStreamStoreOf(s.ctx);
    const activeWorker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await store.updateSessionStatus({ sessionId: activeWorker.id, status: 'waiting_question' });

    const todoId = newUuidv7();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: proj.id,
        seqNum: 3,
        title: 'Blocked delete',
        spec: 'Blocked spec',
        phase: 'building',
        latestBuildId: activeWorker.id,
        phaseAt: nowMs(),
      })
      .run();

    expect(() =>
      deleteProject({ db: s.db, reposDir: s.reposDir, dataDir: s.dataDir }, proj.id),
    ).toThrow(/cannot delete project while work is running/);

    // Once worker completes, deleteProject succeeds and cleans up memory dir + memory_fts
    await store.updateSessionStatus({ sessionId: activeWorker.id, status: 'completed' });
    const memDir = join(s.dataDir, 'memory', 'teams', s.team.id, 'projects', proj.id);
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'note.md'), 'hello');

    s.db.run(
      sql`INSERT INTO memory_fts (docKey, teamId, projectId, scope, relPath, title, content, terms) VALUES ('m1', ${s.team.id}, ${proj.id}, 'project', 'note.md', 'note', 'secret', 'secret')`,
    );

    const removed = deleteProject({ db: s.db, reposDir: s.reposDir, dataDir: s.dataDir }, proj.id);
    expect(removed).toBe(true);
    expect(existsSync(memDir)).toBe(false);
    const remainingFts = s.db.all<{ docKey: string }>(
      sql`SELECT docKey FROM memory_fts WHERE projectId = ${proj.id}`,
    );
    expect(remainingFts).toHaveLength(0);
  });

  test('archived or deleted parentChiefThreadId falls back to Global Coordinator thread and never drops questions/approvals', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    insertMachine(s, { name: 'w29b-runner-archived' });
    const fakeHub = { isConnected: () => true, sendToMachine: () => true };

    const proj = createTestProject(s, 'ArchivedProj');
    const archivedChannelId = createChannelThread(s, proj.id);
    const globalThread = coordinatorThreadRow(
      { db: s.db, hub: s.ctx.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id),
    );

    const dispatched = await dispatchOarWorker(
      {
        db: s.db,
        machineHub: fakeHub,
        store: oarStreamStoreOf(s.ctx),
        teamId: s.team.id,
        secretBox: s.secretBox,
        hub: s.ctx.hub,
      },
      {
        prompt: 'Work in channel',
        cwd: '/tmp/archived-proj',
        projectId: proj.id,
        parentChiefThreadId: archivedChannelId,
      },
    );

    // Archive the project channel AFTER dispatch
    s.db
      .update(chiefThread)
      .set({ archivedAt: nowMs() })
      .where(eq(chiefThread.id, archivedChannelId))
      .run();

    const deps = {
      db: s.db,
      hub: s.ctx.hub,
      convHub: s.ctx.convHub,
      user: s.user,
    };

    const qRes = forwardOarQuestion(deps, {
      teamId: s.team.id,
      sessionId: dispatched.workerSessionId,
      parentChiefThreadId: archivedChannelId,
      record: {
        kind: 'ask_user',
        requestId: 'req-archived-1',
        questions: [{ header: 'Confirm', question: 'Proceed?', options: [{ label: 'Yes' }] }],
      },
    });
    expect(qRes.threadId).toBe(globalThread.id);
    expect(qRes.created).toBe(true);

    const aRes = forwardOarApproval(deps, {
      teamId: s.team.id,
      sessionId: dispatched.workerSessionId,
      parentChiefThreadId: 'chief-nonexistent-deleted',
      record: {
        requestId: 'appr-deleted-1',
        text: 'Allow delete?',
      },
    });
    expect(aRes.threadId).toBe(globalThread.id);
    expect(aRes.created).toBe(true);

    // Empty string parentChiefThreadId with archived session.parentChiefThreadId also falls back cleanly
    const qEmpty = forwardOarQuestion(deps, {
      teamId: s.team.id,
      sessionId: dispatched.workerSessionId,
      parentChiefThreadId: '   ',
      record: {
        kind: 'question',
        requestId: 'req-empty-parent-1',
        questions: [{ header: 'Check', question: 'Ready?', options: [{ label: 'Go' }] }],
      },
    });
    expect(qEmpty.threadId).toBe(globalThread.id);
    expect(qEmpty.requestId).toBe('req-archived-1');

    // Worker question store forwarding when question was previously forwarded to a now-archived thread
    const activeChannelId = createChannelThread(s, proj.id);
    const dispatched2 = await dispatchOarWorker(
      {
        db: s.db,
        machineHub: fakeHub,
        store: oarStreamStoreOf(s.ctx),
        teamId: s.team.id,
        secretBox: s.secretBox,
        hub: s.ctx.hub,
      },
      {
        prompt: 'Second worker',
        cwd: '/tmp/archived-proj-2',
        projectId: proj.id,
        parentChiefThreadId: activeChannelId,
      },
    );
    const todoId = newUuidv7();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: proj.id,
        seqNum: 99,
        title: 'Archived channel todo',
        spec: 'spec',
        phase: 'building',
        latestBuildId: dispatched2.workerSessionId,
        phaseAt: nowMs(),
      })
      .run();
    const wqId = 'wq-archived-1';
    writeWorkerQuestion(
      { db: s.db },
      dispatched2.workerSessionId,
      wqId,
      {
        kind: 'ask_user_question',
        requestId: wqId,
        status: 'pending',
        questions: [{ header: 'Q', question: 'Still visible?', options: [{ label: 'Yes' }] }],
        answers: null,
      },
      nowMs(),
    );
    const todoRow = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
    forwardWorkerQuestions(deps, todoRow);
    const cardId = forwardCardId(wqId);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get()?.threadId,
    ).toBe(activeChannelId);

    // Now archive activeChannelId and re-forward -> must move to globalThread.id, never strand!
    s.db
      .update(chiefThread)
      .set({ archivedAt: nowMs() })
      .where(eq(chiefThread.id, activeChannelId))
      .run();
    forwardWorkerQuestions(deps, todoRow);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get()?.threadId,
    ).toBe(globalThread.id);
  });
});
