import { MACHINE_API_ROUTES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project, schedule, session as sessionTable, todo } from '../src/db/schema.js';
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
  const machineId = insertMachine(s, { name: 'pr-unmergeable-runner' });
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
async function setupWorkerTask(s: TestServer, machineId: string) {
  const projectId = await postProject(
    s.app,
    `unmergeable-${Math.random().toString(36).slice(2, 7)}`,
  );
  s.db.update(project).set({ githubRepo: 'acme/cairn' }).where(eq(project.id, projectId)).run();
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Watch PR for merge',
    spec: 'Wake worker if PR cannot merge',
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
      status: 'warm_idle',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .update(todo)
    .set({ latestBuildId: workerId, phase: 'waiting_merge' })
    .where(eq(todo.id, todoId))
    .run();
  return { projectId, todoId, workerId };
}
function postMachine(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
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
    } else if (rec.type === 'oar.worker' && typeof rec.prompt === 'string') {
      sent.push({ sessionId: String(rec.sessionId ?? ''), text: rec.prompt });
    }
    return true;
  };
  return sent;
}
function prPayload(input: {
  number?: number;
  state?: 'open' | 'closed';
  merged?: boolean;
  headSha: string;
  mergeable?: boolean | null;
  mergeableState?: string | null;
  autoMerge?: Record<string, unknown> | null;
}) {
  return {
    number: input.number ?? 9404,
    state: input.state ?? 'open',
    merged: input.merged ?? false,
    draft: false,
    title: 'Match Chrome omnibox parsing',
    body: '',
    html_url: `https://github.com/acme/cairn/pull/${input.number ?? 9404}`,
    mergeable: input.mergeable === undefined ? true : input.mergeable,
    mergeable_state: input.mergeableState === undefined ? 'clean' : input.mergeableState,
    auto_merge: input.autoMerge === undefined ? null : input.autoMerge,
    additions: 10,
    deletions: 2,
    head: { sha: input.headSha, ref: 'feat/omnibox' },
    base: { sha: '0000000000000000000000000000000000000000', ref: 'main' },
  };
}
function makeHarness(s: TestServer, githubFetch: FetchLike) {
  const watcher = createPrAutoFixWatcher(
    {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      convHub: s.convHub,
      box: s.secretBox,
      attachmentsDir: s.attachmentsDir,
      githubFetch,
      oarWorkers: () => oarWorkerDispatchOf(s.ctx),
    },
    { githubFetch },
  );
  const scheduler = createScheduler(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
    { tickMs: 60_000 },
  );
  return { watcher, scheduler };
}

