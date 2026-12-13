import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GIT_RECEIPT_STREAM_TYPE,
  type GitReceipt,
  RUNNER_PROTOCOL_VERSION,
  taskAutoShipSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { chiefMessage, chiefThread, machine, project, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import {
  setOarSessionAutoShip,
  triggerAutoShipOnTaskDone,
  userMessageRequestsAutoShip,
} from '../src/services/task-ship.js';
import { bootServer, req } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

describe('s176-auto-merge-when-done (Paseo-style per-task autoShip)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function setupProjectWorker(options: { withCommit?: boolean; withError?: boolean } = {}) {
    const tmp = mkdtempSync(join(tmpdir(), 's176-auto-ship-'));
    dirs.push(tmp);
    const repoDir = join(tmp, 'repo');
    git(tmp, ['init', '-b', 'main', repoDir]);
    writeFileSync(join(repoDir, 'README.md'), 'hello\n');
    git(repoDir, ['add', 'README.md']);
    git(repoDir, ['commit', '-m', 'init']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    const s = bootServer({ homeDir: join(tmp, 'home') });
    const teamId = s.team.id;
    const now = nowMs();

    const machineId = 'mach_s176_1';
    const rawToken = `tok_${machineId}_1234567890abcdef`;
    s.db
      .insert(machine)
      .values({
        id: machineId,
        teamId,
        name: 'tw-dev-s176',
        tokenHash: createHash('sha256').update(rawToken).digest('hex'),
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        },
        lastSeenAt: now,
      })
      .run();
    s.ctx.machineHub.subscribeMachine(teamId, machineId, () => {});

    const projectId = 'proj_s176_1';
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId,
        name: 's176-repo',
        repoKind: 'local',
        localPath: repoDir,
        localMachineId: machineId,
        baseBranch: 'main',
      })
      .run();

    const store = oarStreamStoreOf(s.ctx);
    const sessionId = 'sess_s176_1';
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId,
        kind: 'worker',
        runtime: 'pi',
        runtimeSessionId: null,
        machineId,
        projectId,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        disposeAfterIdleMs: null,
        dispatchLossCount: 0,
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        ship: null,
      })
      .run();

    store.writeSessionMetadata(sessionId, {
      prompt: 'Fix README typo',
      projectId,
      model: 'opencode-go/iceman-contributor-free',
      workspace: {
        repoKind: 'local',
        projectId,
        localPath: repoDir,
        baseBranch: 'main',
      },
    });

    const todoId = 'todo_s176_1';
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId,
        projectId,
        seqNum: 1,
        title: 'Test autoShip task',
        spec: 'Do work',
        phase: 'building',
        phaseAt: now,
        latestBuildId: sessionId,
        hasChanges: options.withCommit !== false,
        v: 1,
      })
      .run();

    if (options.withCommit !== false) {
      const receipt: GitReceipt = {
        branch: `cairn/task-${sessionId}`,
        headSha,
        ahead: 1,
        files: ['README.md'],
        pushed: true,
        reason: null,
      };
      await store.append({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: now,
            kind: 'tool',
            payload: {
              type: GIT_RECEIPT_STREAM_TYPE,
              name: 'git_receipt',
              title: 'Git receipt',
              stage: 'ended',
              result: 'ok',
              output: receipt,
            },
          },
        ],
      });
    }

    if (options.withError) {
      await store.append({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 1,
            at: now + 1,
            kind: 'error',
            payload: { reason: 'verification gate failed: unit test red' },
          },
        ],
      });
    }

    return { s, store, teamId, machineId, projectId, sessionId, todoId, headSha };
  }

  it('recognizes explicit user auto-merge intent and rejects ordinary prompts', () => {
    expect(userMessageRequestsAutoShip('修好这个 bug，做完直接合并')).toBe(true);
    expect(userMessageRequestsAutoShip('Fix the test and auto-merge when done')).toBe(true);
    expect(userMessageRequestsAutoShip('完成后自动合并到 main')).toBe(true);
    expect(userMessageRequestsAutoShip('修好这个 bug 并跑一下测试')).toBe(false);
    expect(userMessageRequestsAutoShip('Fix the failing unit test')).toBe(false);
    expect(userMessageRequestsAutoShip('')).toBe(false);
  });

  it('(a) autoShip on + task done + gate green automatically starts ship without a click', async () => {
    const { s, sessionId } = await setupProjectWorker({ withCommit: true });
    const res = await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/auto-ship`, {
      enabled: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { autoShip: unknown };
    const parsed = taskAutoShipSchema.parse(body.autoShip);
    expect(parsed.enabled).toBe(true);
    expect(parsed.setBy).toBe('owner');

    s.db.update(session).set({ status: 'completed' }).where(eq(session.id, sessionId)).run();
    const outcome = await triggerAutoShipOnTaskDone(oarWorkerDispatchOf(s.ctx), {
      sessionId,
      runEpoch: 1,
      terminalStatus: 'completed',
    });
    expect(outcome.action).toBe('shipped');
    const updated = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(updated?.ship?.state).toBe('shipping');
  });

  it('(b) gate red leaves task unmerged with reason and turns autoShip off', async () => {
    const { s, sessionId } = await setupProjectWorker({
      withCommit: true,
      withError: true,
    });
    setOarSessionAutoShip(oarWorkerDispatchOf(s.ctx), sessionId, {
      enabled: true,
      setBy: 'owner',
    });

    s.db.update(session).set({ status: 'completed' }).where(eq(session.id, sessionId)).run();
    const outcome = await triggerAutoShipOnTaskDone(oarWorkerDispatchOf(s.ctx), {
      sessionId,
      runEpoch: 1,
      terminalStatus: 'completed',
    });
    expect(outcome.action).toBe('gate_failed');
    const updated = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(updated?.ship?.state).toBe('failed');
    expect(updated?.ship?.reason).toContain('verification gate failed');
    expect(updated?.autoShip?.enabled).toBe(false);
    expect(updated?.autoShip?.disabledReason).toContain('verification gate failed');
  });

  it('(c) turning autoShip off mid-run stops automatic shipping when done', async () => {
    const { s, sessionId } = await setupProjectWorker({ withCommit: true });
    await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/auto-ship`, { enabled: true });
    const offRes = await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/auto-ship`, {
      enabled: false,
    });
    expect(offRes.status).toBe(200);

    s.db.update(session).set({ status: 'completed' }).where(eq(session.id, sessionId)).run();
    const outcome = await triggerAutoShipOnTaskDone(oarWorkerDispatchOf(s.ctx), {
      sessionId,
      runEpoch: 1,
      terminalStatus: 'completed',
    });
    expect(outcome.action).toBe('noop');
    const updated = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(updated?.ship).toBeNull();
  });

  it('(d) Coordinator cannot turn autoShip on unless the user message explicitly asked for it', async () => {
    const { s, sessionId } = await setupProjectWorker({ withCommit: true });
    expect(() =>
      setOarSessionAutoShip(oarWorkerDispatchOf(s.ctx), sessionId, {
        enabled: true,
        setBy: 'coordinator',
        userMessage: '帮我修一下这个测试失败的问题',
      }),
    ).toThrow(/explicitly asked/i);

    const allowed = setOarSessionAutoShip(oarWorkerDispatchOf(s.ctx), sessionId, {
      enabled: true,
      setBy: 'coordinator',
      userMessage: '帮我修一下这个测试失败的问题，做完直接合并',
    });
    expect(allowed.enabled).toBe(true);
    expect(allowed.setBy).toBe('coordinator');
  });

  it('Coordinator MCP dispatch_task refuses autoShip=true when latest user message did not ask', async () => {
    const { s, teamId, projectId } = await setupProjectWorker({ withCommit: true });
    const threadId = 'chief-s176-thread';
    const now = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief_s176',
        userId: s.user.id,
        teamId,
        projectId,
        title: 's176 thread',
        sessionId: 'chief-sess-s176',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-user-1',
        threadId,
        projectId,
        role: 'user',
        content: { kind: 'text', text: '帮我修一下 README 的拼写错误' },
        createdAt: now,
      })
      .run();

    const dispatchTool = testCoordinatorMcpTool(s, 'dispatch_task', { threadId, projectId });
    await expect(
      dispatchTool.invoke({
        prompt: 'Fix README typo',
        projectId,
        autoShip: true,
      }),
    ).rejects.toThrow(/explicitly asked/i);

    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-user-2',
        threadId,
        projectId,
        role: 'user',
        content: { kind: 'text', text: '帮我修一下 README 的拼写错误，做完直接合并' },
        createdAt: now + 1000,
      })
      .run();

    const dispatched = (await dispatchTool.invoke({
      prompt: 'Fix README typo',
      projectId,
      autoShip: true,
    })) as { workerSessionId: string };
    const workerRow = s.db
      .select()
      .from(session)
      .where(eq(session.id, dispatched.workerSessionId))
      .get();
    expect(workerRow?.autoShip?.enabled).toBe(true);
    expect(workerRow?.autoShip?.setBy).toBe('coordinator');
  });
});
