import { appendFileSync, mkdirSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STREAM_RECORD_FORMAT_VERSION, type StreamFileRecord } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const jsonlProbe = vi.hoisted(() => ({
  openPaths: [] as string[],
  readPaths: [] as string[],
  fdToPath: new Map<number, string>(),
  reset() {
    this.openPaths.length = 0;
    this.readPaths.length = 0;
    this.fdToPath.clear();
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((
      path: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2],
    ) => {
      const fd = actual.openSync(path, flags, mode);
      const p = String(path);
      if (p.endsWith('.jsonl')) {
        jsonlProbe.openPaths.push(p);
        jsonlProbe.fdToPath.set(fd, p);
      }
      return fd;
    }) as typeof actual.openSync,
    readSync: ((
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offsetOrOpts?: number | Parameters<typeof actual.readSync>[2],
      length?: number,
      position?: import('node:fs').ReadPosition | null,
    ) => {
      const p = jsonlProbe.fdToPath.get(fd);
      if (p !== undefined) jsonlProbe.readPaths.push(p);
      if (typeof offsetOrOpts === 'object' && offsetOrOpts !== null) {
        return actual.readSync(fd, buffer, offsetOrOpts);
      }
      return actual.readSync(fd, buffer, offsetOrOpts ?? 0, length ?? 0, position ?? null);
    }) as typeof actual.readSync,
    closeSync: ((fd: number) => {
      jsonlProbe.fdToPath.delete(fd);
      return actual.closeSync(fd);
    }) as typeof actual.closeSync,
  };
});

import {
  build,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  machine,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { getChiefEnvelope } from '../src/services/coordinator/service.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  clearOarStreamTailCache,
  readCachedOarStreamTailSummary,
} from '../src/services/oar/oar-stream-tail-cache.js';
import { getModelRouting } from '../src/services/providers/model-routing.js';
import {
  createProvider,
  getModelSources,
  getProvidersEnvelope,
} from '../src/services/providers/providers.js';
import {
  OAR_QUOTA_CONTROL_KIND,
  OAR_QUOTA_CONTROL_PREFIX,
} from '../src/services/providers/quota-classifier.js';
import { upsertRoutingRule } from '../src/services/providers/routing-rules.js';
import {
  buildBootstrapPayload,
  listTeamMachines,
  listTeamProjects,
  readTeamRoutingSettings,
} from '../src/services/system/bootstrap.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { readOarStreamTail, toTodoRecords } from '../src/services/tasks/todo-read.js';
import { createTodo, listTodos } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, postProject, type TestServer } from './helpers.js';

function streamLine(
  sessionId: string,
  seq: number,
  at: number,
  kind: StreamFileRecord['kind'],
  payload: Record<string, unknown>,
): string {
  const record: StreamFileRecord = {
    v: STREAM_RECORD_FORMAT_VERSION,
    sessionId,
    runEpoch: 1,
    globalSeq: seq,
    oarSeq: seq - 1,
    at,
    kind,
    payload,
  };
  return `${JSON.stringify(record)}\n`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function seedWorkerSession(
  s: TestServer,
  id: string,
  opts: {
    machineId: string | null;
    status: typeof session.$inferInsert.status;
    updatedAt: number;
  },
): void {
  s.db
    .insert(session)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId: opts.machineId,
      status: opts.status,
      runEpoch: 1,
      nextGlobalSeq: 2,
      epochCursors: { '1': 0 },
      createdAt: opts.updatedAt - 1000,
      updatedAt: opts.updatedAt,
    })
    .run();
}

function seedChiefThread(s: TestServer, id: string): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id,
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
  return id;
}