describe('PR watch unmergeable wake (#9444)', () => {
  test('wakes prSubscription waiting on merged once per headSha on conflict, re-fires on new headSha, and still catches merge', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId);
    const sent = captureWorkerSends(s);
    const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 9404,
      repo: 'acme/cairn',
      events: ['merged', 'check_failed'],
      debounceMs: 0,
      note: 'Watch PR #9404 until merged',
    });
    expect(subRes.status).toBe(200);
    const created = (await subRes.json()) as { id: string };
    let currentPr = prPayload({
      headSha: 'aaaa1111aaaa1111',
      mergeable: false,
      mergeableState: 'dirty',
      autoMerge: null,
    });
    const { watcher, scheduler } = makeHarness(s, async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/check-runs')) {
        return jsonRes({
          check_runs: [{ id: 1, name: 'verify-core', status: 'completed', conclusion: 'success' }],
        });
      }
      if (url.includes('/pulls/9404')) return jsonRes(currentPr);
      return jsonRes({ message: 'not found' }, 404);
    });
    const t0 = Date.now() + 1_000;
    await watcher.sweep(t0);
    await scheduler.tick(t0 + 100);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.sessionId).toBe(workerId);
    expect(sent[0]?.text).toMatch(/merge conflicts? with main/i);
    expect(s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.enabled).toBe(
      true,
    );
    await watcher.sweep(t0 + 60_000);
    await scheduler.tick(t0 + 60_100);
    expect(sent).toHaveLength(1);
    currentPr = prPayload({
      headSha: 'bbbb2222bbbb2222',
      mergeable: false,
      mergeableState: 'unknown',
      autoMerge: null,
    });
    await watcher.sweep(t0 + 120_000);
    await scheduler.tick(t0 + 120_100);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toMatch(/merge conflicts? with main/i);
    currentPr = prPayload({
      state: 'closed',
      merged: true,
      headSha: 'cccc3333cccc3333',
      mergeable: null,
      mergeableState: 'unknown',
    });
    await watcher.sweep(t0 + 180_000);
    await scheduler.tick(t0 + 180_100);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.text).toContain('was merged');
    expect(s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.enabled).toBe(
      false,
    );
  });

  test('wakes once per headSha when PR leaves the merge queue and ignores new headSha without auto_merge', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId);
    const sent = captureWorkerSends(s);
    const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 9405,
      repo: 'acme/cairn',
      events: ['merged', 'check_failed'],
      debounceMs: 0,
    });
    expect(subRes.status).toBe(200);
    let currentPr = prPayload({
      number: 9405,
      headSha: 'dddd4444dddd4444',
      mergeable: true,
      mergeableState: 'clean',
      autoMerge: { merge_method: 'squash' },
    });
    const { watcher, scheduler } = makeHarness(s, async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/check-runs')) return jsonRes({ check_runs: [] });
      if (url.includes('/pulls/9405')) return jsonRes(currentPr);
      return jsonRes({ message: 'not found' }, 404);
    });
    const t0 = Date.now() + 1_000;
    await watcher.sweep(t0);
    await scheduler.tick(t0 + 100);
    expect(sent).toHaveLength(0);
    currentPr = prPayload({
      number: 9405,
      headSha: 'dddd4444dddd4444',
      mergeable: true,
      mergeableState: 'clean',
      autoMerge: null,
    });
    await watcher.sweep(t0 + 60_000);
    await scheduler.tick(t0 + 60_100);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/merge queue|auto-merge/i);
    await watcher.sweep(t0 + 120_000);
    await scheduler.tick(t0 + 120_100);
    expect(sent).toHaveLength(1);
    currentPr = prPayload({
      number: 9405,
      headSha: 'eeee5555eeee5555',
      mergeable: true,
      mergeableState: 'clean',
      autoMerge: null,
    });
    await watcher.sweep(t0 + 180_000);
    await scheduler.tick(t0 + 180_100);
    expect(sent).toHaveLength(1);
  });

  test('wakes merge-only watch(kind="pr") with conflict reason while keeping watch enabled until merge', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId);
    const sent = captureWorkerSends(s);
    const subRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 9406,
      repo: 'acme/cairn',
      note: 'PR 9406 landed!',
    });
    expect(subRes.status).toBe(200);
    const created = (await subRes.json()) as { id: string };
    let currentPr = prPayload({
      number: 9406,
      headSha: 'ffff6666ffff6666',
      mergeable: false,
      mergeableState: 'dirty',
      autoMerge: null,
    });
    const { watcher, scheduler } = makeHarness(s, async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/pulls/9406')) return jsonRes(currentPr);
      return jsonRes({ message: 'not found' }, 404);
    });
    const t0 = Date.now() + 1_000;
    await watcher.sweep(t0);
    await scheduler.tick(t0 + 100);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/merge conflicts? with main/i);
    expect(sent[0]?.text).not.toContain('PR 9406 landed!');
    expect(s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.enabled).toBe(
      true,
    );
    await watcher.sweep(t0 + 60_000);
    await scheduler.tick(t0 + 60_100);
    expect(sent).toHaveLength(1);
    currentPr = prPayload({
      number: 9406,
      state: 'closed',
      merged: true,
      headSha: '9999777799997777',
    });
    await watcher.sweep(t0 + 120_000);
    await scheduler.tick(t0 + 120_100);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain('PR 9406 landed!');
    expect(s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.enabled).toBe(
      false,
    );
  });

  test('does not wake subscriptions without merged, or blocked/unknown PRs without conflict or auto-merge drop', async () => {
    const { s, machineId, token } = boot();
    const { workerId: nonMergeWorker } = await setupWorkerTask(s, machineId);
    const { workerId: blockedWorker } = await setupWorkerTask(s, machineId);
    const sent = captureWorkerSends(s);
    await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: nonMergeWorker,
      runEpoch: 1,
      prNumber: 9407,
      repo: 'acme/cairn',
      events: ['check_failed'],
      debounceMs: 0,
    });
    await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'pr',
      sessionId: blockedWorker,
      runEpoch: 1,
      prNumber: 9408,
      repo: 'acme/cairn',
      events: ['merged', 'check_failed'],
      debounceMs: 0,
    });
    const { watcher, scheduler } = makeHarness(s, async (input) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.includes('/check-runs')) return jsonRes({ check_runs: [] });
      if (url.includes('/pulls/9407')) {
        return jsonRes(
          prPayload({
            number: 9407,
            headSha: '1234567812345678',
            mergeable: false,
            mergeableState: 'dirty',
          }),
        );
      }
      if (url.includes('/pulls/9408')) {
        return jsonRes(
          prPayload({
            number: 9408,
            headSha: '8765432187654321',
            mergeable: null,
            mergeableState: 'blocked',
            autoMerge: null,
          }),
        );
      }
      return jsonRes({ message: 'not found' }, 404);
    });
    const t0 = Date.now() + 1_000;
    await watcher.sweep(t0);
    await scheduler.tick(t0 + 100);
    expect(sent).toHaveLength(0);
  });
});
