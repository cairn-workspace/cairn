import { ASK_USER_QUESTION_KIND, gitReceiptStreamPayload } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, project, session as sessionTable, todo } from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  askQuestionContentOf,
  writeQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { createPrAutoFixWatcher } from '../src/services/tasks/pr-autofix.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '4900',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
    },
  });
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

function seedGithubProject(s: TestServer): {
  projectId: string;
  machineId: string;
  threadId: string;
} {
  const machineId = insertMachine(s, { name: 'landing-blocker-runner' });
  const projectId = newRecordId();
  s.db
    .insert(project)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 'Landing Blocker Repo',
      repoKind: 'github',
      githubRepo: 'acme/cairn-demo',
      baseBranch: 'main',
    })
    .run();
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const threadId = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chiefRow).id;
  return { projectId, machineId, threadId };
}

function seedOarTask(
  s: TestServer,
  env: { projectId: string; machineId: string; threadId: string },
  now: number,
  prNumber: number,
  headSha: string,
  withCard = false,
): { todoId: string; sessionId: string; cardId: string | null } {
  const todoId = newRecordId();
  const sessionId = `sess_blocker_${prNumber}`;
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: env.projectId,
      seqNum: prNumber,
      title: `OAR PR #${prNumber}`,
      spec: 'Decoupled landing blocker test',
      phase: 'waiting_merge',
      phaseAt: now,
      hasChanges: true,
      latestBuildId: sessionId,
      createdBy: s.user.id,
      ownerId: s.user.id,
      v: 1,
    })
    .run();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId: env.machineId,
      projectId: env.projectId,
      status: 'warm_idle',
      ship: {
        state: 'shipped',
        target: `cairn/task-${sessionId}`,
        headSha,
        prUrl: `https://github.com/acme/cairn-demo/pull/${prNumber}`,
        ownerMessageId: 'owner_msg_1',
        at: now,
      },
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  let cardId: string | null = null;
  if (withCard) {
    cardId = newRecordId();
    writeQuestion(
      s.db,
      env.threadId,
      cardId,
      {
        kind: ASK_USER_QUESTION_KIND,
        requestId: cardId,
        status: 'pending',
        questions: [
          {
            header: 'Merge',
            question: 'Approve landing?',
            options: [{ label: 'Approve', description: 'Land PR' }],
            multiSelect: false,
          },
        ],
        answers: null,
        merge: { sessionId, headSha, option: 'Approve' },
      },
      now,
      env.projectId,
    );
  }
  return { todoId, sessionId, cardId };
}

