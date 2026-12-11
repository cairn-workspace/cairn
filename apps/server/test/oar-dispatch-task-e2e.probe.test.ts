import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MachineOarSessionStatusBody, StreamRecordInput } from '@cairn/shared';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MachineClient } from '../../daemon/src/machine-client.js';
import { createBotiverseAntigravityClient } from '../../daemon/src/runtime/oar/worker-adapter.js';
import {
  type OarWorkerMachineStreamHandle,
  startOarWorkerMachineStream,
} from '../../daemon/src/runtime/oar/worker-stream.js';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { ensureChief } from '../src/services/chief-store.js';
import type { ChiefToolCtx, ChiefToolDeps } from '../src/services/chief-tools.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { bootServer, insertMachine, issueApiKey, type TestServer } from './helpers.js';

// Opt-in only: the live probe runs the real agy CLI (consumes quota, needs local
// auth). The default suite collects it but never invokes the runtime.
const REAL_AGY = process.env.CAIRN_REAL_AGY === '1';
const OWNER_TOKEN = 'owner-token-dispatch-e2e';
const THREAD_ID = 'chief-thread-dispatch-e2e';
const PROBE_TIMEOUT_MS = 180_000;

interface DispatchedTask {
  id: string;
  phase: string;
  latestBuildId: string;
  oarSessionId: string;
  workerSessionId: string;
  machineId: string;
  link: string;
}

function toolDeps(s: TestServer): ChiefToolDeps {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    convHub: s.convHub,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
  };
}

function toolCtx(s: TestServer): ChiefToolCtx {
  return {
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: 'chief-dispatch-e2e',
    threadId: THREAD_ID,
    chiefAgentId: null,
    conversationId: THREAD_ID,
  };
}

async function dispatchTask(
  s: TestServer,
  params: Record<string, unknown>,
): Promise<DispatchedTask> {
  const text = await executeChiefTool(toolDeps(s), toolCtx(s), 'dispatch_task', params);
  return JSON.parse(text) as DispatchedTask;
}

/** The watching Coordinator thread the settle wake and the thread report land on. */
function seedCoordinatorThread(s: TestServer): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: THREAD_ID,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function wakePrompts(s: TestServer): string[] {
  return s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, THREAD_ID))
    .all()
    .map((row) => row.content);
}

function threadReports(s: TestServer): Array<Record<string, unknown>> {
  return s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, THREAD_ID))
    .all()
    .map((row) =>
      typeof row.content === 'string'
        ? (JSON.parse(row.content) as Record<string, unknown>)
        : (row.content as Record<string, unknown>),
    );
}

async function todoViaApi(s: TestServer, todoId: string): Promise<Record<string, unknown>> {
  const res = await s.app.request(`/api/todos/${todoId}`, {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  expect(res.status, `GET /api/todos/${todoId} -> ${res.status}`).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function waitForCondition(
  label: string,
  timeoutMs: number,
  stateDescription: () => string | Promise<string>,
  predicate: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `${label} not observed within ${timeoutMs}ms; observed: ${await stateDescription()}`,
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
}

/** Live processes whose working directory is exactly `directory` (orphans hold the scratch dir). */
function countProcessesWithCwd(directory: string): number {
  let count = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, '');
      if (cwd === directory) count += 1;
    } catch {
      // The process exited or is not ours; it cannot hold the scratch dir.
    }
  }
  return count;
}

/** Live processes whose argv still references `text` (a lingering bridge socket path, for example). */
function countProcessesWithCmdlineContaining(text: string): number {
  let count = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').includes(text)) count += 1;
    } catch {
      // The process exited or is not ours.
    }
  }
  return count;
}

function recordKindCounts(records: readonly StreamRecordInput[]): Record<string, number> {
  return records.reduce<Record<string, number>>((counts, record) => {
    counts[record.kind] = (counts[record.kind] ?? 0) + 1;
    return counts;
  }, {});
}

