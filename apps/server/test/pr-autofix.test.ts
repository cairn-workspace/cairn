import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build,
  message,
  oarSessionFollowup,
  project,
  session as sessionTable,
  threadPr,
  todo,
} from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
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

    // Sweep 1: detects CI failure, records threadPr state, and wakes worker session.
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

    // Sweep 2 on same commit & same failing check: deduplicated, no duplicate wake.
    const second = await watcher.sweep(1_700_000_060_000);
    expect(second.wakesDispatched).toBe(0);
    expect(second.wakesSkipped).toBe(1);
    expect(listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId })[0]?.wakeRounds).toBe(1);

    // Sweep 3 on a new pushed commit that still fails a check: wakes round 2.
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

    // While checks are still running, do not wake.
    const runningSweep = await watcher.sweep(1_700_000_000_000);
    expect(runningSweep.wakesDispatched).toBe(0);

    // Disable autoFix: completed failure updates checks but does not wake.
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

    // Re-enable autoFix at MAX_AUTOFIX_WAKE_ROUNDS: hits cap and auto-disables autoFix.
    s.db
      .update(threadPr)
      .set({ autoFix: true, wakeRounds: MAX_AUTOFIX_WAKE_ROUNDS })
      .where(eq(threadPr.buildId, buildId))
      .run();
    const cappedSweep = await watcher.sweep(1_700_000_120_000);
    expect(cappedSweep.wakesDispatched).toBe(0);
    expect(cappedSweep.capsReached).toBe(1);
    expect(listThreadPrs(s.db, { teamId: s.team.id, threadId: todoId })[0]?.autoFix).toBe(false);

    // Merging the PR transitions the task to done.
    state = 'closed';
    merged = true;
    await watcher.sweep(1_700_000_180_000);
    const updatedTodo = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
    expect(updatedTodo?.phase).toBe('done');
  });
});
