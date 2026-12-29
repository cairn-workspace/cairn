import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  newChiefThreadId,
  type OarSessionStatus,
  oarSessionListResponseSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fsProbe = vi.hoisted(() => ({
  reads: [] as string[],
  reset() {
    this.reads.length = 0;
  },
  metaReads(sessionId?: string): number {
    return this.reads.filter((p) =>
      sessionId === undefined ? p.endsWith('.meta.json') : p.endsWith(`/${sessionId}.meta.json`),
    ).length;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((
      path: Parameters<typeof actual.readFileSync>[0],
      options?: Parameters<typeof actual.readFileSync>[1],
    ) => {
      if (typeof path === 'string' || path instanceof URL) {
        fsProbe.reads.push(String(path));
      }
      return actual.readFileSync(path, options as never);
    }) as typeof actual.readFileSync,
  };
});

import {
  chief as chiefTable,
  chiefThread,
  project as projectTable,
  provider as providerTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newUuidv7 } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { buildBootstrapPayload } from '../src/services/system/bootstrap.js';
import { toTodoRecords } from '../src/services/tasks/todo-read.js';
import { bootServer, insertMachine, req } from './helpers.js';

const OWNER_TOKEN = 'owner-token-hot-path-perf';
const disposables: Array<() => void> = [];

beforeEach(() => {
  fsProbe.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function insertWorkerTodoWithMeta(
  s: ReturnType<typeof bootServer>,
  opts: {
    id: string;
    sessionId: string;
    phase: 'building' | 'done' | 'failed';
    sessionStatus: OarSessionStatus;
    archivedAt: number | null;
    model: string;
    machineId: string;
  },
) {
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id: opts.sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      machineId: opts.machineId,
      status: opts.sessionStatus,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now,
      updatedAt: now,
      closedAt: opts.sessionStatus === 'active' || opts.sessionStatus === 'opening' ? null : now,
    })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: opts.id,
      teamId: s.team.id,
      title: `Task ${opts.id}`,
      spec: 'Do work',
      phase: opts.phase,
      phaseAt: now,
      archivedAt: opts.archivedAt,
      seqNum: Number.parseInt(opts.id.replace(/\D/g, ''), 10) || 1,
      orderIndex: 0,
      latestBuildId: opts.sessionId,
      createdBy: s.user.id,
      v: 1,
    })
    .run();
  const streamsDir = join(s.homeDir, 'streams');
  mkdirSync(streamsDir, { recursive: true });
  const metaPath = join(streamsDir, `${opts.sessionId}.meta.json`);
  writeFileSync(
    metaPath,
    JSON.stringify({
      model: opts.model,
      accountId: 'acct-1',
      serviceTier: 'fast',
      ...(opts.sessionStatus === 'opening' ? { preparing: { step: 'worktree', since: now } } : {}),
    }),
  );
  return metaPath;
}