describe('M2b F8: OAR tail cache, todo-read deduplication, archived skip, and bootstrap snapshots', () => {
  beforeEach(() => {
    clearOarStreamTailCache();
    jsonlProbe.reset();
  });

  test('OarStreamStore.append writes through to tail cache so immediate toTodoRecords reads 0 .jsonl bytes', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'Tail Write Through');
    const machineId = insertMachine(s, { name: 'runner-wt' });
    const streamsDir = join(s.homeDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId,
    });
    s.db.update(session).set({ status: 'active' }).where(eq(session.id, created.id)).run();

    const createdTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Active Stream Task',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: created.id })
      .where(eq(todo.id, createdTodo.id))
      .run();
    const row = s.db.select().from(todo).where(eq(todo.id, createdTodo.id)).get();
    expect(row).toBeDefined();

    const firstAt = Date.now() + 5_000;
    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [{ oarSeq: 0, at: firstAt, kind: 'assistant', payload: { text: 'working' } }],
    });

    jsonlProbe.reset();
    const firstPass = toTodoRecords(s.svc, [row!]);
    const secondPass = toTodoRecords(s.svc, [row!]);

    expect(jsonlProbe.openPaths).toEqual([]);
    expect(jsonlProbe.readPaths).toEqual([]);
    expect(firstPass[0]?.lastProgressAt).toBe(firstAt);
    expect(firstPass[0]?.waitingOn).toBeUndefined();
    expect(secondPass[0]?.lastProgressAt).toBe(firstAt);
    const statsAfterFirst = readCachedOarStreamTailSummary.stats();
    expect(statsAfterFirst.appendUpdates).toBeGreaterThanOrEqual(1);
    expect(statsAfterFirst.hits).toBeGreaterThanOrEqual(2);

    const retryAt = firstAt + 60_000;
    const secondAt = firstAt + 2_000;
    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 1,
          at: secondAt,
          kind: 'error',
          payload: { code: 'rate_limit', message: 'rate limit exceeded', resetsAt: retryAt },
        },
      ],
    });

    jsonlProbe.reset();
    const thirdPass = toTodoRecords(s.svc, [row!]);
    expect(jsonlProbe.openPaths).toEqual([]);
    expect(jsonlProbe.readPaths).toEqual([]);
    expect(thirdPass[0]?.lastProgressAt).toBe(secondAt);
    expect(thirdPass[0]?.waitingOn).toEqual({ on: 'quota', retryAt });
  });

  test('direct fs writes honor 20ms racily-clean guard, warm hits, append, truncate, and unlink', async () => {
    const s = bootServer();
    const streamsDir = join(s.homeDir, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    const sessionId = 'direct-fs-session-1';
    const filePath = join(streamsDir, `${sessionId}.jsonl`);

    writeFileSync(
      filePath,
      streamLine(sessionId, 1, 1000, 'error', { message: 'alpha-err-01' }),
      'utf8',
    );
    const first = readOarStreamTail({ homeDir: s.homeDir }, sessionId);
    expect(first).toHaveLength(1);
    expect((first[0]?.payload as { message?: string } | undefined)?.message).toBe('alpha-err-01');

    writeFileSync(
      filePath,
      streamLine(sessionId, 1, 2000, 'error', { message: 'bravo-err-02' }),
      'utf8',
    );
    const overwrittenSameSize = readOarStreamTail({ homeDir: s.homeDir }, sessionId);
    expect(overwrittenSameSize).toHaveLength(1);
    expect((overwrittenSameSize[0]?.payload as { message?: string } | undefined)?.message).toBe(
      'bravo-err-02',
    );
    expect(overwrittenSameSize[0]?.at).toBe(2000);

    await sleep(35);
    clearOarStreamTailCache();
    jsonlProbe.reset();

    const cold = readOarStreamTail({ homeDir: s.homeDir }, sessionId);
    expect(cold).toHaveLength(1);
    expect(jsonlProbe.openPaths).toEqual([filePath]);
    expect(jsonlProbe.readPaths.length).toBeGreaterThanOrEqual(1);
    expect(readCachedOarStreamTailSummary.stats().misses).toBe(1);

    jsonlProbe.reset();
    const warm = readOarStreamTail({ homeDir: s.homeDir }, sessionId);
    expect(warm).toEqual(cold);
    expect(jsonlProbe.openPaths).toEqual([]);
    expect(jsonlProbe.readPaths).toEqual([]);
    expect(readCachedOarStreamTailSummary.stats().hits).toBe(1);

    appendFileSync(
      filePath,
      streamLine(sessionId, 2, 3000, 'assistant', { text: 'appended' }),
      'utf8',
    );
    const afterAppend = readOarStreamTail({ homeDir: s.homeDir }, sessionId);
    expect(afterAppend).toHaveLength(2);
    expect(afterAppend[1]?.at).toBe(3000);

    truncateSync(filePath, 0);
    expect(readOarStreamTail({ homeDir: s.homeDir }, sessionId)).toEqual([]);

    writeFileSync(
      filePath,
      streamLine(sessionId, 1, 4000, 'assistant', { text: 'recreated' }),
      'utf8',
    );
    expect(readOarStreamTail({ homeDir: s.homeDir }, sessionId)).toHaveLength(1);

    unlinkSync(filePath);
    expect(readOarStreamTail({ homeDir: s.homeDir }, sessionId)).toEqual([]);
  });

  test('toTodoRecords batches worker sessions, machines, and quota waits and reads each active .jsonl at most once', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'Dedup Progress');
    const threadId = seedChiefThread(s, 'thread-quota-dedup');
    const onlineMachineId = insertMachine(s, { name: 'online-runner' });
    const offlineMachineId = insertMachine(s, { name: 'offline-runner' });
    s.db.update(machine).set({ online: false }).where(eq(machine.id, offlineMachineId)).run();
    const retiredMachineId = insertMachine(s, { name: 'retired-runner' });
    s.db
      .update(machine)
      .set({ online: false, retiredAt: Date.now() - 10_000 })
      .where(eq(machine.id, retiredMachineId))
      .run();

    const streamsDir = join(s.homeDir, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    const now = Date.now();
    const probeAt = now + 90_000;

    const specs: Array<{
      id: string;
      machineId: string;
      status: typeof session.$inferInsert.status;
      writeStream: boolean;
      quotaControl?: boolean;
    }> = [
      { id: 'sess-active-1', machineId: onlineMachineId, status: 'active', writeStream: true },
      { id: 'sess-opening-2', machineId: onlineMachineId, status: 'opening', writeStream: true },
      {
        id: 'sess-quota-3',
        machineId: onlineMachineId,
        status: 'rate_limited',
        writeStream: true,
        quotaControl: true,
      },
      {
        id: 'sess-offline-4',
        machineId: offlineMachineId,
        status: 'parked_offline',
        writeStream: true,
      },
      {
        id: 'sess-retired-5',
        machineId: retiredMachineId,
        status: 'active',
        writeStream: true,
      },
    ];

    const todoIds: string[] = [];
    for (const spec of specs) {
      seedWorkerSession(s, spec.id, {
        machineId: spec.machineId,
        status: spec.status,
        updatedAt: now - 500,
      });
      if (spec.writeStream) {
        writeFileSync(
          join(streamsDir, `${spec.id}.jsonl`),
          streamLine(spec.id, 1, now + 1_000, 'assistant', { text: `frame-${spec.id}` }),
          'utf8',
        );
      }
      if (spec.quotaControl) {
        s.db
          .insert(chiefMessage)
          .values({
            id: `${OAR_QUOTA_CONTROL_PREFIX}${spec.id}`,
            threadId,
            role: 'system',
            content: JSON.stringify({
              kind: OAR_QUOTA_CONTROL_KIND,
              state: 'waiting',
              quota: {
                kind: 'quota',
                providerId: 'claude-code',
                label: 'Claude',
                reason: 'limit reached',
                retryAfterMs: 90_000,
                firstSeenAt: now,
                lastAt: now,
                attempts: 1,
                probeAt,
              },
            }),
            createdAt: now,
          })
          .run();
      }
      const created = createTodo(s.svc, {
        teamId: s.team.id,
        projectId,
        title: `Task ${spec.id}`,
        spec: 'spec',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: spec.id })
        .where(eq(todo.id, created.id))
        .run();
      todoIds.push(created.id);
    }

    await sleep(35);
    clearOarStreamTailCache();
    jsonlProbe.reset();

    const rows = s.db.select().from(todo).all();
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    const records = toTodoRecords(s.svc, rows, now);
    const sqlCalls = prepareSpy.mock.calls.map(([sqlText]) => String(sqlText));
    prepareSpy.mockRestore();

    const sessionSelects = sqlCalls.filter((q) => /from\s+"?session"?\b/i.test(q));
    const quotaSelects = sqlCalls.filter(
      (q) => /from\s+"?chief_message"?\b/i.test(q) && !/json_extract/i.test(q),
    );
    const pendingCardSelects = sqlCalls.filter(
      (q) => /from\s+"?chief_message"?\b/i.test(q) && /json_extract/i.test(q),
    );
    expect(sessionSelects.length).toBeLessThanOrEqual(1);
    expect(quotaSelects.length).toBeLessThanOrEqual(1);
    expect(pendingCardSelects.length).toBeLessThanOrEqual(1);

    const opensPerFile = new Map<string, number>();
    for (const p of jsonlProbe.openPaths) {
      opensPerFile.set(p, (opensPerFile.get(p) ?? 0) + 1);
    }
    for (const count of opensPerFile.values()) {
      expect(count).toBeLessThanOrEqual(1);
    }
    expect(opensPerFile.get(join(streamsDir, 'sess-offline-4.jsonl')) ?? 0).toBe(0);

    const bySession = new Map(records.map((r) => [r.latestBuildId, r]));
    expect(bySession.get('sess-active-1')?.lastProgressAt).toBe(now + 1_000);
    expect(bySession.get('sess-quota-3')?.waitingOn).toEqual({ on: 'quota', retryAt: probeAt });
    expect(bySession.get('sess-quota-3')?.quotaWait?.probeAt).toBe(probeAt);
    expect(bySession.get('sess-retired-5')?.waitingOn).toEqual({
      on: 'machine',
      retryAt: null,
      waitingFor: { machineId: retiredMachineId, name: 'retired-runner' },
    });

    jsonlProbe.reset();
    const secondRecords = toTodoRecords(s.svc, rows, now);
    expect(secondRecords).toEqual(records);
    expect(jsonlProbe.openPaths).toEqual([]);
    expect(jsonlProbe.readPaths).toEqual([]);
  });

  test('archived failed and archived in-progress todos skip .jsonl disk reads while preserving SQLite build.errorMessage and active failed OAR errors', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'Archived Skip');
    const machineId = insertMachine(s, { name: 'runner-arch' });
    const streamsDir = join(s.homeDir, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    const now = Date.now();

    for (let i = 0; i < 10; i += 1) {
      const sid = `archived-failed-${i}`;
      seedWorkerSession(s, sid, { machineId, status: 'failed', updatedAt: now - 5_000 });
      writeFileSync(
        join(streamsDir, `${sid}.jsonl`),
        streamLine(sid, 1, now - 4_000, 'error', { message: `archived error ${i}` }),
        'utf8',
      );
      const t = createTodo(s.svc, {
        teamId: s.team.id,
        projectId,
        title: `Archived Failed ${i}`,
        spec: 'spec',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db
        .update(todo)
        .set({ phase: 'failed', latestBuildId: sid, archivedAt: now - 1_000 })
        .where(eq(todo.id, t.id))
        .run();
    }

    const archivedBuildingSid = 'archived-building-1';
    seedWorkerSession(s, archivedBuildingSid, {
      machineId,
      status: 'active',
      updatedAt: now - 3_000,
    });
    writeFileSync(
      join(streamsDir, `${archivedBuildingSid}.jsonl`),
      streamLine(archivedBuildingSid, 1, now - 2_000, 'assistant', { text: 'still going' }),
      'utf8',
    );
    const archivedBuildingTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Archived Building',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todo)
      .set({
        phase: 'building',
        latestBuildId: archivedBuildingSid,
        archivedAt: now - 1_000,
      })
      .where(eq(todo.id, archivedBuildingTodo.id))
      .run();

    const legacyTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Archived Legacy Build',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const legacyBuildId = 'legacy-build-failed-1';
    s.db
      .insert(build)
      .values({
        id: legacyBuildId,
        todoId: legacyTodo.id,
        withPlan: false,
        triggerSource: 'user',
        errorMessage: 'legacy build broke',
        createdAt: now - 8_000,
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'failed', latestBuildId: legacyBuildId, archivedAt: now - 1_000 })
      .where(eq(todo.id, legacyTodo.id))
      .run();

    const activeFailedSid = 'active-failed-oar-1';
    seedWorkerSession(s, activeFailedSid, { machineId, status: 'failed', updatedAt: now - 2_000 });
    writeFileSync(
      join(streamsDir, `${activeFailedSid}.jsonl`),
      streamLine(activeFailedSid, 1, now - 1_000, 'error', {
        code: 'oom',
        message: 'active runner OOM',
      }),
      'utf8',
    );
    const activeFailedTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Active Failed OAR',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todo)
      .set({ phase: 'failed', latestBuildId: activeFailedSid })
      .where(eq(todo.id, activeFailedTodo.id))
      .run();

    clearOarStreamTailCache();
    jsonlProbe.reset();

    const archived = listTodos(s.svc, { teamId: s.team.id, archived: true });
    expect(jsonlProbe.openPaths).toEqual([]);
    expect(jsonlProbe.readPaths).toEqual([]);

    const archivedById = new Map(archived.map((item) => [item.id, item]));
    expect(archivedById.get(legacyTodo.id)?.failureReason).toBe('legacy build broke');
    expect(archivedById.get(legacyTodo.id)?.failureError).toEqual({
      code: 'build_failed',
      message: 'legacy build broke',
    });
    expect(archivedById.get(archivedBuildingTodo.id)?.waitingOn).toBeUndefined();
    expect(archivedById.get(archivedBuildingTodo.id)?.lastProgressAt).toBeUndefined();
    expect(archivedById.get(archivedBuildingTodo.id)?.quotaWait).toBeNull();

    const active = listTodos(s.svc, { teamId: s.team.id, archived: false });
    const activeFailed = active.find((item) => item.id === activeFailedTodo.id);
    expect(activeFailed?.failureReason).toBe('active runner OOM');
    expect(activeFailed?.failureError).toEqual({ code: 'oom', message: 'active runner OOM' });
  });

  test('buildBootstrapPayload enforces <=1 machine/provider/todo/routing_rule query budget and matches standalone outputs byte-for-byte', async () => {
    const s = bootServer();
    const fixedNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      const activeProjectId = await postProject(s.app, 'Bootstrap Active Project');
      const archivedProjectId = await postProject(s.app, 'Bootstrap Archived Project');
      s.db
        .update(project)
        .set({ archivedAt: fixedNow - 10_000 })
        .where(eq(project.id, archivedProjectId))
        .run();

      insertMachine(s, {
        name: 'zebra-online',
        claudeCodeReport: {
          installed: true,
          hostname: 'zebra-online',
          models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }],
          auth: { state: 'logged-in' },
        },
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: { installed: true, models: [{ id: 'swe-2', name: 'SWE-2' }] },
          antigravity: {
            installed: true,
            authenticated: true,
            models: [{ id: 'gemini-3', name: 'Gemini 3' }],
          },
          runtimes: [
            {
              runtime: 'opencode',
              installState: 'available',
              installable: true,
              authState: 'logged_in',
              models: [{ id: 'oc-1', name: 'OC 1' }],
              probedAt: fixedNow,
            },
          ],
        },
      });
      const offlineId = insertMachine(s, { name: 'alpha-offline' });
      s.db.update(machine).set({ online: false }).where(eq(machine.id, offlineId)).run();

      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'anthropic',
            label: 'Anthropic',
            baseUrl: 'https://api.anthropic.com',
            api: 'anthropic-messages',
            apiKey: 'sk-ant-test',
            models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
        },
      );
      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'openai',
            label: 'OpenAI',
            baseUrl: 'https://api.openai.com/v1',
            api: 'openai-completions',
            apiKey: 'sk-openai-test',
            models: [{ id: 'gpt-5', name: 'GPT-5' }],
          },
        },
      );
      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          createdBy: s.user.id,
          body: {
            providerId: 'devin',
            label: 'Devin',
            baseUrl: 'https://api.devin.ai/v1',
            api: 'openai-completions',
            apiKey: 'devin-key',
            models: [{ id: 'swe-2', name: 'SWE-2' }],
          },
        },
      );

      upsertRoutingRule(s.db, s.team.id, 'coordinator', {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
      });

      const threadId = seedChiefThread(s, 'thread-bootstrap-parity');
      s.db
        .insert(chiefTurnUsage)
        .values({
          stepId: 'step-parity-1',
          threadId,
          model: 'anthropic/claude-sonnet-4-6',
          input: 1200,
          output: 300,
          cacheRead: 100,
          cacheWrite: 0,
          cacheWrite1h: 0,
          contextTokens: 1500,
          createdAt: fixedNow - 2_000,
          firstReportAt: fixedNow - 2_000,
        })
        .run();
      s.db
        .insert(chiefMessage)
        .values({
          id: 'req-bootstrap-ask-1',
          threadId,
          role: 'assistant',
          content: JSON.stringify({
            kind: 'ask_user_question',
            requestId: 'req-bootstrap-ask-1',
            status: 'pending',
            answers: null,
            questions: [
              {
                header: 'Ship target',
                question: 'Ship to main?',
                options: [{ label: 'Yes' }],
              },
            ],
          }),
          createdAt: fixedNow - 1_000,
        })
        .run();

      const tActive = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: activeProjectId,
        title: 'Active',
        spec: 's',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      const tDone = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: activeProjectId,
        title: 'Done',
        spec: 's',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      const tFailed = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: activeProjectId,
        title: 'Failed',
        spec: 's',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      const tSuperseded = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: activeProjectId,
        title: 'Superseded',
        spec: 's',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      const tArchivedProj = createTodo(s.svc, {
        teamId: s.team.id,
        projectId: archivedProjectId,
        title: 'In Archived Project',
        spec: 's',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db
        .update(todo)
        .set({ phase: 'done', phaseAt: fixedNow - 1_000, archivedAt: fixedNow - 500 })
        .where(eq(todo.id, tDone.id))
        .run();
      s.db
        .update(todo)
        .set({ phase: 'failed', phaseAt: fixedNow - 2_000 })
        .where(eq(todo.id, tFailed.id))
        .run();
      s.db
        .update(todo)
        .set({ phase: 'failed', supersededBy: tActive.id })
        .where(eq(todo.id, tSuperseded.id))
        .run();
      expect(tArchivedProj.projectId).toBe(archivedProjectId);

      const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
      const payload = await buildBootstrapPayload(s.ctx, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      const sqlCalls = prepareSpy.mock.calls.map(([sqlText]) => String(sqlText));
      prepareSpy.mockRestore();

      expect(sqlCalls.filter((q) => /from\s+"?machine"?\b/i.test(q)).length).toBeLessThanOrEqual(1);
      expect(sqlCalls.filter((q) => /from\s+"?provider"?\b/i.test(q)).length).toBeLessThanOrEqual(
        1,
      );
      expect(
        sqlCalls.filter(
          (q) => /from\s+"?todo"?\b/i.test(q) && !/from\s+"?notification"?\b/i.test(q),
        ).length,
      ).toBeLessThanOrEqual(1);
      expect(
        sqlCalls.filter((q) => /from\s+"?routing_rule"?\b/i.test(q)).length,
      ).toBeLessThanOrEqual(1);

      const keysvc = { db: s.db, box: s.secretBox };
      expect(payload.projects).toEqual(
        listTeamProjects(s.ctx, s.team.id, 'http://localhost:8787', { includeArchived: true }),
      );
      expect(payload.todos).toEqual(listTodos(s.svc, { teamId: s.team.id, archived: false }));
      expect(payload.archivedTodos).toEqual(
        listTodos(s.svc, { teamId: s.team.id, archived: true }),
      );
      expect(payload.tasks).toEqual(
        listTasks(s.svc, s.team.id, { sectionedOnly: true, now: fixedNow }),
      );
      expect(payload.machines).toEqual(listTeamMachines(s.ctx, s.team.id));
      expect(payload.providers).toEqual({
        ...getProvidersEnvelope(keysvc, s.team.id),
        canTestConnection: true,
      });
      expect(payload.modelSources).toEqual(getModelSources(keysvc, s.team.id));
      expect(payload.modelRouting).toEqual(getModelRouting(s.db, s.team.id));
      expect(payload.routingSettings).toEqual(readTeamRoutingSettings(s.ctx, s.team.id));
      expect(payload.chief).toEqual({
        ...getChiefEnvelope(s.svc, s.team.id),
        conversationModel: null,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('buildBootstrapPayload keeps <=1 machine/provider/routing_rule query budget on a fresh team with 0 saved routing rules', async () => {
    const s = bootServer();
    const freshOfflineId = insertMachine(s, {
      name: 'fresh-offline-machine',
      capabilities: {
        mcpServers: [],
        skills: [],
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-3', name: 'G3' }],
        },
        devin: { installed: true, models: [{ id: 'swe-2', name: 'SWE-2' }] },
      },
    });
    s.db.update(machine).set({ online: false }).where(eq(machine.id, freshOfflineId)).run();
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    const payload = await buildBootstrapPayload(s.ctx, {
      teamId: s.team.id,
      origin: 'http://localhost:8787',
    });
    const sqlCalls = prepareSpy.mock.calls.map(([sqlText]) => String(sqlText));
    prepareSpy.mockRestore();

    expect(sqlCalls.filter((q) => /from\s+"?machine"?\b/i.test(q)).length).toBeLessThanOrEqual(1);
    expect(sqlCalls.filter((q) => /from\s+"?provider"?\b/i.test(q)).length).toBeLessThanOrEqual(1);
    expect(sqlCalls.filter((q) => /from\s+"?routing_rule"?\b/i.test(q)).length).toBeLessThanOrEqual(
      1,
    );
    expect(payload.routingSettings).toEqual(readTeamRoutingSettings(s.ctx, s.team.id));
    expect(payload.routingSettings.coordinatorDefault).toEqual({
      reason: 'none',
      provider: null,
      modelId: null,
    });
  });
});
