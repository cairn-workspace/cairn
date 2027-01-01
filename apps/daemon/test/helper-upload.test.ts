import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Runtime } from '@botiverse/oar';
import { type ScriptedTurn, scriptedRuntime } from '@botiverse/oar/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { HelperCrewManager } from '../src/engine/oar/helper-crew.js';
import {
  backfillHelperSpools,
  createHelperSpoolStore,
  type HelperUpload,
  registerHelperWithServer,
  uploadHelperSession,
  waitForHelperSlotOnServer,
} from '../src/engine/oar/helper-upload.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class Rejected extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`${status} ${code ?? ''}`);
  }
}

interface Post {
  path: string;
  body: Record<string, unknown>;
}

function createServer() {
  const posts: Post[] = [];
  const server = {
    posts,
    refuse: undefined as ((post: Post) => Error | undefined) | undefined,
    async post<T>(route: string, body: unknown): Promise<T> {
      const post = { path: route, body: body as Record<string, unknown> };
      const error = server.refuse?.(post);
      if (error) throw error;
      posts.push(post);
      return { session: { id: 'hs_1' } } as T;
    },
    registrations: () => posts.filter((post) => post.path.endsWith('/helpers')),
    statuses: () =>
      posts.filter((post) => post.path.endsWith('/status')).map((post) => post.body.status),
    records: () =>
      posts
        .filter((post) => post.path.endsWith('/append'))
        .flatMap(
          (post) => post.body.records as Array<{ oarSeq: number; kind: string; payload: object }>,
        ),
  };
  return server;
}

function startCrew(server: ReturnType<typeof createServer>, turn: (turn: ScriptedTurn) => unknown) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'cairn-helper-upload-'));
  dirs.push(cwd);
  const runtime: Runtime = scriptedRuntime({
    id: 'codex',
    turn: async (scripted) => {
      await turn(scripted);
    },
  });
  const uploads: HelperUpload[] = [];
  const crew = new HelperCrewManager({
    parentSessionId: 'worker-1',
    parentCwd: cwd,
    subagentsOptions: { cwd, runtimes: { get: () => runtime } },
    uploadHelper: (helper) => {
      const upload = uploadHelperSession({
        transport: server,
        parentSessionId: 'worker-1',
        parentRunEpoch: 3,
        helperKey: 'key-1',
        runtime: helper.runtime,
        workspaceMode: 'shared',
        session: helper.session,
        onClosedByServer: helper.stop,
        sleep: () => new Promise((resolve) => setImmediate(resolve)),
      });
      uploads.push(upload);
      return upload;
    },
  });
  const call = () =>
    crew.callHelper({
      runtime: 'codex',
      task: 'look around',
      name: 'scout',
      workspaceMode: 'shared',
    });
  return { crew, call, settled: () => Promise.all(uploads.map((upload) => upload.settled())) };
}

const untilAborted = (turn: ScriptedTurn) =>
  new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => resolve()));

