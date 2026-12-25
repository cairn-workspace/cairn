import { join } from 'node:path';
import { ASK_USER_QUESTION_KIND, COMPACTION_ROW_KIND, OAR_SESSION_PREFIX } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type CairnCliDriver,
  startCairnCliDriver,
} from '../../../eval/harness/cairn-cli-driver.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chiefMessage, chiefThread, session, todo } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { replaceMemoryDocument } from '../src/services/memory/memory-files.js';
import { insertMachine, seedRoute } from './helpers.js';

interface Hit {
  readonly method: string;
  readonly path: string;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function recordRealFetch(): { hits: Hit[]; restore: () => void } {
  const hits: Hit[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    hits.push({ method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname });
    return orig(input, init);
  }) as typeof fetch;
  return {
    hits,
    restore: () => {
      globalThis.fetch = orig;
    },
  };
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

async function bootParityDriver(): Promise<{
  driver: CairnCliDriver;
  hits: Hit[];
  machineId: string;
}> {
  const driver = await startCairnCliDriver();
  cleanups.push(() => driver.close());
  seedRoute(driver.server, 'coordinator');
  const machineId = insertMachine(driver.server, { name: 'parity-runner', kind: 'local' });
  cleanups.push(
    driver.server.machineHub.subscribeMachine(driver.server.team.id, machineId, () => {}),
  );
  const recorder = recordRealFetch();
  cleanups.push(recorder.restore);
  return { driver, hits: recorder.hits, machineId };
}

function hasHit(hits: readonly Hit[], method: string, path: string): boolean {
  return hits.some((h) => h.method === method && h.path === path);
}

describe('Cairn CLI to apps/nsh UI route parity against live scratch server', () => {
  test('chat --project --wait, history, stop --chat, steer, memory ls, and memory compaction hit exact UI routes', async () => {
    const { driver, hits } = await bootParityDriver();
    const teamId = driver.server.team.id;
    const projDir = tempDir('cli-parity-proj-');

    const openRes = await driver.exec(['open', projDir, '--name', 'parity-app', '--json']);
    expect(openRes.code, openRes.stderr).toBe(0);
    const projectId = (openRes.json as { project: { id: string } }).project.id;
    expect(hasHit(hits, 'POST', '/api/projects')).toBe(true);

    const settleTimer = setTimeout(() => {
      const threads = driver.server.db.select().from(chiefThread).all();
      const target = threads.find((t) => t.projectId === projectId);
      if (target !== undefined) {
        const replyAt = nowMs() + 5;
        driver.server.db
          .insert(chiefMessage)
          .values({
            id: newRecordId(),
            threadId: target.id,
            role: 'assistant',
            content: 'Parity check complete.',
            createdAt: replyAt,
          })
          .run();
        driver.server.db
          .update(chiefThread)
          .set({ activeRun: null, updatedAt: replyAt })
          .where(eq(chiefThread.id, target.id))
          .run();
      }
    }, 50);
    cleanups.push(() => clearTimeout(settleTimer));

    const chatProj = await driver.chat('Kick off parity check', {
      project: projectId,
      wait: true,
      pollMs: 15,
      timeoutMs: 3000,
      json: true,
    });
    expect(chatProj.code, chatProj.stderr).toBe(0);
    const chatProjPayload = chatProj.json as {
      ok: boolean;
      threadId: string;
      waited: boolean;
      message: { id: string };
    };
    expect(chatProjPayload.ok).toBe(true);
    expect(chatProjPayload.waited).toBe(true);
    expect(
      (chatProj.json as { assistantMessages: Array<{ content: string }> }).assistantMessages.map(
        (m) => m.content,
      ),
    ).toContain('Parity check complete.');
    const projThreadId = chatProjPayload.threadId;
    expect(hasHit(hits, 'POST', `/api/teams/${teamId}/chief/channels/${projectId}`)).toBe(true);
    expect(hasHit(hits, 'POST', `/api/teams/${teamId}/chief/threads`)).toBe(true);
    expect(hasHit(hits, 'GET', `/api/teams/${teamId}/chief/threads/${projThreadId}`)).toBe(true);
    expect(hasHit(hits, 'GET', `/api/conversations/${projThreadId}/messages`)).toBe(true);

    const histProj = await driver.history({ project: projectId, limit: 20, json: true });
    expect(histProj.code, histProj.stderr).toBe(0);
    expect((histProj.json as { threadId: string }).threadId).toBe(projThreadId);
    expect(hasHit(hits, 'GET', `/api/teams/${teamId}/chief/threads`)).toBe(true);

    const histThread = await driver.history({ thread: projThreadId, limit: 10, json: true });
    expect(histThread.code, histThread.stderr).toBe(0);
    expect((histThread.json as { threadId: string }).threadId).toBe(projThreadId);

    driver.server.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' }, updatedAt: nowMs() })
      .where(eq(chiefThread.id, projThreadId))
      .run();
    const stopChatRes = await driver.stopChat({ project: projectId, json: true });
    expect(stopChatRes.code, stopChatRes.stderr).toBe(0);
    expect(hasHit(hits, 'POST', `/api/teams/${teamId}/chief/threads/${projThreadId}/stop`)).toBe(
      true,
    );

    const steerRes = await driver.steer(chatProjPayload.message.id, {
      thread: projThreadId,
      json: true,
    });
    expect(steerRes.code, steerRes.stderr).toBe(0);
    expect(
      hasHit(
        hits,
        'POST',
        `/api/teams/${teamId}/chief/threads/${projThreadId}/messages/${chatProjPayload.message.id}/steer`,
      ),
    ).toBe(true);

    const dataDir = join(driver.homeDir, 'server');
    replaceMemoryDocument(
      { db: driver.server.db, dataDir },
      {
        scope: { teamId, projectId: null },
        relPath: 'memory/team-rule.md',
        content: '# Team Rule\nAlways verify parity.',
        actor: { kind: 'user', id: driver.server.user.id },
      },
    );
    replaceMemoryDocument(
      { db: driver.server.db, dataDir },
      {
        scope: { teamId, projectId },
        relPath: 'memory/proj-note.md',
        content: '# Project Note\nScoped to parity-app.',
        actor: { kind: 'user', id: driver.server.user.id },
      },
    );

    const memAll = await driver.memoryLs({ json: true });
    expect(memAll.code, memAll.stderr).toBe(0);
    expect(hasHit(hits, 'GET', `/api/teams/${teamId}/memories`)).toBe(true);
    expect((memAll.json as { memories: unknown[] }).memories.length).toBeGreaterThanOrEqual(2);

    const memProj = await driver.memoryLs({ project: projectId, json: true });
    expect(memProj.code, memProj.stderr).toBe(0);
    const projMemories = (memProj.json as { memories: Array<{ projectId: string | null }> })
      .memories;
    expect(projMemories.length).toBeGreaterThanOrEqual(1);
    expect(projMemories.every((m) => m.projectId === projectId)).toBe(true);

    const compId = newRecordId();
    const ts = nowMs();
    driver.server.db
      .insert(chiefMessage)
      .values({
        id: compId,
        threadId: projThreadId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: chatProjPayload.message.id,
          entries: 4,
          boundaryAt: ts,
          summary: {
            lead: 'Parity summary',
            decisions: ['Keep CLI in sync with apps/nsh'],
            tasks: [],
            pending: [],
            narrative: [],
            clues: [],
            source: 'deterministic',
            generatedAt: ts,
          },
        }),
        createdAt: ts,
      })
      .run();

    const compRes = await driver.memoryCompaction(compId, { thread: projThreadId, json: true });
    expect(compRes.code, compRes.stderr).toBe(0);
    expect(
      hasHit(
        hits,
        'GET',
        `/api/teams/${teamId}/chief/threads/${projThreadId}/compactions/${compId}`,
      ),
    ).toBe(true);
    expect((compRes.json as { compaction: { markerId: string } }).compaction.markerId).toBe(compId);
  });

