import { MACHINE_API_ROUTES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import {
  automationDeliveryLog,
  chiefThread,
  notification,
  project,
  schedule,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createPrAutoFixWatcher } from '../src/runtime/tasks/pr-autofix.js';
import { createScheduler } from '../src/state/schedules/scheduler.js';
import {
  bootServer,
  insertMachine,
  machineToken,
  postProject,
  req,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];

function boot() {
  const s = bootServer({});
  const machineId = insertMachine(s, { name: 'pr-poll-runner' });
  const token = machineToken(s, machineId);
  servers.push(s);
  return { s, machineId, token };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '4990',
      'x-ratelimit-limit': '5000',
    },
  });
}

async function setupWorkerTask(
  s: TestServer,
  machineId: string,
  opts: {
    githubRepo?: string;
    phase?: 'building' | 'waiting_merge' | 'needs_input';
    sessionStatus?: 'active' | 'warm_idle';
  } = {},
) {
  const projectId = await postProject(s.app, `poll-proj-${Math.random().toString(36).slice(2, 7)}`);
  if (opts.githubRepo !== undefined) {
    s.db
      .update(project)
      .set({ githubRepo: opts.githubRepo })
      .where(eq(project.id, projectId))
      .run();
  }
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Watch PR without webhooks',
    spec: 'Wake same worker session on PR/CI changes',
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  const workerId = `ws_${todoId}`;
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id: workerId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      machineId,
      projectId,
      status: opts.sessionStatus ?? 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .update(todo)
    .set({ latestBuildId: workerId, phase: opts.phase ?? 'building' })
    .where(eq(todo.id, todoId))
    .run();
  return { projectId, todoId, workerId };
}

function postMachine(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function captureWorkerSends(s: TestServer): Array<{ sessionId: string; text: string }> {
  const sent: Array<{ sessionId: string; text: string }> = [];
  s.machineHub.isConnected = () => true;
  s.machineHub.sendToMachine = (_id, ev) => {
    const rec = ev as Record<string, unknown>;
    if (rec.type === 'oar.worker.input' && typeof rec.text === 'string') {
      sent.push({ sessionId: String(rec.sessionId ?? ''), text: rec.text });
    }
    return true;
  };
  return sent;
}

function prPanelPayload(input: {
  state?: 'open' | 'closed';
  merged?: boolean;
  headSha: string;
  title?: string;
  mergeableState?: string;
}) {
  return {
    state: input.state ?? 'open',
    merged: input.merged ?? false,
    draft: false,
    title: input.title ?? 'Upgrade watch tool',
    body: '',
    html_url: 'https://github.com/acme/cairn/pull/42',
    mergeable_state: input.mergeableState ?? 'clean',
    additions: 12,
    deletions: 3,
    head: { sha: input.headSha, ref: 'feat/watch' },
    base: { sha: '0000000000000000000000000000000000000000', ref: 'main' },
  };
}

function watcherDepsFor(s: TestServer, githubFetch: FetchLike) {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    user: s.user,
    convHub: s.convHub,
    box: s.secretBox,
    attachmentsDir: s.attachmentsDir,
    githubFetch,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
  };
}