describe('a helper is uploaded as a session of its own', () => {
  test('its task, steps and reply reach the server in order, once, with each state', async () => {
    const server = createServer();
    const { crew, call, settled } = startCrew(server, async (turn) => {
      await turn.tool('Read', 'README.md', () => 'hello');
      turn.say(`answer to ${turn.input.slice(-5)}`);
    });
    expect((await call()).ok).toBe(true);
    await crew.waitHelpers(['scout'], 5_000);
    await vi.waitFor(() => expect(server.statuses()).toEqual(['warm_idle']));
    await crew.sendHelper('scout', 'again');
    await vi.waitFor(() => expect(server.statuses()).toEqual(['warm_idle', 'active', 'warm_idle']));
    await crew.closeAll();
    await settled();

    expect(server.registrations()).toEqual([
      {
        path: '/api/machine/oar/sessions/worker-1/helpers',
        body: {
          parentRunEpoch: 3,
          helperKey: 'key-1',
          runtime: 'codex',
          runtimeSessionId: expect.any(String),
          workspaceMode: 'shared',
        },
      },
    ]);
    const records = server.records();
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(records.filter((record) => record.kind === 'user')).toHaveLength(2);
    expect(JSON.stringify(records)).toContain('look around');
    expect(JSON.stringify(records)).toContain('README.md');
    expect(server.statuses().at(-1)).toBe('completed');
  });

  test('a server that is away gets everything once it is back', async () => {
    const server = createServer();
    let failures = 4;
    server.refuse = () => (failures-- > 0 ? new Rejected(503) : undefined);
    const { crew, call, settled } = startCrew(server, (turn) => turn.say('done'));
    await call();
    await crew.waitHelpers(['scout'], 5_000);
    await crew.closeAll();
    await settled();
    expect(server.registrations()).toHaveLength(1);
    const records = server.records();
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(server.statuses()).toEqual(['warm_idle', 'completed']);
  });

  test('a failed turn, a dead runtime and a stop each end as what they were', async () => {
    for (const [turn, end] of [
      [
        () => {
          throw new Error('no luck');
        },
        'failed',
      ],
      [(scripted: ScriptedTurn) => scripted.exit(1), 'failed'],
      [untilAborted, 'interrupted'],
    ] as const) {
      const server = createServer();
      const { crew, call, settled } = startCrew(server, turn);
      await call();
      if (end === 'failed') await crew.waitHelpers(['scout'], 5_000);
      await crew.stopHelper('scout');
      await settled();
      expect(server.statuses().at(-1)).toBe(end);
    }
  });

  test('a helper the server closed is stopped here too', async () => {
    const server = createServer();
    server.refuse = ({ path: route }) =>
      route.endsWith('/append') ? new Rejected(409, 'session_closed') : undefined;
    const { crew, call } = startCrew(server, untilAborted);
    await call();
    await vi.waitFor(() => expect(crew.listHelpers()[0]?.state).toBe('stopped'));
  });

  test('a server without helper sessions leaves the helper working', async () => {
    const server = createServer();
    server.refuse = () => new Rejected(404);
    const { crew, call } = startCrew(server, (turn) => turn.say('still here'));
    await call();
    const result = await crew.waitHelpers(['scout'], 5_000);
    expect(result.reports[0]?.text).toBe('still here');
    expect(crew.listHelpers()[0]?.state).toBe('idle');
    await crew.closeAll();
  });

  test('queues helpers past 4 via server slots, waits by name until all 6 finish, and cancels queued on stop', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'cairn-helper-queue-'));
    dirs.push(cwd);
    const activeSlots = new Set<string>();
    const queuedSlots: string[] = [];
    const cancelledSlots = new Set<string>();
    const slotWaiters = new Set<() => void>();
    const wakeWaiters = () => {
      for (const w of [...slotWaiters]) w();
    };
    const MAX_SLOTS = 4;
    let seq = 0;

    const queueServer = {
      async post<T>(route: string, body: unknown): Promise<T> {
        const b = body as Record<string, unknown>;
        if (route.endsWith('/helpers')) {
          const id = `hs_${++seq}`;
          if (activeSlots.size < MAX_SLOTS) {
            activeSlots.add(id);
            return { session: { id, queuedAt: null } } as T;
          }
          queuedSlots.push(id);
          return { session: { id, queuedAt: Date.now() } } as T;
        }
        if (route.endsWith('/wait-slot')) {
          const id = route.split('/').at(-2)!;
          while (!activeSlots.has(id) && !cancelledSlots.has(id)) {
            await new Promise<void>((resolve) => {
              const fn = () => {
                slotWaiters.delete(fn);
                resolve();
              };
              slotWaiters.add(fn);
            });
          }
          return { status: cancelledSlots.has(id) ? 'cancelled' : 'admitted' } as T;
        }
        if (route.endsWith('/status')) {
          const id = b.sessionId as string;
          const st = b.status as string;
          if (['warm_idle', 'completed', 'failed', 'interrupted', 'needs_attention'].includes(st)) {
            activeSlots.delete(id);
            while (activeSlots.size < MAX_SLOTS && queuedSlots.length > 0) {
              const next = queuedSlots.shift()!;
              if (!cancelledSlots.has(next)) activeSlots.add(next);
            }
            wakeWaiters();
          }
        }
        return { session: { id: b.sessionId ?? 'hs_1' } } as T;
      },
    };

    const gates = new Map<string, () => void>();
    const startedTasks: string[] = [];
    const runtime: Runtime = scriptedRuntime({
      id: 'codex',
      turn: async (turn) => {
        const label = turn.input.slice(-7);
        startedTasks.push(label);
        await new Promise<void>((resolve) => {
          gates.set(label, resolve);
          turn.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        turn.say(`done:${label}`);
      },
    });

    const uploads: HelperUpload[] = [];
    const crew = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: cwd,
      subagentsOptions: { cwd, runtimes: { get: () => runtime } },
      registerHelper: (h) =>
        registerHelperWithServer(queueServer, {
          parentSessionId: 'worker-1',
          parentRunEpoch: 1,
          helperKey: `k-${seq + 1}`,
          runtime: h.runtime,
          workspaceMode: h.workspaceMode === 'worktree' ? 'own' : 'shared',
        }),
      waitHelperSlot: (id, signal) => waitForHelperSlotOnServer(queueServer, id, signal),
      uploadHelper: (h) => {
        const u = uploadHelperSession({
          transport: queueServer,
          parentSessionId: 'worker-1',
          parentRunEpoch: 1,
          helperKey: `u-${seq}`,
          runtime: h.runtime,
          workspaceMode: 'shared',
          session: h.session,
          sessionId: h.serverSessionId,
          onClosedByServer: h.stop,
          sleep: () => new Promise((resolve) => setImmediate(resolve)),
        });
        uploads.push(u);
        return u;
      },
    });

    const results = [];
    for (let i = 1; i <= 6; i++) {
      results.push(
        await crew.callHelper({
          runtime: 'codex',
          task: `job-00${i}`,
          name: `scout-${i}`,
          workspaceMode: 'shared',
        }),
      );
    }
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.slice(0, 4).map((r) => (r.ok ? r.state : ''))).toEqual([
      'running',
      'running',
      'running',
      'running',
    ]);
    expect(results.slice(4, 6).map((r) => (r.ok ? r.state : ''))).toEqual(['queued', 'queued']);

    const waitingAll = crew.waitHelpers(['scout-5', 'scout-6'], 5_000);
    await vi.waitFor(() => expect(gates.size).toBe(4));
    for (let i = 1; i <= 4; i++) gates.get(`job-00${i}`)?.();
    await vi.waitFor(() => expect(gates.has('job-005') && gates.has('job-006')).toBe(true));
    gates.get('job-005')?.();
    gates.get('job-006')?.();

    const waited = await waitingAll;
    expect(waited.timedOut).toBe(false);
    expect(waited.reports.map((r) => r.text)).toEqual(['done:job-005', 'done:job-006']);
    await crew.closeAll();
    await Promise.all(uploads.map((u) => u.settled()));

    const spawnedAfterStop: string[] = [];
    const runtime2: Runtime = scriptedRuntime({
      id: 'codex',
      turn: async (turn) => {
        spawnedAfterStop.push(turn.input);
        await untilAborted(turn);
      },
    });
    activeSlots.clear();
    queuedSlots.length = 0;
    cancelledSlots.clear();
    const crew2 = new HelperCrewManager({
      parentSessionId: 'worker-2',
      parentCwd: cwd,
      subagentsOptions: { cwd, runtimes: { get: () => runtime2 } },
      registerHelper: (h) =>
        registerHelperWithServer(queueServer, {
          parentSessionId: 'worker-2',
          parentRunEpoch: 1,
          helperKey: `s-${seq + 1}`,
          runtime: h.runtime,
          workspaceMode: 'shared',
        }),
      waitHelperSlot: (id, signal) => waitForHelperSlotOnServer(queueServer, id, signal),
    });
    for (let i = 1; i <= 6; i++) {
      await crew2.callHelper({
        runtime: 'codex',
        task: `stop-${i}`,
        name: `stop-${i}`,
        workspaceMode: 'shared',
      });
    }
    await vi.waitFor(() => expect(spawnedAfterStop).toHaveLength(4));
    for (const q of queuedSlots) cancelledSlots.add(q);
    wakeWaiters();
    await crew2.closeAll();
    expect(spawnedAfterStop).toHaveLength(4);
    expect(crew2.listHelpers().every((h) => h.state === 'stopped')).toBe(true);
  });

  test('spools unacked helper records to disk and backfills them after daemon restart without loss or duplicates', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'cairn-helper-spool-'));
    const cwd = mkdtempSync(path.join(tmpdir(), 'cairn-helper-spool-cwd-'));
    dirs.push(home, cwd);
    const spool = createHelperSpoolStore(home);

    const acceptedBySeq = new Map<number, { oarSeq: number; kind: string; payload: object }>();
    let allowAppends = false;
    let firstBatchSent = false;
    const server = {
      async post<T>(route: string, body: unknown): Promise<T> {
        const b = body as Record<string, unknown>;
        if (route.endsWith('/append')) {
          const recs = b.records as Array<{ oarSeq: number; kind: string; payload: object }>;
          if (!allowAppends) {
            if (!firstBatchSent && recs.length > 0) {
              firstBatchSent = true;
              acceptedBySeq.set(recs[0]!.oarSeq, recs[0]!);
            }
            throw new Rejected(503);
          }
          for (const rec of recs) {
            if (!acceptedBySeq.has(rec.oarSeq)) acceptedBySeq.set(rec.oarSeq, rec);
          }
          return {
            sessionId: b.sessionId,
            runEpoch: b.runEpoch,
            accepted: recs.length,
            duplicates: 0,
            lastGlobalSeq: acceptedBySeq.size,
          } as T;
        }
        return { session: { id: 'hs_spool_1' } } as T;
      },
    };

    const runtime: Runtime = scriptedRuntime({
      id: 'codex',
      turn: async (turn) => {
        await turn.tool('Read', 'a.txt', () => 'alpha');
        turn.say('backfill-answer');
      },
    });
    const crew = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: cwd,
      subagentsOptions: { cwd, runtimes: { get: () => runtime } },
      uploadHelper: (helper) =>
        uploadHelperSession({
          transport: server,
          parentSessionId: 'worker-1',
          parentRunEpoch: 7,
          helperKey: 'spool-key',
          runtime: helper.runtime,
          workspaceMode: 'shared',
          session: helper.session,
          sessionId: 'hs_spool_1',
          spool,
          onClosedByServer: helper.stop,
          sleep: () => new Promise((resolve) => setTimeout(resolve, 20)),
        }),
    });

    await crew.callHelper({
      runtime: 'codex',
      task: 'check spool',
      name: 'scout',
      workspaceMode: 'shared',
    });
    await crew.waitHelpers(['scout'], 5_000);
    await vi.waitFor(() => expect(spool.listPending().length).toBe(1));
    const spooledCount = spool.listPending()[0]!.records.length;
    expect(spooledCount).toBeGreaterThanOrEqual(2);

    const restartedSpool = createHelperSpoolStore(home);
    allowAppends = true;
    const backfilled = await backfillHelperSpools({
      store: restartedSpool,
      transport: server,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    });
    expect(backfilled).toBe(1);
    expect(restartedSpool.listPending()).toEqual([]);

    const ordered = [...acceptedBySeq.values()].sort((a, b) => a.oarSeq - b.oarSeq);
    expect(ordered.map((r) => r.oarSeq)).toEqual(ordered.map((_, idx) => idx));
    expect(JSON.stringify(ordered)).toContain('backfill-answer');
    await crew.closeAll();
  });

  test('a helper the server closed leaves nothing on disk to send after a restart', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'cairn-helper-spool-'));
    dirs.push(home);
    const spool = createHelperSpoolStore(home);
    const server = createServer();
    server.refuse = (post) =>
      post.path.endsWith('/append') ? new Rejected(409, 'session_closed') : undefined;
    const runtime = scriptedRuntime({ id: 'codex', turn: (turn) => void turn.say('late') });
    const crew = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: home,
      subagentsOptions: { cwd: home, runtimes: { get: () => runtime } },
      uploadHelper: (helper) =>
        uploadHelperSession({
          transport: server,
          parentSessionId: 'worker-1',
          parentRunEpoch: 1,
          helperKey: 'closed-key',
          runtime: helper.runtime,
          workspaceMode: 'shared',
          session: helper.session,
          sessionId: 'hs_closed',
          spool,
          onClosedByServer: () => {},
        }),
    });
    await crew.callHelper({
      runtime: 'codex',
      task: 'look around',
      name: 'scout',
      workspaceMode: 'shared',
    });
    await crew.waitHelpers(['scout'], 5_000);
    await crew.closeAll();
    expect(spool.listPending()).toEqual([]);
  });

  test('reports terminal status on pre-upload spawn failure, queued stop, and mid-turn runtime exit', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'cairn-helper-leak-'));
    dirs.push(cwd);
    const reported: Array<{ sessionId: string; status: string }> = [];
    const reportHelperStatus = (sessionId: string, status: 'failed' | 'interrupted') => {
      reported.push({ sessionId, status });
    };

    const refusingCrew = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: cwd,
      registerHelper: async () => ({ sessionId: 'hs_refused', queued: false }),
      reportHelperStatus,
      createSubagents: () => ({
        spawn: async () => ({ kind: 'refused', code: 'spawn_denied', reason: 'denied' }),
        get: () => undefined,
        list: () => [],
        onReport: () => () => {},
        close: async () => {},
      }),
    });
    const refused = await refusingCrew.callHelper({
      runtime: 'codex',
      task: 'fail spawn',
      name: 'refused',
    });
    expect(refused.ok).toBe(false);
    expect(reported).toContainEqual({ sessionId: 'hs_refused', status: 'failed' });

    const queuedCrew = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: cwd,
      registerHelper: async () => ({ sessionId: 'hs_queued', queued: true }),
      waitHelperSlot: (_id, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
        }),
      reportHelperStatus,
    });
    const queuedRes = await queuedCrew.callHelper({
      runtime: 'codex',
      task: 'wait in queue',
      name: 'queued-1',
    });
    expect(queuedRes.ok).toBe(true);
    await queuedCrew.stopHelper('queued-1');
    expect(reported).toContainEqual({ sessionId: 'hs_queued', status: 'interrupted' });
    await queuedCrew.closeAll();

    const crashServer = createServer();
    const {
      crew: crashCrew,
      call: crashCall,
      settled: crashSettled,
    } = startCrew(crashServer, (scripted) => scripted.exit(1));
    await crashCall();
    await crashCrew.waitHelpers(['scout'], 5_000);
    await vi.waitFor(() => expect(crashServer.statuses()).toEqual(['needs_attention']));
    await crashCrew.closeAll();
    await crashSettled();
    expect(crashServer.statuses()).toEqual(['needs_attention', 'failed']);
  });
});