  test('questions, answer, approve, decline, and task lifecycle subcommands hit exact UI routes', async () => {
    const { driver, hits, machineId } = await bootParityDriver();
    const teamId = driver.server.team.id;
    const projDir = tempDir('cli-parity-tasks-');

    const openRes = await driver.exec(['open', projDir, '--name', 'tasks-app', '--json']);
    expect(openRes.code, openRes.stderr).toBe(0);
    const projectId = (openRes.json as { project: { id: string } }).project.id;

    const statusRes = await driver.status({ json: true });
    expect(statusRes.code, statusRes.stderr).toBe(0);
    expect(hasHit(hits, 'GET', '/api/instance')).toBe(true);
    expect(hasHit(hits, 'GET', '/api/todos')).toBe(true);

    const runRes = await driver.run('Parity worker task', {
      workspace: projectId,
      title: 'Parity Task',
      noWait: true,
      json: true,
    });
    expect(runRes.code, runRes.stderr).toBe(0);
    const taskId = (runRes.json as { taskId: string }).taskId;
    expect(hasHit(hits, 'POST', `/api/projects/${projectId}/todos`)).toBe(true);

    const lsRes = await driver.ls({ json: true });
    expect(lsRes.code, lsRes.stderr).toBe(0);

    const sessionId = `oar-sess-${newRecordId()}`;
    const seededAt = nowMs();
    driver.server.db
      .insert(session)
      .values({
        id: sessionId,
        teamId,
        projectId,
        todoId: taskId,
        kind: 'worker',
        runtime: 'claude',
        machineId,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 100,
        createdAt: seededAt,
        updatedAt: seededAt,
      })
      .run();
    driver.server.db
      .update(todo)
      .set({ latestBuildId: sessionId, phase: 'building', updatedAt: seededAt })
      .where(eq(todo.id, taskId))
      .run();

    const sendRes = await driver.send(taskId, 'Follow-up note', { json: true });
    expect(sendRes.code, sendRes.stdout + sendRes.stderr).toBe(0);
    expect(hasHit(hits, 'POST', `/api/todos/${taskId}/messages`)).toBe(true);

    const stopTaskRes = await driver.exec(['stop', taskId, '--json']);
    expect(stopTaskRes.code, stopTaskRes.stdout + stopTaskRes.stderr).toBe(0);
    expect(hasHit(hits, 'POST', `/api/oar/sessions/${sessionId}/stop`)).toBe(true);

    const artRes = await driver.exec(['artifacts', taskId, '--json']);
    expect(artRes.code, artRes.stderr).toBe(0);
    expect(hasHit(hits, 'GET', '/api/artifacts')).toBe(true);

    const helpersRes = await driver.exec(['helpers', taskId, '--json']);
    expect(helpersRes.code, helpersRes.stderr).toBe(0);

    const prRes = await driver.exec(['pr', taskId, '--json']);
    expect(prRes.code, prRes.stderr).toBe(0);

    const chatRes = await driver.chat('Seed thread for questions', { json: true });
    expect(chatRes.code, chatRes.stderr).toBe(0);
    const mainThreadId = (chatRes.json as { threadId: string }).threadId;

    const now = nowMs();
    const qReqId = `req-q-${newRecordId()}`;
    const aReqId = `req-a-${newRecordId()}`;
    const dReqId = `req-d-${newRecordId()}`;
    const insertCard = (
      requestId: string,
      question: string,
      options: unknown[],
      askedFor?: string[],
    ) => {
      driver.server.db
        .insert(chiefMessage)
        .values({
          id: requestId,
          threadId: mainThreadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: ASK_USER_QUESTION_KIND,
            requestId,
            status: 'pending',
            questions: [{ header: 'Check', question, options }],
            answers: null,
            ...(askedFor !== undefined ? { askedFor } : {}),
          }),
          createdAt: now,
        })
        .run();
    };
    insertCard(qReqId, 'Pick target', [{ label: 'Staging' }, { label: 'Prod' }]);
    insertCard(
      aReqId,
      'Approve deploy?',
      [
        { label: 'Allow', decision: 'allow-once' },
        { label: 'Refuse', decision: 'refuse' },
      ],
      [`${OAR_SESSION_PREFIX}${sessionId}`, 'oar-approval-request:ap_1'],
    );
    insertCard(dReqId, 'Optional follow-up?', [{ label: 'Yes' }]);