describe('webhook-less 60s pr-watch polling into prSubscription (#9148)', () => {
  test('wakes on checks_passed only when all checks complete green, dedups same headSha, and re-fires on new headSha', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId, { githubRepo: 'acme/cairn' });
    const sent = captureWorkerSends(s);

    const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 42,
      repo: 'acme/cairn',
      events: ['checks_passed', 'check_failed', 'merged'],
      debounceMs: 0,
      note: 'Resume when CI goes green',
    });
    expect(subRes.status).toBe(200);
    const created = (await subRes.json()) as { id: string };

    let headSha = 'aaaa1111aaaa1111';
    let checks: Array<Record<string, unknown>> = [];
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/42')) return jsonRes(prPanelPayload({ headSha }));
      if (url.includes(`/commits/${headSha}/check-runs`)) return jsonRes({ check_runs: checks });
      return jsonRes({ message: 'not found' }, 404);
    };

    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    const t0 = Date.now() + 1_000;

    // Empty checks must NOT wake checks_passed.
    await watcher.sweep(t0);
    await scheduler.tick(t0);
    expect(sent).toHaveLength(0);

    // Running check must NOT wake checks_passed.
    checks = [{ id: 1, name: 'ci/lint', status: 'in_progress', conclusion: null }];
    await watcher.sweep(t0 + 60_000);
    await scheduler.tick(t0 + 60_000);
    expect(sent).toHaveLength(0);

    // Mixed pass + fail must NOT wake checks_passed (wakes check_failed instead).
    checks = [
      { id: 1, name: 'ci/lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'ci/test', status: 'completed', conclusion: 'failure' },
    ];
    await watcher.sweep(t0 + 120_000);
    await scheduler.tick(t0 + 120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('Failed checks on acme/cairn#42');
    expect(sent[0]?.text).toContain('ci/test: failure');
    expect(sent[0]?.text).not.toContain('Checks passed on acme/cairn#42');

    // All green on same headSha wakes checks_passed exactly once.
    checks = [
      { id: 1, name: 'ci/lint', status: 'completed', conclusion: 'success' },
      { id: 3, name: 'ci/test', status: 'completed', conclusion: 'success' },
    ];
    await watcher.sweep(t0 + 180_000);
    await scheduler.tick(t0 + 180_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain('Checks passed on acme/cairn#42');
    expect(sent[1]?.text).toContain('Resume when CI goes green');

    // Repeat poll on same green headSha must NOT duplicate wake.
    await watcher.sweep(t0 + 240_000);
    await scheduler.tick(t0 + 240_000);
    expect(sent).toHaveLength(2);

    // New headSha turning green re-fires checks_passed.
    headSha = 'bbbb2222bbbb2222';
    checks = [{ id: 4, name: 'ci/test', status: 'completed', conclusion: 'success' }];
    await watcher.sweep(t0 + 300_000);
    await scheduler.tick(t0 + 300_000);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.text).toContain('Checks passed on acme/cairn#42');
    expect(sent[2]?.text).toContain('bbbb2222bbbb');

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(true);
  });

  test('dedups multi-check failure batches across subsequent polls via durable delivery log and enforces maxWakes', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId, { githubRepo: 'acme/cairn' });
    const sent = captureWorkerSends(s);

    const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 42,
      repo: 'acme/cairn',
      events: ['check_failed'],
      maxWakes: 2,
      debounceMs: 5_000,
    });
    expect(subRes.status).toBe(200);
    const created = (await subRes.json()) as { id: string };

    const headSha = 'cccc3333cccc3333';
    const checks = [
      { id: 10, name: 'ci/lint', status: 'completed', conclusion: 'failure' },
      { id: 11, name: 'ci/typecheck', status: 'completed', conclusion: 'failure' },
    ];
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/42')) return jsonRes(prPanelPayload({ headSha }));
      if (url.includes(`/commits/${headSha}/check-runs`)) return jsonRes({ check_runs: checks });
      return jsonRes({ message: 'not found' }, 404);
    };

    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    const t0 = Date.now() + 1_000;

    await watcher.sweep(t0);
    // Debounce holds wake before 5s elapses.
    await scheduler.tick(t0 + 2_000);
    expect(sent).toHaveLength(0);

    await scheduler.tick(t0 + 6_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('ci/lint: failure');
    expect(sent[0]?.text).toContain('ci/typecheck: failure');

    // Subsequent sweep must NOT re-fire the first check in the batch (durable delivery log dedup).
    await watcher.sweep(t0 + 65_000);
    await scheduler.tick(t0 + 72_000);
    expect(sent).toHaveLength(1);

    // Push a second failure and a third failure to verify maxWakes=2 stops subscription and notifies.
    checks.push({ id: 12, name: 'ci/e2e', status: 'completed', conclusion: 'failure' });
    await watcher.sweep(t0 + 130_000);
    await scheduler.tick(t0 + 136_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain('wake limit');

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.enabled).toBe(false);
    expect(
      s.db
        .select()
        .from(notification)
        .all()
        .some((n) => (n.snippet ?? '').includes('wake limit')),
    ).toBe(true);

    const routedLogs = s.db
      .select()
      .from(automationDeliveryLog)
      .where(eq(automationDeliveryLog.scheduleId, created.id))
      .all();
    expect(routedLogs.length).toBeGreaterThanOrEqual(3);
  });

  test('checks of one commit that fail one after the other wake the Worker twice: for the first, and for the rest together (#9463)', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId, { githubRepo: 'acme/cairn' });
    const sent = captureWorkerSends(s);
    const armed = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 42,
      repo: 'acme/cairn',
      events: ['check_failed'],
      debounceMs: 5_000,
    });
    expect(armed.status).toBe(200);

    const headSha = 'dddd4444dddd4444';
    const names = ['client (1)', 'client (2)', 'client (3)', 'gate'];
    let failed = 1;
    const githubFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/pulls/42')) return jsonRes(prPanelPayload({ headSha }));
      if (!url.includes(`/commits/${headSha}/check-runs`)) {
        return jsonRes({ message: 'not found' }, 404);
      }
      return jsonRes({
        check_runs: names.map((name, i) =>
          i < failed
            ? { id: i, name, status: 'completed', conclusion: 'failure' }
            : { id: i, name, status: 'in_progress', conclusion: null },
        ),
      });
    };
    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    let at = Date.now() + 1_000;
    const told: number[] = [];
    for (; failed <= names.length; failed += 1) {
      await watcher.sweep(at);
      await scheduler.tick(at + 6_000);
      told.push(sent.length);
      at += 65_000;
    }
    expect(told).toEqual([1, 1, 1, 2]);
    expect(sent[0]?.text).toContain('client (1): failure');
    expect(sent[1]?.text).toContain('client (2): failure');
    expect(sent[1]?.text).toContain('client (3): failure');
    expect(sent[1]?.text).toContain('gate: failure');
    expect(sent[1]?.text).not.toContain('client (1)');
  });

  test('polls comments and reviews (ignoring pre-subscription items), handles selfAuthors, and isolates sibling subscriptions', async () => {
    const { s, machineId, token } = boot();
    const { projectId, workerId: workerA } = await setupWorkerTask(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    const { workerId: workerB } = await setupWorkerTask(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    const { workerId: workerOther } = await setupWorkerTask(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    expect(projectId).toBeTruthy();

    const sent = captureWorkerSends(s);
    const createdBefore = Date.now() - 120_000;

    // Two sibling subscriptions on PR #42, plus one sibling on PR #99.
    const subA = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: workerA,
        runEpoch: 1,
        prNumber: 42,
        repo: 'acme/cairn',
        events: ['comment', 'review'],
        selfAuthors: ['cairn-bot'],
        debounceMs: 0,
      })
    ).json()) as { id: string };
    const subB = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: workerB,
        runEpoch: 1,
        prNumber: 42,
        repo: 'acme/cairn',
        events: ['merged'],
        debounceMs: 0,
      })
    ).json()) as { id: string };
    const sub99 = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: workerOther,
        runEpoch: 1,
        prNumber: 99,
        repo: 'acme/cairn',
        events: ['comment'],
        debounceMs: 0,
      })
    ).json()) as { id: string };

    const freshIso = new Date(Date.now() + 5_000).toISOString();
    const oldIso = new Date(createdBefore).toISOString();
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/42/reviews')) {
        return jsonRes([
          {
            id: 201,
            state: 'changes_requested',
            body: 'Please add test coverage',
            author_association: 'OWNER',
            user: { login: 'alice' },
            submitted_at: freshIso,
          },
        ]);
      }
      if (url.includes('/issues/42/comments')) {
        return jsonRes([
          {
            id: 100,
            body: 'Old pre-subscription comment',
            author_association: 'OWNER',
            user: { login: 'alice' },
            created_at: oldIso,
          },
          {
            id: 101,
            body: 'Self comment ignored',
            author_association: 'COLLABORATOR',
            user: { login: 'cairn-bot' },
            created_at: freshIso,
          },
          {
            id: 102,
            body: 'Secret ghp_1234567890abcdefghijklmnopqrstuvwx must be redacted',
            author_association: 'OWNER',
            user: { login: 'alice' },
            created_at: freshIso,
          },
        ]);
      }
      if (url.includes('/pulls/42/comments')) return jsonRes([]);
      if (url.includes('/pulls/42'))
        return jsonRes(prPanelPayload({ headSha: 'dddd4444dddd4444' }));
      if (url.includes('/pulls/99'))
        return jsonRes(prPanelPayload({ headSha: 'eeee5555eeee5555' }));
      if (url.includes('/issues/99/comments')) return jsonRes([]);
      if (url.includes('/pulls/99/comments')) return jsonRes([]);
      return jsonRes({ check_runs: [] });
    };

    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    const sweepAt = Date.now() + 10_000;
    await watcher.sweep(sweepAt);
    await scheduler.tick(sweepAt);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.sessionId).toBe(workerA);
    expect(sent[0]?.text).not.toContain('Old pre-subscription comment');
    expect(sent[0]?.text).not.toContain('Self comment ignored');
    expect(sent[0]?.text).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwx');
    expect(sent[0]?.text).toContain('Please add test coverage');

    // Sibling subB and sub99 remain untouched and enabled.
    expect(s.db.select().from(schedule).where(eq(schedule.id, subA.id)).get()?.enabled).toBe(true);
    expect(s.db.select().from(schedule).where(eq(schedule.id, subB.id)).get()?.enabled).toBe(true);
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, subB.id)).get()?.lastRunAt,
    ).toBeNull();
    expect(s.db.select().from(schedule).where(eq(schedule.id, sub99.id)).get()?.enabled).toBe(true);
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, sub99.id)).get()?.lastRunAt,
    ).toBeNull();
  });

  test('a Worker that waits for the merge hears once of each reason why the merge stopped (#9444)', async () => {
    const { s, machineId, token } = boot();
    const { workerId: mergedWorker } = await setupWorkerTask(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    const { workerId: closedWorker } = await setupWorkerTask(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    const sent = captureWorkerSends(s);

    const mergeSub = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: mergedWorker,
        runEpoch: 1,
        prNumber: 42,
        repo: 'acme/cairn',
        note: 'PR 42 landed!',
      })
    ).json()) as { id: string };

    const closeSub = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: closedWorker,
        runEpoch: 1,
        prNumber: 43,
        repo: 'acme/cairn',
        note: 'PR 43 landed!',
      })
    ).json()) as { id: string };

    let first = prPanelPayload({ headSha: '1111aaaa', mergeableState: 'dirty' });
    let second = prPanelPayload({ headSha: '2222bbbb' });
    let queueEvents: unknown[] = [];
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/issues/43/events')) return jsonRes(queueEvents);
      if (url.includes('/pulls/42')) return jsonRes(first);
      if (url.includes('/pulls/43')) return jsonRes(second);
      return jsonRes({ message: 'not found' }, 404);
    };

    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    let now = Date.now() + 1_000;
    const minute = async () => {
      now += 60_000;
      await watcher.sweep(now);
      await scheduler.tick(now + 20_000);
    };
    const enabled = (id: string) =>
      s.db.select().from(schedule).where(eq(schedule.id, id)).get()?.enabled;

    await minute();
    await minute();
    expect(sent.map((x) => x.sessionId)).toEqual([mergedWorker]);
    expect(sent[0]?.text).toContain('acme/cairn#42 is not merged');
    expect(sent[0]?.text).toContain('conflict with its base branch');
    expect(enabled(mergeSub.id)).toBe(true);

    // The push that resolves it is quiet; the next conflict is a new fact.
    first = prPanelPayload({ headSha: '1111bbbb', mergeableState: 'clean' });
    await minute();
    expect(sent).toHaveLength(1);
    first = prPanelPayload({ headSha: '1111bbbb', mergeableState: 'dirty' });
    await minute();
    expect(sent).toHaveLength(2);

    const at = (ms: number) => new Date(ms).toISOString();
    queueEvents = [
      { id: 1, event: 'added_to_merge_queue', created_at: at(now + 1_000) },
      { id: 2, event: 'removed_from_merge_queue', created_at: at(now + 2_000) },
    ];
    await minute();
    expect(sent).toHaveLength(2);
    await minute();
    await minute();
    expect(sent).toHaveLength(3);
    expect(sent[2]?.sessionId).toBe(closedWorker);
    expect(sent[2]?.text).toContain('left the merge queue without being merged');

    first = prPanelPayload({ state: 'closed', merged: true, headSha: '1111bbbb' });
    second = prPanelPayload({ state: 'closed', merged: false, headSha: '2222bbbb' });
    await minute();
    await minute();
    expect(sent).toHaveLength(5);
    expect(
      sent.find((x) => x.text.includes('PR 42 landed!') && x.text.includes('was merged.')),
    ).toBeDefined();
    expect(sent.some((x) => x.text.includes('closed without being merged'))).toBe(true);
    expect(enabled(mergeSub.id)).toBe(false);
    expect(enabled(closeSub.id)).toBe(false);
  });

  test('wakes warm_idle worker in waiting_merge phase using the SAME sessionId (no defer forever, no new orphan session)', async () => {
    const { s, machineId, token } = boot();
    const { todoId, workerId } = await setupWorkerTask(s, machineId, {
      githubRepo: 'acme/cairn',
      phase: 'waiting_merge',
      sessionStatus: 'warm_idle',
    });
    const dispatchedNewSessions: string[] = [];
    s.machineHub.isConnected = () => true;
    s.machineHub.sendToMachine = (_id, ev) => {
      const rec = ev as Record<string, unknown>;
      if (rec.type === 'oar.worker' || rec.type === 'oar.worker.input') {
        dispatchedNewSessions.push(`${String(rec.type)}:${String(rec.sessionId ?? '')}`);
      }
      return true;
    };

    const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 42,
      repo: 'acme/cairn',
      events: ['checks_passed'],
      debounceMs: 0,
      note: 'CI green on waiting_merge worker!',
    });
    expect(subRes.status).toBe(200);
    const created = (await subRes.json()) as { id: string };

    const headSha = 'ffff9999ffff9999';
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/42')) return jsonRes(prPanelPayload({ headSha }));
      if (url.includes(`/commits/${headSha}/check-runs`)) {
        return jsonRes({
          check_runs: [{ id: 1, name: 'ci/build', status: 'completed', conclusion: 'success' }],
        });
      }
      return jsonRes({ message: 'not found' }, 404);
    };

    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    const now = Date.now() + 2_000;
    await watcher.sweep(now);
    await scheduler.tick(now);

    const updatedTodo = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
    expect(updatedTodo?.latestBuildId).toBe(workerId);
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.lastRunStatus).toBe('started');
    expect(row?.lastRunStepId).toBe(workerId);
    expect(dispatchedNewSessions.some((entry) => entry.endsWith(`:${workerId}`))).toBe(true);
    expect(
      s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.projectId, updatedTodo?.projectId ?? ''))
        .all(),
    ).toHaveLength(1);
  });

  test('supports coordinator thread prSubscription without project githubRepo by reading prSub.repo', async () => {
    const { s, machineId } = boot();
    const projectId = await postProject(s.app, 'coord-poll-proj');
    const threadId = 'coord-thread-poll-pr';
    const now = Date.now();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-poll',
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: 'Coord Poll',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-coord-poll',
        sessionOpenedAt: now,
        archivedAt: null,
      })
      .run();
    expect(machineId).toBeTruthy();

    s.db
      .insert(schedule)
      .values({
        id: 'sched-coord-poll-1',
        teamId: s.team.id,
        projectId,
        todoId: null,
        chiefThreadId: threadId,
        kind: 'event',
        cron: null,
        prompt: 'Coord CI green check',
        enabled: true,
        at: null,
        tz: 'UTC',
        triggerSpec: {
          source: 'github',
          prSubscription: {
            prNumber: 55,
            repo: 'acme/no-proj-repo',
            events: ['checks_passed'],
            maxWakes: 3,
            wakeCount: 0,
            debounceMs: 0,
          },
        },
        createdAt: now - 1_000,
        createdBy: `coordinator:${threadId}`,
      })
      .run();

    const headSha = '7777888877778888';
    const githubFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/repos/acme/no-proj-repo/pulls/55')) {
        return jsonRes(prPanelPayload({ headSha }));
      }
      if (url.includes(`/commits/${headSha}/check-runs`)) {
        return jsonRes({
          check_runs: [{ id: 1, name: 'ci/ok', status: 'completed', conclusion: 'success' }],
        });
      }
      return jsonRes({ message: 'not found' }, 404);
    };

    const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await watcher.sweep(now + 1_000);
    await scheduler.tick(now + 1_000);

    const after = s.db.select().from(schedule).where(eq(schedule.id, 'sched-coord-poll-1')).get();
    expect(after?.triggerSpec?.prSubscription?.wakeCount).toBe(1);
    expect(after?.lastRunStatus).toBe('started');
  });

  test('property: randomized interleaving of poll, new heads, checks, comments, ticks, and cancel preserves invariants', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom(
            'poll',
            'pushNewHead',
            'checkProgress',
            'checkFail',
            'checkPass',
            'comment',
            'tick',
            'merge',
            'cancel',
          ),
          { minLength: 5, maxLength: 16 },
        ),
        async (ops) => {
          const { s, machineId, token } = boot();
          try {
            const { workerId } = await setupWorkerTask(s, machineId, { githubRepo: 'acme/cairn' });
            const sent = captureWorkerSends(s);
            const maxWakes = 2;
            const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
              action: 'create',
              kind: 'pr',
              sessionId: workerId,
              runEpoch: 1,
              prNumber: 42,
              repo: 'acme/cairn',
              events: ['checks_passed', 'check_failed', 'merged', 'comment'],
              maxWakes,
              debounceMs: 0,
            });
            const created = (await subRes.json()) as { id: string };

            let headIdx = 1;
            let headSha = 'head000000000001';
            let merged = false;
            let cancelled = false;
            let commentSeq = 0;
            let checkSeq = 0;
            let checks: Array<Record<string, unknown>> = [];
            const comments: Array<Record<string, unknown>> = [];
            const seenGreenHeads = new Set<string>();
            let now = Date.now() + 5_000;

            const githubFetch: FetchLike = async (input) => {
              const url = typeof input === 'string' ? input : String(input);
              if (url.includes('/issues/42/comments')) return jsonRes(comments);
              if (url.includes('/pulls/42/comments')) return jsonRes([]);
              if (url.includes('/pulls/42/reviews')) return jsonRes([]);
              if (url.includes('/pulls/42')) {
                return jsonRes(
                  prPanelPayload({ state: merged ? 'closed' : 'open', merged, headSha }),
                );
              }
              if (url.includes(`/commits/${headSha}/check-runs`)) {
                return jsonRes({ check_runs: checks });
              }
              return jsonRes({ check_runs: [] });
            };

            const watcher = createPrAutoFixWatcher(watcherDepsFor(s, githubFetch), { githubFetch });
            const scheduler = createScheduler(
              { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
              { tickMs: 60_000 },
            );

            for (const op of ops) {
              now += 10_000;
              const wakesBefore = sent.length;
              if (op === 'pushNewHead' && !merged) {
                headIdx += 1;
                headSha = `head${String(headIdx).padStart(12, '0')}`;
                checks = [];
              } else if (op === 'checkProgress' && !merged) {
                checkSeq += 1;
                checks = [
                  { id: checkSeq, name: 'ci/build', status: 'in_progress', conclusion: null },
                ];
              } else if (op === 'checkFail' && !merged) {
                checkSeq += 1;
                checks = [
                  { id: checkSeq, name: 'ci/build', status: 'completed', conclusion: 'failure' },
                ];
              } else if (op === 'checkPass' && !merged) {
                checkSeq += 1;
                checks = [
                  { id: checkSeq, name: 'ci/build', status: 'completed', conclusion: 'success' },
                ];
              } else if (op === 'comment' && !merged) {
                commentSeq += 1;
                comments.push({
                  id: commentSeq,
                  body: `Comment ${commentSeq}`,
                  author_association: 'OWNER',
                  user: { login: 'alice' },
                  created_at: new Date(now).toISOString(),
                });
              } else if (op === 'merge') {
                merged = true;
              } else if (op === 'cancel' && !cancelled) {
                cancelled = true;
                await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
                  action: 'cancel',
                  sessionId: workerId,
                  runEpoch: 1,
                  watchId: created.id,
                });
              } else if (op === 'poll') {
                await watcher.sweep(now);
              } else if (op === 'tick') {
                await scheduler.tick(now);
              }

              expect(sent.length).toBeLessThanOrEqual(maxWakes);
              if (cancelled && sent.length > wakesBefore) {
                throw new Error('received wake after cancel');
              }
              for (let i = wakesBefore; i < sent.length; i += 1) {
                const text = sent[i]?.text ?? '';
                if (text.includes('Checks passed on acme/cairn#42')) {
                  const key = `${headSha}`;
                  if (text.includes(headSha.slice(0, 12))) {
                    expect(seenGreenHeads.has(key)).toBe(false);
                    seenGreenHeads.add(key);
                  }
                }
              }
            }
          } finally {
            servers.pop()?.dispose();
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