describe('server hot-path performance contracts (#8106)', () => {
  test('toTodoRecords caches .meta.json across repeated reads, refreshes on change, and skips archived terminal reads', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mac-perf' });
    const now = Date.now();

    const activeMetaPath = insertWorkerTodoWithMeta(s, {
      id: 'todo-1',
      sessionId: 'sess-active-1',
      phase: 'building',
      sessionStatus: 'opening',
      archivedAt: null,
      model: 'gpt-5.4',
      machineId,
    });
    insertWorkerTodoWithMeta(s, {
      id: 'todo-2',
      sessionId: 'sess-done-2',
      phase: 'done',
      sessionStatus: 'completed',
      archivedAt: null,
      model: 'gpt-5.3',
      machineId,
    });
    for (let i = 3; i <= 7; i += 1) {
      insertWorkerTodoWithMeta(s, {
        id: `todo-${i}`,
        sessionId: `sess-archived-${i}`,
        phase: 'done',
        sessionStatus: 'completed',
        archivedAt: now - 10_000,
        model: `gpt-archived-${i}`,
        machineId,
      });
    }

    const rows = s.db.select().from(todoTable).all();
    const deps = { db: s.db, homeDir: s.homeDir };

    fsProbe.reset();
    const first = toTodoRecords(deps, rows, now);
    expect(first.find((t) => t.id === 'todo-1')?.execution).toMatchObject({
      modelId: 'gpt-5.4',
      preparing: { step: 'worktree' },
    });
    expect(first.find((t) => t.id === 'todo-2')?.execution?.modelId).toBe('gpt-5.3');
    // Archived terminal todos must not trigger sync .meta.json reads on cold load.
    expect(fsProbe.metaReads('sess-archived-3')).toBe(0);
    expect(fsProbe.metaReads('sess-archived-7')).toBe(0);
    expect(fsProbe.metaReads()).toBe(2);

    // Warm read with unchanged files must perform 0 readFileSync calls for .meta.json.
    fsProbe.reset();
    const second = toTodoRecords(deps, rows, now + 1000);
    expect(second.find((t) => t.id === 'todo-1')?.execution?.modelId).toBe('gpt-5.4');
    expect(second.find((t) => t.id === 'todo-2')?.execution?.modelId).toBe('gpt-5.3');
    expect(fsProbe.metaReads()).toBe(0);

    // Mutating .meta.json on disk invalidates via stat fingerprint and reflects the new model.
    writeFileSync(
      activeMetaPath,
      JSON.stringify({ model: 'gpt-5.4-updated', preparing: { step: 'dependencies', since: now } }),
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(activeMetaPath, future, future);
    fsProbe.reset();
    const third = toTodoRecords(deps, rows, now + 2000);
    expect(third.find((t) => t.id === 'todo-1')?.execution).toMatchObject({
      modelId: 'gpt-5.4-updated',
      preparing: { step: 'dependencies' },
    });
    expect(fsProbe.metaReads('sess-active-1')).toBe(1);
    expect(fsProbe.metaReads('sess-done-2')).toBe(0);
  });

  test('GET /api/oar/sessions filters by parentSessionId & parentChiefThreadId and reads each .meta.json once (cached on repeat)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mac-perf' });
    const store = oarStreamStoreOf(s.ctx);
    const now = Date.now();

    const coordA1 = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'codex',
    });
    const coordA2 = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'codex',
    });
    const coordB1 = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'codex',
    });
    s.db
      .update(sessionTable)
      .set({ parentChiefThreadId: 'chief-thread-A', status: 'active' })
      .where(eq(sessionTable.id, coordA1.id))
      .run();
    s.db
      .update(sessionTable)
      .set({ parentChiefThreadId: 'chief-thread-A', status: 'completed' })
      .where(eq(sessionTable.id, coordA2.id))
      .run();
    s.db
      .update(sessionTable)
      .set({ parentChiefThreadId: 'chief-thread-B', status: 'active' })
      .where(eq(sessionTable.id, coordB1.id))
      .run();

    const workerParentA = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      machineId,
    });
    const workerParentB = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      machineId,
    });
    for (const [id, parentSessionId] of [
      ['helper-a1', workerParentA.id],
      ['helper-a2', workerParentA.id],
      ['helper-b1', workerParentB.id],
    ] as const) {
      s.db
        .insert(sessionTable)
        .values({
          id,
          teamId: s.team.id,
          kind: 'helper',
          runtime: 'codex',
          machineId,
          parentSessionId,
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      store.writeSessionMetadata(id, {
        accountId: `acct-${id}`,
        serviceTier: 'fast',
      });
    }

    // Parent chief thread filtering must happen server-side.
    const coordRes = await s.app.request(
      '/api/oar/sessions?kind=coordinator&parentChiefThreadId=chief-thread-A',
      { headers: ownerHeaders() },
    );
    expect(coordRes.status).toBe(200);
    const coordBody = oarSessionListResponseSchema.parse(await coordRes.json());
    expect(coordBody.sessions.map((item) => item.id).sort()).toEqual(
      [coordA1.id, coordA2.id].sort(),
    );

    // Parent worker session filtering + single readSessionMetadata call per row + metadata preserved.
    const readMetaSpy = vi.spyOn(OarStreamStore.prototype, 'readSessionMetadata');
    fsProbe.reset();
    const helperRes = await s.app.request(
      `/api/oar/sessions?kind=helper&parentSessionId=${workerParentA.id}`,
      { headers: ownerHeaders() },
    );
    expect(helperRes.status).toBe(200);
    const helperBody = oarSessionListResponseSchema.parse(await helperRes.json());
    expect(helperBody.sessions.map((item) => item.id).sort()).toEqual(['helper-a1', 'helper-a2']);
    expect(helperBody.sessions.find((item) => item.id === 'helper-a1')).toMatchObject({
      account: { vendor: 'codex', accountId: 'acct-helper-a1' },
      serviceTier: 'fast',
      fastMode: true,
    });
    // Must call readSessionMetadata once per returned session (not twice via withOarSessionAccount + withOarSessionMetadata).
    expect(readMetaSpy).toHaveBeenCalledTimes(2);

    // Repeat request must hit the in-memory metadata cache (0 disk readFileSync calls).
    fsProbe.reset();
    const helperRes2 = await s.app.request(
      `/api/oar/sessions?kind=helper&parentSessionId=${workerParentA.id}`,
      { headers: ownerHeaders() },
    );
    expect(helperRes2.status).toBe(200);
    expect(fsProbe.metaReads()).toBe(0);

    // Writing updated metadata immediately invalidates cache even within the same millisecond.
    store.writeSessionMetadata('helper-a1', {
      accountId: 'acct-helper-a1-next',
      serviceTier: 'default',
    });
    const helperRes3 = await s.app.request(
      `/api/oar/sessions?kind=helper&parentSessionId=${workerParentA.id}`,
      { headers: ownerHeaders() },
    );
    expect(helperRes3.status).toBe(200);
    const helperBody3 = oarSessionListResponseSchema.parse(await helperRes3.json());
    expect(helperBody3.sessions.find((item) => item.id === 'helper-a1')).toMatchObject({
      account: { vendor: 'codex', accountId: 'acct-helper-a1-next' },
      serviceTier: 'default',
      fastMode: false,
    });
  });

  test('buildBootstrapPayload computes chief + coordinatorChief without running getChiefEnvelope twice and keeps exact parity', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const now = Date.now();

    s.db
      .insert(providerTable)
      .values({
        id: 'prov-relay',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'relay',
        label: 'Relay',
        baseUrl: 'https://relay.example.test/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-custom', name: 'GPT Custom' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const chiefRow = ensureChief(s.svc, s.team.id);
    const coordThreadId = newChiefThreadId(newUuidv7());
    s.db
      .insert(chiefThread)
      .values({
        id: coordThreadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Coordinator',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-coord-1',
        sessionOpenedAt: now,
        activeRun: null,
      })
      .run();
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-parity',
        teamId: s.team.id,
        name: 'Parity',
      })
      .run();
    const projectThreadId = newChiefThreadId(newUuidv7());
    s.db
      .insert(chiefThread)
      .values({
        id: projectThreadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: 'proj-parity',
        title: 'Project',
        createdAt: now + 10,
        updatedAt: now + 10,
        sessionId: 'sess-proj-1',
        sessionOpenedAt: now + 10,
        activeRun: null,
      })
      .run();

    // Add a watched todo so refreshWatches executes SQL per watch if called twice.
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-watched-1',
        teamId: s.team.id,
        projectId: 'proj-parity',
        title: 'Watched task',
        spec: '',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        orderIndex: 0,
        createdBy: s.user.id,
        v: 1,
      })
      .run();
    s.db
      .update(chiefTable)
      .set({
        watches: [
          {
            todoId: 'todo-watched-1',
            projectId: 'proj-parity',
            seqNum: 1,
            title: 'Watched task',
            projectName: 'Parity',
            phase: 'building',
            createdAt: now,
            threadId: coordThreadId,
            threadTitle: 'Coordinator',
            reason: 'tracking',
          },
        ],
      })
      .where(eq(chiefTable.id, chiefRow.id))
      .run();

    const put = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${coordThreadId}/model`,
      {
        model: { provider: 'relay', modelId: 'gpt-custom', thinkingLevel: null },
      },
    );
    expect(put.status).toBe(200);

    // Count SQL queries issued for chiefOrchestration (coordinator_input join chief_thread).
    const sqliteClient = (s.db as unknown as { $client: { prepare: (sql: string) => unknown } })
      .$client;
    let orchestrationQueries = 0;
    const origPrepare = sqliteClient.prepare.bind(sqliteClient);
    sqliteClient.prepare = ((sqlText: string) => {
      if (
        sqlText.includes('from "coordinator_input"') &&
        sqlText.includes('inner join "chief_thread"')
      ) {
        orchestrationQueries += 1;
      }
      return origPrepare(sqlText);
    }) as typeof sqliteClient.prepare;

    const payload = await buildBootstrapPayload(s.ctx, {
      teamId: s.team.id,
      origin: 'http://localhost',
      mode: 'full',
    });
    sqliteClient.prepare = origPrepare;

    // chiefOrchestration inside getChiefEnvelope must run once, not twice.
    expect(orchestrationQueries).toBe(1);

    // Exact semantic parity against dedicated GET /api/teams/:id/chief endpoints.
    const directTeamChief = await (await s.app.request(`/api/teams/${s.team.id}/chief`)).json();
    const directCoordChief = await (
      await s.app.request(`/api/teams/${s.team.id}/chief?threadId=${coordThreadId}`)
    ).json();
    expect(payload.chief).toEqual(directTeamChief);
    expect(payload.coordinatorChief?.threadId).toBe(coordThreadId);
    expect(payload.coordinatorChief?.chief).toEqual(directCoordChief);
  });
});