describe('OAR PR landing blocker reconciliation (#8100)', () => {
  test('bounces waiting_merge to needs_input on conflict or CI failure while guarding running CI and newer commits', async () => {
    const s = await bootServer();
    const now = nowMs();
    const env = seedGithubProject(s);

    const conflictTask = seedOarTask(s, env, now, 401, '401'.padEnd(40, '1'), true);
    const ciFailTask = seedOarTask(s, env, now, 402, '402'.padEnd(40, '1'), true);
    const ciRunningTask = seedOarTask(s, env, now, 403, '403'.padEnd(40, '1'));
    const newerCommit = seedOarTask(s, env, now, 404, '404'.padEnd(40, '1'));

    await oarWorkerDispatchOf(s.ctx).store.append({
      sessionId: newerCommit.sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now + 5_000,
          kind: 'tool',
          payload: gitReceiptStreamPayload({
            branch: `cairn/task-${newerCommit.sessionId}`,
            headSha: '404'.padEnd(40, '2'),
            ahead: 1,
            files: ['rebased.ts'],
            pushed: true,
            reason: null,
          }),
        },
      ],
    });

    let conflictMerged = false;
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      const prMatch = /\/pulls\/(\d+)$/.exec(url);
      if (prMatch) {
        const prNum = Number(prMatch[1]);
        const mergeableByPr: Record<number, string> = {
          401: conflictMerged ? 'unknown' : 'dirty',
          402: 'unstable',
          403: 'blocked',
          404: 'dirty',
        };
        return jsonResponse({
          state: prNum === 401 && conflictMerged ? 'closed' : 'open',
          merged: prNum === 401 && conflictMerged,
          draft: false,
          title: `PR #${prNum}`,
          body: '',
          html_url: `https://github.com/acme/cairn-demo/pull/${prNum}`,
          mergeable_state: mergeableByPr[prNum] ?? 'unknown',
          additions: 10,
          deletions: 2,
          head: { sha: String(prNum).padEnd(40, '1'), ref: `feat/${prNum}` },
          base: { sha: '0'.repeat(40), ref: 'main' },
        });
      }
      if (url.includes(`/commits/${'402'.padEnd(40, '1')}/check-runs`)) {
        return jsonResponse({
          check_runs: [
            { id: 1, name: 'verify-core', status: 'completed', conclusion: 'failure' },
            { id: 2, name: 'vitest-light', status: 'completed', conclusion: 'success' },
          ],
        });
      }
      if (url.includes(`/commits/${'403'.padEnd(40, '1')}/check-runs`)) {
        return jsonResponse({
          check_runs: [
            { id: 3, name: 'verify-core', status: 'completed', conclusion: 'failure' },
            { id: 4, name: 'vitest-light', status: 'in_progress', conclusion: null },
          ],
        });
      }
      return jsonResponse({ check_runs: [] });
    };

    const watcher = createPrAutoFixWatcher(buildDepsFor(s, githubFetch), { githubFetch });
    await watcher.sweep(now + 60_000);

    const conflictTodo = s.db.select().from(todo).where(eq(todo.id, conflictTask.todoId)).get();
    const conflictSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, conflictTask.sessionId))
      .get();
    expect(conflictTodo?.phase).toBe('needs_input');
    expect(conflictSession?.ship?.state).toBe('failed');
    expect(conflictSession?.ship?.reason).toContain('merge conflicts');
    expect(conflictSession?.ship?.ownerMessageId).toBe('owner_msg_1');
    const conflictCard = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, conflictTask.cardId ?? ''))
      .get();
    expect(askQuestionContentOf(conflictCard?.content ?? '')?.status).toBe('cancelled');

    const ciFailTodo = s.db.select().from(todo).where(eq(todo.id, ciFailTask.todoId)).get();
    const ciFailSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, ciFailTask.sessionId))
      .get();
    expect(ciFailTodo?.phase).toBe('needs_input');
    expect(ciFailSession?.ship?.state).toBe('failed');
    expect(ciFailSession?.ship?.reason).toContain('verify-core');
    const ciCard = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, ciFailTask.cardId ?? ''))
      .get();
    expect(askQuestionContentOf(ciCard?.content ?? '')?.status).toBe('cancelled');

    expect(s.db.select().from(todo).where(eq(todo.id, ciRunningTask.todoId)).get()?.phase).toBe(
      'waiting_merge',
    );
    expect(s.db.select().from(todo).where(eq(todo.id, newerCommit.todoId)).get()?.phase).toBe(
      'waiting_merge',
    );

    conflictMerged = true;
    await watcher.sweep(now + 120_000);
    expect(s.db.select().from(todo).where(eq(todo.id, conflictTask.todoId)).get()?.phase).toBe(
      'done',
    );
  });

  test('seeded randomized sweep interleaving maintains waiting_merge -> needs_input -> done invariants', async () => {
    const s = await bootServer();
    const now = nowMs();
    const env = seedGithubProject(s);

    type PrSim = {
      state: 'open' | 'closed';
      merged: boolean;
      mergeableState: string;
      checks: Array<{ id: number; name: string; status: string; conclusion: string | null }>;
    };

    const tasks = [501, 502, 503, 504].map((prNumber) => ({
      prNumber,
      headSha: `${prNumber}${'a'.repeat(37)}`,
      ...seedOarTask(s, env, now, prNumber, `${prNumber}${'a'.repeat(37)}`),
    }));
    const sim = new Map<number, PrSim>(
      tasks.map((t) => [
        t.prNumber,
        { state: 'open', merged: false, mergeableState: 'clean', checks: [] },
      ]),
    );

    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      const prMatch = /\/pulls\/(\d+)$/.exec(url);
      if (prMatch) {
        const prNum = Number(prMatch[1]);
        const st = sim.get(prNum);
        if (!st) return jsonResponse({ message: 'not found' }, 404);
        return jsonResponse({
          state: st.state,
          merged: st.merged,
          draft: false,
          title: `PR #${prNum}`,
          body: '',
          html_url: `https://github.com/acme/cairn-demo/pull/${prNum}`,
          mergeable_state: st.mergeableState,
          additions: 1,
          deletions: 0,
          head: { sha: `${prNum}${'a'.repeat(37)}`, ref: `feat/${prNum}` },
          base: { sha: '0'.repeat(40), ref: 'main' },
        });
      }
      for (const t of tasks) {
        if (url.includes(`/commits/${t.headSha}/check-runs`)) {
          return jsonResponse({ check_runs: sim.get(t.prNumber)?.checks ?? [] });
        }
      }
      return jsonResponse({ check_runs: [] });
    };

    const watcher = createPrAutoFixWatcher(buildDepsFor(s, githubFetch), { githubFetch });
    let seed = 81002026;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };
    const events = [
      'dirty',
      'ci_running',
      'ci_failed',
      'clean',
      'closed_unmerged',
      'merged',
    ] as const;

    for (let step = 0; step < 24; step += 1) {
      const target = tasks[nextRand() % tasks.length];
      if (!target) continue;
      const ev = events[nextRand() % events.length];
      const st = sim.get(target.prNumber);
      if (!st || st.state === 'closed') continue;
      if (ev === 'dirty') {
        st.mergeableState = 'dirty';
      } else if (ev === 'ci_running') {
        st.mergeableState = 'blocked';
        st.checks = [{ id: step + 1, name: 'check', status: 'in_progress', conclusion: null }];
      } else if (ev === 'ci_failed') {
        st.mergeableState = 'unstable';
        st.checks = [{ id: step + 1, name: 'check', status: 'completed', conclusion: 'failure' }];
      } else if (ev === 'clean') {
        st.mergeableState = 'clean';
        st.checks = [{ id: step + 1, name: 'check', status: 'completed', conclusion: 'success' }];
      } else if (ev === 'closed_unmerged') {
        st.state = 'closed';
        st.merged = false;
      } else if (ev === 'merged') {
        st.state = 'closed';
        st.merged = true;
      }

      await watcher.sweep(now + (step + 1) * 60_000);

      for (const t of tasks) {
        const current = sim.get(t.prNumber);
        const phase = s.db.select().from(todo).where(eq(todo.id, t.todoId)).get()?.phase;
        if (current?.state === 'closed' && !current.merged) expect(phase).not.toBe('done');
        if (current?.merged) expect(phase).toBe('done');
        if (current?.state === 'open' && !current.merged && current.mergeableState === 'dirty') {
          expect(phase).toBe('needs_input');
        }
      }
    }
  });
});