describe('dispatch_task end-to-end probe', () => {
  test('dispatch_task -> In progress -> Runner append/status -> Done with wake and thread report', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    seedCoordinatorThread(s);
    const machineId = insertMachine(s, { name: 'dispatch-e2e-runner' });
    const token = machineToken(s, machineId);

    // The test double for a live Runner: machineHub treats a subscriber as a
    // connected machine, and the captured events are what the SSE stream carries.
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });

    const dispatched = await dispatchTask(s, {
      title: 'Inspect machine environment',
      prompt: 'Check host platform cleanly.',
      status: 'todo',
      machineId,
    });

    expect(dispatched).toMatchObject({
      phase: 'running',
      machineId,
      latestBuildId: expect.any(String),
      oarSessionId: expect.any(String),
      workerSessionId: expect.any(String),
    });
    expect(dispatched.id).toEqual(expect.any(String));
    expect(dispatched.link).toContain(`todo:${dispatched.id}`);
    expect(dispatched.oarSessionId).toBe(dispatched.workerSessionId);
    expect(dispatched.latestBuildId).toBe(dispatched.oarSessionId);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'oar.worker',
      sessionId: dispatched.workerSessionId,
      runtime: 'antigravity',
      prompt: 'Check host platform cleanly.',
      runEpoch: 1,
    });

    const building = await todoViaApi(s, dispatched.id);
    expect(building).toMatchObject({
      id: dispatched.id,
      phase: 'building',
      oarSessionId: dispatched.oarSessionId,
      latestBuildId: dispatched.oarSessionId,
    });
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, dispatched.id)).all()[0]?.phase,
    ).toBe('building');

    const sessionPath = (suffix: string) =>
      `/api/machine/oar/sessions/${dispatched.workerSessionId}${suffix}`;
    const machineHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const records: StreamRecordInput[] = [
      {
        oarSeq: 0,
        at: 1,
        kind: 'assistant',
        payload: { text: 'Debian GNU/Linux 13 probe output' },
      },
      {
        oarSeq: 1,
        at: 2,
        kind: 'lifecycle',
        payload: { event: 'turn_ended', outcome: 'completed' },
      },
    ];

    const active = await s.app.request(sessionPath('/status'), {
      method: 'POST',
      headers: machineHeaders,
      body: JSON.stringify({
        sessionId: dispatched.workerSessionId,
        status: 'active',
        runEpoch: 1,
        runtimeSessionId: 'agy-e2e-1',
      } satisfies MachineOarSessionStatusBody),
    });
    expect(active.status).toBe(200);

    const append = await s.app.request(sessionPath('/append'), {
      method: 'POST',
      headers: machineHeaders,
      body: JSON.stringify({ sessionId: dispatched.workerSessionId, runEpoch: 1, records }),
    });
    expect(append.status).toBe(200);
    expect(await append.json()).toMatchObject({
      sessionId: dispatched.workerSessionId,
      runEpoch: 1,
      accepted: 2,
    });

    const completed = await s.app.request(sessionPath('/status'), {
      method: 'POST',
      headers: machineHeaders,
      body: JSON.stringify({
        sessionId: dispatched.workerSessionId,
        status: 'completed',
        runEpoch: 1,
      } satisfies MachineOarSessionStatusBody),
    });
    expect(completed.status).toBe(200);

    const done = await todoViaApi(s, dispatched.id);
    expect(done).toMatchObject({
      id: dispatched.id,
      phase: 'done',
      oarSessionId: dispatched.oarSessionId,
      latestBuildId: dispatched.oarSessionId,
    });

    const wake = wakePrompts(s);
    expect(wake).toHaveLength(1);
    expect(wake[0]).toContain(`[Inspect machine environment](todo:${dispatched.id})`);
    expect(wake[0]).toContain('status=completed');
    expect(wake[0]).toContain('Debian GNU/Linux 13 probe output');

    const reports = threadReports(s).filter((content) => content.kind === 'thread-report');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      phase: 'done',
      todoId: dispatched.id,
      title: 'Inspect machine environment',
      buildId: dispatched.workerSessionId,
    });

    release();
  });

  test.skipIf(!REAL_AGY)(
    'real AGY runs a dispatched task end-to-end over real HTTP, SSE and machine auth, then leaves zero orphans',
    { timeout: PROBE_TIMEOUT_MS },
    async () => {
      const installation = await createBotiverseAntigravityClient().probeInstallation();
      expect(installation.kind, `installation probe returned ${JSON.stringify(installation)}`).toBe(
        'available',
      );
      if (installation.kind !== 'available') return;

      const scratch = makeTestTempDir('cairn-dispatch-e2e-agy-');
      let s: TestServer | undefined;
      let server: Server | undefined;
      let runner: OarWorkerMachineStreamHandle | undefined;
      const runnerStop = new AbortController();
      try {
        s = bootServer({ authToken: OWNER_TOKEN });
        seedCoordinatorThread(s);
        const honoServer = serve({ fetch: s.app.fetch, hostname: '127.0.0.1', port: 0 });
        server = honoServer as Server;
        await new Promise<void>((resolve) => {
          if (server?.listening) resolve();
          else server?.once('listening', () => resolve());
        });
        const { port } = server.address() as AddressInfo;
        const baseUrl = `http://127.0.0.1:${port}`;

        // Real enroll: a bootstrap API key over real HTTP mints the machine token.
        const apiKey = await issueApiKey(s);
        let machineBearer = '';
        const client = new MachineClient({
          serverUrl: baseUrl,
          getToken: () => machineBearer,
        });
        const enrolled = await client.enroll({
          apiKey,
          teamId: s.team.id,
          name: 'w20c-live-runner',
          cliVersion: '0.3.0',
        });
        machineBearer = enrolled.token;

        // Real Runner: the daemon stream client + dispatcher + worker adapter
        // over real /api/machine/stream SSE, posting back to the real
        // append/status routes with the enrolled machine token.
        let resolveHello: () => void = () => {};
        const helloPromise = new Promise<void>((resolve) => {
          resolveHello = resolve;
        });
        runner = startOarWorkerMachineStream({
          client,
          signal: runnerStop.signal,
          adapter: { retryBaseMs: 0, retryMaxMs: 0, sleep: async () => {} },
          initialBackoffMs: 0,
          maxBackoffMs: 0,
          onHello: () => {
            resolveHello();
          },
          log: () => {},
          onError: (error, sessionId) => {
            console.log(
              `oar worker ${sessionId} error: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        });
        void runner.done.catch(() => {});
        await helloPromise;

        const dispatched = await dispatchTask(s, {
          title: 'Real AGY E2E probe',
          prompt:
            'Reply with ONLY the exact token OAR_E2E_LIVE_OK and do not run tools or edit files.',
          cwd: scratch,
          machineId: enrolled.machineId,
        });
        expect(dispatched).toMatchObject({
          phase: 'running',
          machineId: enrolled.machineId,
          oarSessionId: dispatched.workerSessionId,
        });

        const fetchTodo = async (): Promise<Record<string, unknown>> => {
          const res = await fetch(`${baseUrl}/api/todos/${dispatched.id}`, {
            headers: { authorization: `Bearer ${OWNER_TOKEN}` },
          });
          if (res.status !== 200) {
            throw new Error(`GET /api/todos/${dispatched.id} -> ${res.status}`);
          }
          return (await res.json()) as Record<string, unknown>;
        };

        expect(await fetchTodo()).toMatchObject({
          phase: 'building',
          oarSessionId: dispatched.oarSessionId,
          latestBuildId: dispatched.oarSessionId,
        });

        await waitForCondition(
          'the real AGY run settling the task to done',
          150_000,
          async () => JSON.stringify(await fetchTodo()),
          async () => (await fetchTodo()).phase === 'done',
        );
        expect(await fetchTodo()).toMatchObject({
          phase: 'done',
          oarSessionId: dispatched.oarSessionId,
        });

        const recordsRes = await fetch(
          `${baseUrl}/api/oar/sessions/${dispatched.oarSessionId}/records?viewKind=worker&limit=1000`,
          { headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
        );
        expect(recordsRes.status, `records -> ${recordsRes.status}`).toBe(200);
        const recordsBody = (await recordsRes.json()) as { records: StreamRecordInput[] };
        const assistantText = recordsBody.records
          .filter((record) => record.kind === 'assistant')
          .map((record) => {
            const payload = record.payload as { text?: unknown } | undefined;
            return typeof payload?.text === 'string' ? payload.text : '';
          })
          .join('');
        expect(assistantText, 'the real assistant reply carries the probe token').toContain(
          'OAR_E2E_LIVE_OK',
        );

        const wake = wakePrompts(s);
        expect(wake).toHaveLength(1);
        expect(wake[0]).toContain(`[Real AGY E2E probe](todo:${dispatched.id})`);
        expect(wake[0]).toContain('status=completed');
        expect(wake[0]).toContain('OAR_E2E_LIVE_OK');

        const reports = threadReports(s).filter((content) => content.kind === 'thread-report');
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
          phase: 'done',
          todoId: dispatched.id,
          title: 'Real AGY E2E probe',
        });

        // Zero orphans: the disposed session leaves nothing holding the scratch dir.
        expect(countProcessesWithCwd(scratch), 'no process keeps the scratch cwd').toBe(0);
        expect(
          countProcessesWithCmdlineContaining(scratch),
          'no process still references the scratch dir',
        ).toBe(0);

        console.log(
          JSON.stringify({
            probe: 'dispatch-task-real-agy-e2e',
            result: 'completed',
            todoPhase: 'done',
            recordCount: recordsBody.records.length,
            recordKinds: recordKindCounts(recordsBody.records),
            assistantProbeTextSeen: assistantText.includes('OAR_E2E_LIVE_OK'),
            wakeEnqueued: wake.length === 1,
            threadReport: true,
            orphanProcesses: 0,
          }),
        );
      } finally {
        runnerStop.abort();
        await runner?.dispose().catch(() => {});
        server?.closeAllConnections();
        await new Promise<void>((resolve) => {
          if (server === undefined) resolve();
          else server.close(() => resolve());
        });
        s?.dispose();
        releaseTestTempDir(scratch);
      }
    },
  );
});
