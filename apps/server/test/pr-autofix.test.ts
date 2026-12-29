import { ASK_USER_QUESTION_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build,
  chief,
  chiefMessage,
  message,
  oarSessionFollowup,
  project,
  session as sessionTable,
  threadPr,
  todo,
} from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import {
  createPrAutoFixWatcher,
  MAX_AUTOFIX_WAKE_ROUNDS,
} from '../src/services/tasks/pr-autofix.js';
import { listThreadPrs, updateThreadPrAutoFix } from '../src/services/tasks/thread-pr.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '4990',
      'x-ratelimit-limit': '5000',
      ...headers,
    },
  });
}

function seedGithubTaskWithPr(
  s: TestServer,
  opts: { prNumber: number; repoUrl?: string; phase?: 'waiting_merge' | 'building' } = {
    prNumber: 42,
  },
) {
  const now = nowMs();
  const machineId = insertMachine(s, { name: 'autofix-runner' });
  const projectId = newRecordId();
  s.db
    .insert(project)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 'AutoFix Repo',
      repoKind: 'github',
      githubRepo: 'acme/cairn-demo',
      baseBranch: 'main',
    })
    .run();

  const todoId = newRecordId();
  const buildId = newRecordId();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      seqNum: opts.prNumber,
      title: 'Fix failing CI checks',
      spec: 'Ship feature and keep CI green',
      phase: opts.phase ?? 'waiting_merge',
      phaseAt: now,
      latestBuildId: buildId,
      createdBy: s.user.id,
      ownerId: s.user.id,
      v: 1,
    })
    .run();

  s.db
    .insert(build)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      triggerSource: 'user',
      prNumber: opts.prNumber,
      prUrl: `https://github.com/acme/cairn-demo/pull/${opts.prNumber}`,
      createdAt: now,
    })
    .run();

  s.db
    .insert(sessionTable)
    .values({
      id: buildId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId,
      projectId,
      status: 'warm_idle',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return { machineId, projectId, todoId, buildId };
}

function buildDepsFor(s: TestServer, githubFetch: FetchLike) {
  return {
    db: s.db,
    hub: s.ctx.hub,
    machineHub: s.ctx.machineHub,
    user: s.user,
    convHub: s.ctx.convHub,
    box: s.ctx.secretBox,
    attachmentsDir: s.attachmentsDir,
    githubFetch,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
  };
}

describe('server PR AutoFix watcher (#6068)', () => {
  test('wakes worker session with failure summary and records state change on CI failure, deduplicating repeat sweeps', async () => {
    const s = await bootServer();
    const { todoId, buildId } = seedGithubTaskWithPr(s, { prNumber: 101 });

    let headSha = '1111111111111111111111111111111111111111';
    let checkRuns: Array<Record<string, unknown>> = [
      {
        id: 1,
        name: 'typecheck',
        status: 'completed',
        conclusion: 'success',
        completed_at: '2026-12-22T08:00:00Z',
        output: { title: 'Typecheck passed', summary: '' },
      },
      {
        id: 2,
        name: 'server-tests',
        status: 'completed',
        conclusion: 'failure',
        completed_at: '2026-12-22T08:01:00Z',
        output: {
          title: '1 test failed in pr-autofix.test.ts',
          summary:
            'AssertionError: expected 200 to equal 201 at src/services/tasks/pr-autofix.ts:42',
        },
      },
    ];

    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/101')) {
        return jsonResponse({
          state: 'open',
          merged: false,
          draft: false,
          title: 'Add AutoFix backend',
          body: '',
          html_url: 'https://github.com/acme/cairn-demo/pull/101',
          mergeable_state: 'unstable',
          additions: 40,
          deletions: 5,
          head: { sha: headSha, ref: 'feat/autofix' },
          base: { sha: '0000000000000000000000000000000000000000', ref: 'main' },
        });
      }
      if (url.includes(`/commits/${headSha}/check-runs`)) {
        return jsonResponse({ check_runs: checkRuns });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };

    const deps = buildDepsFor(s, githubFetch);
    const watcher = createPrAutoFixWatcher(deps, { githubFetch });

    const first = await watcher.sweep(1_700_000_000_000);
    expect(first.watched).toBe(1);
    expect(first.created).toBe(1);
    expect(first.wakesDispatched).toBe(1);

    const prs = listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId });
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      buildId,
      number: 101,
      state: 'open',
      autoFix: true,
      wakeRounds: 1,
      checks: {
        passed: 1,
        failed: 1,
        running: 0,
        total: 2,
        failedNames: ['server-tests'],
      },
    });

    const convMessages = s.db
      .select()
      .from(message)
      .where(eq(message.conversationId, buildId))
      .all();
    expect(convMessages).toHaveLength(1);
    expect(convMessages[0]?.actor).toBe('github');
    expect(String(convMessages[0]?.content)).toContain('PR #101 CI checks failed');
    expect(String(convMessages[0]?.content)).toContain('server-tests (failure)');
    expect(String(convMessages[0]?.content)).toContain('AssertionError: expected 200 to equal 201');

    const followups = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, buildId))
      .all();
    expect(followups).toHaveLength(1);
    expect(followups[0]?.text).toContain('server-tests');

    const second = await watcher.sweep(1_700_000_060_000);
    expect(second.wakesDispatched).toBe(0);
    expect(second.wakesSkipped).toBe(1);
    expect(listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId })[0]?.wakeRounds).toBe(1);

    headSha = '2222222222222222222222222222222222222222';
    checkRuns = [
      {
        id: 3,
        name: 'lint',
        status: 'completed',
        conclusion: 'failure',
        completed_at: '2026-12-22T08:05:00Z',
        output: { title: 'Biome lint failed', summary: 'Unused import in pr-autofix.ts' },
      },
    ];
    const third = await watcher.sweep(1_700_000_120_000);
    expect(third.wakesDispatched).toBe(1);
    expect(listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId })[0]?.wakeRounds).toBe(2);
    expect(
      s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.sessionId, buildId)).all(),
    ).toHaveLength(2);
  });

  test('respects autoFix=false, waits while checks are running, enforces wake cap, and marks merged PR done', async () => {
    const s = await bootServer();
    const { todoId, buildId } = seedGithubTaskWithPr(s, { prNumber: 202 });

    let merged = false;
    let state: 'open' | 'closed' = 'open';
    let checkStatus: 'in_progress' | 'completed' = 'in_progress';
    const headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/202')) {
        return jsonResponse({
          state,
          merged,
          draft: false,
          title: 'PR #202',
          body: '',
          html_url: 'https://github.com/acme/cairn-demo/pull/202',
          mergeable_state: 'unstable',
          additions: 10,
          deletions: 2,
          head: { sha: headSha, ref: 'feat/pr-202' },
          base: { sha: '0000000000000000000000000000000000000000', ref: 'main' },
        });
      }
      if (url.includes(`/commits/${headSha}/check-runs`)) {
        return jsonResponse({
          check_runs: [
            {
              id: 10,
              name: 'ci-build',
              status: checkStatus,
              conclusion: checkStatus === 'completed' ? 'failure' : null,
              completed_at: checkStatus === 'completed' ? '2026-12-22T09:00:00Z' : null,
              output: { title: 'Build error', summary: 'tsc exited with code 2' },
            },
          ],
        });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };

    const deps = buildDepsFor(s, githubFetch);
    const watcher = createPrAutoFixWatcher(deps, { githubFetch });

    const runningSweep = await watcher.sweep(1_700_000_000_000);
    expect(runningSweep.wakesDispatched).toBe(0);

    updateThreadPrAutoFix(s.db, {
      teamId: s.team.id,
      buildId,
      autoFix: false,
      now: 1_700_000_030_000,
    });
    checkStatus = 'completed';
    const disabledSweep = await watcher.sweep(1_700_000_060_000);
    expect(disabledSweep.wakesDispatched).toBe(0);
    expect(listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId })[0]?.checks.failed).toBe(1);

    s.db
      .update(threadPr)
      .set({ autoFix: true, wakeRounds: MAX_AUTOFIX_WAKE_ROUNDS })
      .where(eq(threadPr.buildId, buildId))
      .run();
    const cappedSweep = await watcher.sweep(1_700_000_120_000);
    expect(cappedSweep.wakesDispatched).toBe(0);
    expect(cappedSweep.capsReached).toBe(1);
    expect(listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId })[0]?.autoFix).toBe(false);

    state = 'closed';
    merged = true;
    await watcher.sweep(1_700_000_180_000);
    const updatedTodo = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
    expect(updatedTodo?.phase).toBe('done');
  });

  test('settles OAR worker waiting_merge and needs_input todos when session.ship.prUrl merges without inserting thread_pr, and ignores closed unmerged PRs', async () => {
    const s = await bootServer();
    const now = nowMs();
    const machineId = insertMachine(s, { name: 'oar-pr-runner' });
    const projectId = newRecordId();
    s.db
      .insert(project)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'OAR PR Repo',
        repoKind: 'github',
        githubRepo: 'acme/cairn-demo',
        baseBranch: 'main',
      })
      .run();

    const seedOarPrTask = (prNumber: number, phase: 'waiting_merge' | 'needs_input') => {
      const todoId = newRecordId();
      const sessionId = newRecordId();
      s.db
        .insert(sessionTable)
        .values({
          id: sessionId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          machineId,
          projectId,
          status: 'warm_idle',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          ship: {
            state: 'shipped',
            prUrl: `https://github.com/acme/cairn-demo/pull/${prNumber}`,
            target: 'main',
            at: now,
          },
          createdAt: now,
          updatedAt: now,
        })
        .run();
      s.db
        .insert(todo)
        .values({
          id: todoId,
          teamId: s.team.id,
          projectId,
          seqNum: prNumber,
          title: `OAR PR #${prNumber}`,
          spec: 'Ship via PR',
          phase,
          phaseAt: now,
          hasChanges: true,
          latestBuildId: sessionId,
          createdBy: s.user.id,
          ownerId: s.user.id,
          v: 1,
        })
        .run();
      return { todoId, sessionId };
    };

    const waiting = seedOarPrTask(303, 'waiting_merge');
    const needsInput = seedOarPrTask(304, 'needs_input');
    const chiefRow = ensureChief({ db: s.db, user: s.user, hub: s.hub }, s.team.id);
    const thread = coordinatorThreadRow({ db: s.db, user: s.user, hub: s.hub }, chiefRow);
    s.db
      .update(chief)
      .set({
        watches: [
          {
            todoId: waiting.todoId,
            projectId,
            seqNum: 303,
            title: 'OAR PR #303',
            projectName: 'OAR PR Repo',
            phase: 'waiting_merge',
            reason: 'dispatch',
            createdAt: now,
            threadId: thread.id,
            threadTitle: thread.title,
          },
        ],
      })
      .where(eq(chief.id, chiefRow.id))
      .run();
    const mergeCardId = newRecordId();
    s.db
      .insert(chiefMessage)
      .values({
        id: mergeCardId,
        threadId: thread.id,
        role: 'assistant',
        projectId,
        createdAt: now,
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'req-merge-303',
          questions: [
            {
              id: 'q1',
              header: 'Merge',
              question: 'Merge PR #303?',
              options: [{ label: 'Merge', description: 'Merge now' }],
            },
          ],
          status: 'pending',
          answers: null,
          merge: { sessionId: waiting.sessionId, headSha: 'a'.repeat(40), option: 'Merge' },
        }),
      })
      .run();

    let pr303: { state: 'open' | 'closed'; merged: boolean } = { state: 'closed', merged: false };
    let pr304: { state: 'open' | 'closed'; merged: boolean } = { state: 'open', merged: false };
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      const pr = url.includes('/pulls/303')
        ? { num: 303, ...pr303, sha: 'b'.repeat(40) }
        : url.includes('/pulls/304')
          ? { num: 304, ...pr304, sha: 'c'.repeat(40) }
          : null;
      if (pr !== null) {
        return jsonResponse({
          state: pr.state,
          merged: pr.merged,
          draft: false,
          title: `OAR PR #${pr.num}`,
          body: '',
          html_url: `https://github.com/acme/cairn-demo/pull/${pr.num}`,
          mergeable_state: 'clean',
          additions: 5,
          deletions: 1,
          head: { sha: pr.sha, ref: `cairn/task-${pr.num}` },
          base: { sha: '0'.repeat(40), ref: 'main' },
        });
      }
      return jsonResponse({ message: 'not found' }, 404);
    };

    const watcher = createPrAutoFixWatcher(buildDepsFor(s, githubFetch), { githubFetch });
    await watcher.sweep(1_700_000_000_000);
    expect(s.db.select().from(todo).where(eq(todo.id, waiting.todoId)).get()?.phase).toBe(
      'waiting_merge',
    );
    expect(s.db.select().from(todo).where(eq(todo.id, needsInput.todoId)).get()?.phase).toBe(
      'needs_input',
    );
    expect(s.db.select().from(threadPr).all()).toHaveLength(0);

    pr303 = { state: 'closed', merged: true };
    pr304 = { state: 'closed', merged: true };
    await watcher.sweep(1_700_000_060_000);
    expect(s.db.select().from(todo).where(eq(todo.id, waiting.todoId)).get()?.phase).toBe('done');
    expect(s.db.select().from(todo).where(eq(todo.id, needsInput.todoId)).get()?.phase).toBe(
      'done',
    );
    expect(s.db.select().from(threadPr).all()).toHaveLength(0);
    expect(
      JSON.parse(
        String(
          s.db.select().from(chiefMessage).where(eq(chiefMessage.id, mergeCardId)).get()?.content ??
            '{}',
        ),
      ).status,
    ).toBe('cancelled');
    expect(s.db.select().from(chief).where(eq(chief.id, chiefRow.id)).get()?.watches).toEqual([]);
  });
});