    const qList = await driver.questions({ json: true });
    expect(qList.code, qList.stderr).toBe(0);
    const ids = (qList.json as { questions: Array<{ requestId: string }> }).questions.map(
      (q) => q.requestId,
    );
    expect(ids).toEqual(expect.arrayContaining([qReqId, aReqId, dReqId]));

    const ansRes = await driver.answer(qReqId, 'Staging', { json: true });
    expect(ansRes.code, ansRes.stdout + ansRes.stderr).toBe(0);
    expect(
      hasHit(
        hits,
        'POST',
        `/api/teams/${teamId}/chief/threads/${mainThreadId}/questions/${qReqId}/answer`,
      ),
    ).toBe(true);

    const appRes = await driver.approve(aReqId, { json: true });
    expect(appRes.code, appRes.stdout + appRes.stderr).toBe(0);
    expect(
      hasHit(
        hits,
        'POST',
        `/api/teams/${teamId}/chief/threads/${mainThreadId}/questions/${aReqId}/answer`,
      ),
    ).toBe(true);

    const decRes = await driver.decline(dReqId, { json: true });
    expect(decRes.code, decRes.stdout + decRes.stderr).toBe(0);
    expect(
      hasHit(
        hits,
        'POST',
        `/api/teams/${teamId}/chief/threads/${mainThreadId}/questions/${dReqId}/cancel`,
      ),
    ).toBe(true);

    const cancelRes = await driver.exec(['cancel', taskId, '--json']);
    expect(cancelRes.code, cancelRes.stderr).toBe(0);
    expect(hasHit(hits, 'PATCH', `/api/todos/${taskId}`)).toBe(true);

    const archiveRes = await driver.exec(['archive', taskId, '--json']);
    expect(archiveRes.code, archiveRes.stderr).toBe(0);
    expect(hasHit(hits, 'POST', `/api/todos/${taskId}/archive`)).toBe(true);
  });
});
