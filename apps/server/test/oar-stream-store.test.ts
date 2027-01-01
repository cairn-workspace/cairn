import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { streamServerEventSchema, streamViewCheckpointSchema } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import {
  machine as machineTable,
  session as sessionTable,
  streamCheckpoint,
  team as teamTable,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { appendServerOarRecords } from '../src/runtime/oar/worker-dispatch-followup-store.js';
import { openMemoryDb } from './test-db.js';

const fsProbe = vi.hoisted(() => ({
  sessionFds: new Set<number>(),
  directoryFds: new Set<number>(),
  syncCalls: [] as Array<{ fd: number; sessionFile: boolean }>,
  fsyncCalls: [] as Array<{ fd: number; directory: boolean }>,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    openSync: (
      path: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2],
    ) => {
      const fd = actual.openSync(path, flags, mode);
      if (String(path).endsWith('.jsonl')) fsProbe.sessionFds.add(fd);
      else if (actual.fstatSync(fd).isDirectory()) fsProbe.directoryFds.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      actual.closeSync(fd);
      fsProbe.sessionFds.delete(fd);
      fsProbe.directoryFds.delete(fd);
    },
    fdatasyncSync: (fd: number) => {
      fsProbe.syncCalls.push({ fd, sessionFile: fsProbe.sessionFds.has(fd) });
      return actual.fdatasyncSync(fd);
    },
    fsyncSync: (fd: number) => {
      fsProbe.fsyncCalls.push({ fd, directory: fsProbe.directoryFds.has(fd) });
      return actual.fsyncSync(fd);
    },
  };
});

const dirs: string[] = [];
function streamDir(): string {
  const dir = makeTestTempDir('oar-streams-');
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function world() {
  const db = openMemoryDb();
  const seeded = seed(db);
  return { db, teamId: seeded.team.id };
}

function input(oarSeq: number, text: string, at = oarSeq + 1) {
  return { oarSeq, at, kind: 'assistant' as const, payload: { text } };
}

describe('OAR stream store', () => {
  test('the server adds records to a running epoch without using up a number of the runner', async () => {
    const { db, teamId } = world();
    const streamsDir = streamDir();
    const open = () => new OarStreamStore({ db, streamsDir, now: () => 1000 });
    const first = open();
    const { id: sessionId } = await first.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });
    const fromRunner = (store: OarStreamStore, ...records: ReturnType<typeof input>[]) =>
      store.append({ sessionId, runEpoch: 1, records });
    const fromServer = (store: OarStreamStore, text: string) =>
      appendServerOarRecords(store, {
        sessionId,
        runEpoch: 1,
        records: [{ kind: 'user', payload: { text } }],
      });

    await fromServer(first, 'server 1');
    await fromRunner(first, input(0, 'runner 0'));
    await fromServer(first, 'server 2');
    await fromRunner(first, input(1, 'runner 1'));
    await fromServer(first, 'server 3');

    const restarted = open();
    const resent = await fromRunner(restarted, input(1, 'runner 1'), input(2, 'runner 2'));
    expect(resent).toMatchObject({ accepted: 1, duplicates: 1 });
    await expect(fromRunner(restarted, input(2, 'another'))).rejects.toThrow('sequence conflict');
    await expect(fromRunner(restarted, input(4, 'ahead'))).rejects.toThrow('expected 3, got 4');

    const stored = open().readAll(sessionId);
    expect(stored.map((r) => r.oarSeq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(stored.map((r) => (r.payload as { text: string }).text)).toEqual([
      'server 1',
      'runner 0',
      'server 2',
      'runner 1',
      'server 3',
      'runner 2',
    ]);
  });

  test('migration creates session and stream checkpoint tables', () => {
    const { db } = world();
    const names = db
      .all<{ name: string }>(sql`select name from sqlite_master where type = 'table'`)
      .map((row) => row.name);
    expect(names).toContain('session');
    expect(names).toContain('stream_checkpoint');
  });

  test('worker dispatch clientMessageId is durable, scoped to team, and distinct from missing or different keys', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const opened = openDbWithHandle(dbPath);
    const teamId = seed(opened.db).team.id;
    const firstStore = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
    const input = { teamId, kind: 'worker' as const, runtime: 'antigravity' as const };
    const first = await firstStore.createSessionIfAbsent({
      ...input,
      dispatchClientMessageId: 'client-1',
    });
    expect(first.created).toBe(true);
    opened.close();

    const reopened = openDbWithHandle(dbPath);
    try {
      const restarted = new OarStreamStore({ db: reopened.db, streamsDir, now: () => 1000 });
      const replay = await restarted.createSessionIfAbsent({
        ...input,
        dispatchClientMessageId: 'client-1',
      });
      expect(replay.created).toBe(false);
      expect(replay.session.id).toBe(first.session.id);

      const different = await restarted.createSessionIfAbsent({
        ...input,
        dispatchClientMessageId: 'client-2',
      });
      expect(different.created).toBe(true);
      expect(different.session.id).not.toBe(first.session.id);
      const missingA = await restarted.createSessionIfAbsent(input);
      const missingB = await restarted.createSessionIfAbsent(input);
      expect(missingA.created).toBe(true);
      expect(missingB.created).toBe(true);
      expect(missingA.session.id).not.toBe(missingB.session.id);

      reopened.db
        .insert(teamTable)
        .values({ id: 'foreign-team-oar-store', name: 'Foreign', createdAt: 1 })
        .run();
      const foreign = await restarted.createSessionIfAbsent({
        ...input,
        teamId: 'foreign-team-oar-store',
        dispatchClientMessageId: 'client-1',
      });
      expect(foreign.created).toBe(true);
      expect(foreign.session.id).not.toBe(first.session.id);
      expect(foreign.session.teamId).toBe('foreign-team-oar-store');

      expect(
        reopened.db.select().from(sessionTable).where(eq(sessionTable.teamId, teamId)).all(),
      ).toHaveLength(4);
    } finally {
      reopened.close();
    }
  });

  test('append assigns host-monotonic global sequences, redacts secrets, and persists JSONL', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: 'agy-native-1',
    });
    const fakeSecret = `${'sk'}-live_test_1234567890abcdef`;
    const first = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        input(0, `token ${fakeSecret}`),
        {
          oarSeq: 1,
          at: 2,
          kind: 'tool',
          payload: { authorization: 'Bearer abcdef', nested: { text: 'read README' } },
        },
      ],
    });
    expect(first).toMatchObject({ accepted: 2, duplicates: 0, lastGlobalSeq: 2 });
    const second = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(2, 'done')],
    });
    expect(second.lastGlobalSeq).toBe(3);
    const lines = readFileSync(join(dir, `${session.id}.jsonl`), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"globalSeq":1');
    expect(lines.join('\n')).not.toContain(fakeSecret);
    expect(lines.join('\n')).not.toContain('Bearer abcdef');
    expect(lines.join('\n')).toContain('[REDACTED]');
    expect((await import('node:fs')).statSync(join(dir, `${session.id}.jsonl`)).mode & 0o777).toBe(
      0o600,
    );
  });

  test('fdatasyncs each appended batch on the session file before acknowledging it', async () => {
    fsProbe.sessionFds.clear();
    fsProbe.syncCalls.length = 0;
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });

    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'first')] });
    expect(fsProbe.syncCalls).toHaveLength(1);
    expect(fsProbe.syncCalls[0]?.sessionFile).toBe(true);

    fsProbe.syncCalls.length = 0;
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'second')] });
    expect(fsProbe.syncCalls).toHaveLength(1);
    expect(fsProbe.syncCalls[0]?.sessionFile).toBe(true);

    fsProbe.syncCalls.length = 0;
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'second')] });
    expect(fsProbe.syncCalls).toHaveLength(0);
    expect(fsProbe.sessionFds.size).toBe(0);
  });

  test('fsyncs the streams directory once when the first append creates the session file', async () => {
    fsProbe.fsyncCalls.length = 0;
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });

    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'first')] });
    expect(fsProbe.fsyncCalls).toHaveLength(1);
    expect(fsProbe.fsyncCalls[0]?.directory).toBe(true);
    expect(fsProbe.directoryFds.size).toBe(0);

    fsProbe.fsyncCalls.length = 0;
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'second')] });
    expect(fsProbe.fsyncCalls).toHaveLength(0);
  });

  test('fdatasyncs a cold-loaded duplicate replay before acknowledging it', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const first = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await first.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    const batch = {
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'first'), input(1, 'second')],
    };
    // The first store wrote and synced the batch; a fresh store's position starts cold, which
    // models the crash after writeFileSync but before fdatasync that the runner then replays.
    await first.append(batch);
    fsProbe.syncCalls.length = 0;
    const restarted = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });

    await expect(restarted.append(batch)).resolves.toMatchObject({ accepted: 0, duplicates: 2 });
    expect(fsProbe.syncCalls).toHaveLength(1);
    expect(fsProbe.syncCalls[0]?.sessionFile).toBe(true);
  });

  test('a closed and reopened database plus store deduplicates replayed epoch frames', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const firstOpened = openDbWithHandle(dbPath);
    const teamId = seed(firstOpened.db).team.id;
    const firstStore = new OarStreamStore({ db: firstOpened.db, streamsDir, now: () => 1000 });
    const session = await firstStore.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });
    const batch = {
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'first'), input(1, 'second')],
    };
    await firstStore.append(batch);
    firstOpened.close();

    const reopened = openDbWithHandle(dbPath);
    try {
      const restarted = new OarStreamStore({ db: reopened.db, streamsDir, now: () => 1000 });
      await expect(restarted.append(batch)).resolves.toMatchObject({ accepted: 0, duplicates: 2 });
      const lines = readFileSync(join(streamsDir, `${session.id}.jsonl`), 'utf8')
        .trim()
        .split('\n');
      expect(lines).toHaveLength(2);
    } finally {
      reopened.close();
    }
  });

  test('restart discards only a torn unacknowledged final JSONL line before accepting new frames', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const first = new OarStreamStore({ db, streamsDir: dir });
    const session = await first.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await first.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'complete')] });
    const path = join(dir, `${session.id}.jsonl`);
    appendFileSync(path, '{"v":1,"sessionId"', 'utf8');

    const restarted = new OarStreamStore({ db, streamsDir: dir });
    await expect(
      restarted.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'next')] }),
    ).resolves.toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
    const read = await restarted.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(read.records.map((record) => record.globalSeq)).toEqual([1, 2]);
  });

  test('read ignores a torn final JSONL line without rewriting the file, and append heals it', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'complete')] });
    const path = join(dir, `${session.id}.jsonl`);
    appendFileSync(path, '{"v":1,"sessionId"', 'utf8');
    const tornBytes = readFileSync(path);

    const restarted = new OarStreamStore({ db, streamsDir: dir });
    const read = await restarted.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(read.records.map((record) => record.globalSeq)).toEqual([1]);
    expect(read.latestGlobalSeq).toBe(1);
    expect(readFileSync(path).equals(tornBytes)).toBe(true);

    await expect(
      restarted.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'next')] }),
    ).resolves.toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  test('resume epoch may restart OAR seq at zero while globalSeq remains monotonic', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'epoch one')] });
    // Only the server allocates epochs: a dispatch bumps the row before the Runner reports it.
    db.update(sessionTable).set({ runEpoch: 2 }).where(eq(sessionTable.id, session.id)).run();
    const resumed = await store.append({
      sessionId: session.id,
      runEpoch: 2,
      records: [input(0, 'epoch two')],
    });
    expect(resumed).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    const replayOldEpoch = store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'epoch one')],
    });
    await expect(replayOldEpoch).rejects.toMatchObject({
      status: 409,
      fields: { code: 'stale_run_epoch' },
    });
    const read = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(
      read.records.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq]),
    ).toEqual([
      [1, 0, 1],
      [2, 0, 2],
    ]);
  });

  test('a sequence gap rejects the whole batch before writing any frame', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await expect(
      store.append({ sessionId: session.id, runEpoch: 1, records: [input(1, 'missing zero')] }),
    ).rejects.toThrow(/gap/i);
    await expect(
      store.read({ sessionId: session.id, viewKind: 'worker', afterSeq: 0, limit: 10 }),
    ).resolves.toMatchObject({ records: [], latestGlobalSeq: 0 });
  });

  test('same-stream checkpoints are isolated by disclosure view at the same globalSeq', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'one')] });
    await store.writeCheckpoint({
      sessionId: session.id,
      runEpoch: 1,
      globalSeq: 1,
      viewKind: 'worker',
      state: { toolRows: true },
    });
    await store.writeCheckpoint({
      sessionId: session.id,
      runEpoch: 1,
      globalSeq: 1,
      viewKind: 'coordinator',
      state: { toolRows: false },
    });
    const worker = await store.read({ sessionId: session.id, viewKind: 'worker', limit: 10 });
    const coordinator = await store.read({
      sessionId: session.id,
      viewKind: 'coordinator',
      limit: 10,
    });
    expect(worker.checkpoint?.state).toEqual({ toolRows: true });
    expect(coordinator.checkpoint?.state).toEqual({ toolRows: false });
  });

  test('a reused epoch sequence with different payload is a conflict, not a duplicate', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'original')] });
    await expect(
      store.append({ sessionId: session.id, runEpoch: 1, records: [input(0, 'changed')] }),
    ).rejects.toThrow(/conflict/i);
  });

  test('a SIGKILLed writer process can restart, dedupe replay, and continue the stream', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const statePath = join(dir, 'state.json');
    const resultPath = join(dir, 'result.json');
    const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));
    const probe = fileURLToPath(new URL('./oar-stream-restart-probe.mjs', import.meta.url));
    const run = (mode: 'write' | 'restart') => {
      let child: ReturnType<typeof spawn>;
      const promise = new Promise<{ code: number | null; signal: string | null; output: string }>(
        (resolve, reject) => {
          child = spawn(
            process.execPath,
            [tsx, probe, mode, dbPath, streamsDir, statePath, resultPath],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let output = '';
          child.stdout?.on('data', (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.stderr?.on('data', (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.on('error', reject);
          child.on('exit', (code, signal) => resolve({ code, signal, output }));
        },
      );
      return { child: child!, promise };
    };

    const writer = run('write');
    const started = Date.now();
    while (!existsSync(statePath)) {
      if (Date.now() - started > 8_000)
        throw new Error(`writer never became ready: ${await writer.promise.then((r) => r.output)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    writer.child.kill('SIGKILL');
    const killed = await writer.promise;
    expect(killed.signal).toBe('SIGKILL');

    const restarted = await run('restart').promise;
    expect(restarted.code).toBe(0);
    const result = JSON.parse(readFileSync(resultPath, 'utf8'));
    expect(result.replay).toMatchObject({ accepted: 0, duplicates: 2 });
    expect(result.continuation).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 3 });
    expect(result.records).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
  }, 20_000);

  test('read returns afterSeq windows, beforeSeq history windows, latest tail, and checkpoints', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 2000 });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'one'), input(1, 'two'), input(2, 'three'), input(3, 'four')],
    });
    await store.writeCheckpoint({
      sessionId: session.id,
      runEpoch: 1,
      globalSeq: 3,
      viewKind: 'worker',
      state: { foldedThrough: 3 },
    });
    const tail = await store.read({ sessionId: session.id, viewKind: 'worker', limit: 2 });
    expect(tail.records.map((r) => [r.globalSeq, r.payload])).toEqual([
      [3, { text: 'three' }],
      [4, { text: 'four' }],
    ]);
    expect(tail.checkpoint).toMatchObject({ globalSeq: 3, state: { foldedThrough: 3 } });
    const after = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 1,
      limit: 2,
    });
    expect(after.records.map((r) => r.globalSeq)).toEqual([2, 3]);
    const before = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      beforeSeq: 4,
      limit: 2,
    });
    expect(before.records.map((r) => r.globalSeq)).toEqual([2, 3]);
    expect(before.nextBeforeSeq).toBe(2);
  });

  test('reconcileOpeningSessions fails disconnected and stale workers using injected clock and threshold', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    for (const id of ['machine-up', 'machine-down']) {
      db.insert(machineTable)
        .values(readyMachine({ id, teamId, name: id, online: true, claudeCodeReport: null }))
        .run();
    }
    let now = 1_000;
    const store = new OarStreamStore({
      db,
      streamsDir: dir,
      now: () => now,
      openingTimeoutMs: 500,
    });
    const disconnected = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-down',
    });
    const stale = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-up',
    });
    now = 1_300;
    const fresh = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-up',
    });

    now = 1_600;
    const reconciled = store.reconcileOpeningSessions({
      kind: 'worker',
      teamId,
      isMachineConnected: (machineId) => machineId === 'machine-up',
    });

    expect(reconciled).toHaveLength(2);
    expect(reconciled).toEqual(
      expect.arrayContaining([
        { sessionId: disconnected.id, machineId: 'machine-down', reason: 'opening_timeout' },
        { sessionId: stale.id, machineId: 'machine-up', reason: 'opening_timeout' },
      ]),
    );
    expect(reconciled.some((entry) => entry.sessionId === fresh.id)).toBe(false);
    const rows = db.select().from(sessionTable).where(eq(sessionTable.teamId, teamId)).all();
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(disconnected.id)).toMatchObject({ status: 'failed', closedAt: 1_600 });
    expect(byId.get(stale.id)).toMatchObject({ status: 'failed', closedAt: 1_600 });
    expect(byId.get(fresh.id)).toMatchObject({ status: 'opening', closedAt: null });
  });

  test('reconcileOpeningSessions leaves a worker that already acked untouched', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    db.insert(machineTable)
      .values(
        readyMachine({
          id: 'machine-up',
          teamId,
          name: 'up',
          online: true,
          claudeCodeReport: null,
        }),
      )
      .run();
    let now = 1_000;
    const store = new OarStreamStore({
      db,
      streamsDir: dir,
      now: () => now,
      openingTimeoutMs: 500,
    });
    const active = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'machine-up',
    });
    await store.updateSessionStatus({ sessionId: active.id, status: 'active' });
    now = 10_000;

    const reconciled = store.reconcileOpeningSessions({
      kind: 'worker',
      teamId,
      isMachineConnected: () => false,
    });

    expect(reconciled).toEqual([]);
    const row = db.select().from(sessionTable).where(eq(sessionTable.id, active.id)).all()[0];
    expect(row).toMatchObject({ status: 'active', closedAt: null });
  });

  test('caches parsed records across repeated paging, readAll, writeCheckpoint, and write-through append', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const writer = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await writer.createSession({ teamId, kind: 'coordinator', runtime: 'pi' });
    await writer.append({
      sessionId: session.id,
      runEpoch: 1,
      records: Array.from({ length: 120 }, (_, i) => input(i, `msg-${i + 1}`)),
    });
    // Write-through append warms the cache on seq=1 without cold disk reloads.
    const hotTail = await writer.read({
      sessionId: session.id,
      viewKind: 'coordinator',
      limit: 10,
    });
    expect(hotTail.records.map((r) => r.globalSeq)).toEqual([
      111, 112, 113, 114, 115, 116, 117, 118, 119, 120,
    ]);
    await writer.writeCheckpoint({
      sessionId: session.id,
      runEpoch: 1,
      globalSeq: 120,
      viewKind: 'coordinator',
      state: { folded: 120 },
    });
    expect(writer.cacheStats()).toMatchObject({
      sessions: 1,
      records: 120,
      coldReads: 0,
      incrementalReads: 0,
    });
    expect(writer.cacheStats().hits).toBeGreaterThanOrEqual(2);

    // Cold reader loads once, then serves backward paging, forward paging, readAll, and checkpoints from cache.
    const reader = new OarStreamStore({ db, streamsDir: dir, now: () => 2000 });
    const page1 = await reader.read({ sessionId: session.id, viewKind: 'coordinator', limit: 25 });
    expect(page1.records.map((r) => r.globalSeq)[0]).toBe(96);
    expect(page1.nextBeforeSeq).toBe(96);

    let cursor = page1.nextBeforeSeq;
    for (let i = 0; i < 4 && cursor !== null; i++) {
      const page = await reader.read({
        sessionId: session.id,
        viewKind: 'coordinator',
        beforeSeq: cursor,
        limit: 25,
      });
      cursor = page.nextBeforeSeq;
    }
    expect(cursor).toBeNull();

    const forward = await reader.read({
      sessionId: session.id,
      viewKind: 'coordinator',
      afterSeq: 100,
      limit: 10,
    });
    expect(forward.records.map((r) => r.globalSeq)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 109, 110,
    ]);
    expect(reader.readAll(session.id)).toHaveLength(120);
    await reader.writeCheckpoint({
      sessionId: session.id,
      runEpoch: 1,
      globalSeq: 110,
      viewKind: 'coordinator',
      state: { folded: 110 },
    });

    expect(reader.cacheStats().coldReads).toBe(1);
    expect(reader.cacheStats().incrementalReads).toBe(0);
    expect(reader.cacheStats().hits).toBeGreaterThanOrEqual(7);

    // First append on a reader that already cached a clean stream reuses the cache (0 extra cold reads).
    await reader.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(120, 'msg-121')],
    });
    expect(reader.cacheStats().coldReads).toBe(1);
    expect(
      (await reader.read({ sessionId: session.id, viewKind: 'coordinator', limit: 1 })).records.map(
        (r) => r.globalSeq,
      ),
    ).toEqual([121]);
    expect(reader.cacheStats().coldReads).toBe(1);
  });

  test('incrementally reads externally appended frames and recovers cleanly across torn-tail completion', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const writer = new OarStreamStore({ db, streamsDir: dir });
    const reader = new OarStreamStore({ db, streamsDir: dir });
    const session = await writer.createSession({ teamId, kind: 'worker', runtime: 'pi' });
    await writer.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'one'), input(1, 'two')],
    });

    const first = await reader.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(first.records.map((r) => r.globalSeq)).toEqual([1, 2]);
    expect(reader.cacheStats()).toMatchObject({ coldReads: 1, incrementalReads: 0 });

    // Another OarStreamStore instance appends to the same JSONL file.
    await writer.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(2, 'three'), input(3, 'four')],
    });
    const afterExternal = await reader.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(afterExternal.records.map((r) => r.globalSeq)).toEqual([1, 2, 3, 4]);
    expect(reader.cacheStats()).toMatchObject({ coldReads: 1, incrementalReads: 1 });

    // Torn tail appended externally is ignored on read, then completed later without losing the frame.
    const path = join(dir, `${session.id}.jsonl`);
    const tornRecord = `${JSON.stringify({
      v: 1,
      sessionId: session.id,
      runEpoch: 1,
      oarSeq: 4,
      globalSeq: 5,
      at: 5,
      kind: 'assistant',
      payload: { text: 'five' },
    })}\n`;
    const splitAt = Math.floor(tornRecord.length / 2);
    appendFileSync(path, tornRecord.slice(0, splitAt), 'utf8');
    const duringTorn = await reader.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(duringTorn.records.map((r) => r.globalSeq)).toEqual([1, 2, 3, 4]);

    appendFileSync(path, tornRecord.slice(splitAt), 'utf8');
    const afterComplete = await reader.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expect(afterComplete.records.map((r) => [r.globalSeq, r.payload])).toEqual([
      [1, { text: 'one' }],
      [2, { text: 'two' }],
      [3, { text: 'three' }],
      [4, { text: 'four' }],
      [5, { text: 'five' }],
    ]);
  });

  test('invalidates cache when the stream file is atomically replaced, truncated, or deleted', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'pi' });
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'old-1'), input(1, 'old-2'), input(2, 'old-3')],
    });
    expect(
      (await store.read({ sessionId: session.id, viewKind: 'worker', limit: 10 })).records,
    ).toHaveLength(3);

    // Atomic replacement (like backup restore): new inode and different content.
    const path = join(dir, `${session.id}.jsonl`);
    const tmpPath = join(dir, `${session.id}.jsonl.restored`);
    const restoredLine = `${JSON.stringify({
      v: 1,
      sessionId: session.id,
      runEpoch: 1,
      oarSeq: 0,
      globalSeq: 1,
      at: 99,
      kind: 'assistant',
      payload: { text: 'restored-1' },
    })}\n`;
    writeFileSync(tmpPath, restoredLine, 'utf8');
    renameSync(tmpPath, path);

    const afterReplace = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      limit: 10,
    });
    expect(afterReplace.records.map((r) => [r.globalSeq, r.payload])).toEqual([
      [1, { text: 'restored-1' }],
    ]);

    // Subsequent append on the same store rebuilds positions from the replaced file rather than corrupting it.
    await expect(
      store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [input(1, 'after-restore-2')],
      }),
    ).resolves.toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    expect(
      (await store.read({ sessionId: session.id, viewKind: 'worker', limit: 10 })).records.map(
        (r) => [r.globalSeq, r.payload],
      ),
    ).toEqual([
      [1, { text: 'restored-1' }],
      [2, { text: 'after-restore-2' }],
    ]);

    // Truncation to empty file invalidates cache.
    truncateSync(path, 0);
    const afterTruncate = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      limit: 10,
    });
    expect(afterTruncate.records).toEqual([]);
    expect(afterTruncate.latestGlobalSeq).toBe(0);

    // Deletion evicts cache cleanly.
    unlinkSync(path);
    const afterDelete = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      limit: 10,
    });
    expect(afterDelete.records).toEqual([]);
    expect(store.cacheStats().sessions).toBe(0);
  });

  test('enforces bounded LRU session and record caps while keeping the last read oversized stream in memory', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const writer = new OarStreamStore({ db, streamsDir: dir });
    const [sA, sB, sC, sBig] = await Promise.all([
      writer.createSession({ teamId, kind: 'worker', runtime: 'pi' }),
      writer.createSession({ teamId, kind: 'worker', runtime: 'pi' }),
      writer.createSession({ teamId, kind: 'worker', runtime: 'pi' }),
      writer.createSession({ teamId, kind: 'worker', runtime: 'pi' }),
    ]);
    await writer.append({
      sessionId: sA.id,
      runEpoch: 1,
      records: [input(0, 'a1'), input(1, 'a2'), input(2, 'a3'), input(3, 'a4')],
    });
    await writer.append({
      sessionId: sB.id,
      runEpoch: 1,
      records: [input(0, 'b1'), input(1, 'b2'), input(2, 'b3'), input(3, 'b4')],
    });
    await writer.append({
      sessionId: sC.id,
      runEpoch: 1,
      records: [input(0, 'c1'), input(1, 'c2'), input(2, 'c3'), input(3, 'c4')],
    });
    await writer.append({
      sessionId: sBig.id,
      runEpoch: 1,
      records: Array.from({ length: 12 }, (_, i) => input(i, `big-${i}`)),
    });

    const bounded = new OarStreamStore({
      db,
      streamsDir: dir,
      maxCachedSessions: 2,
      maxCachedRecords: 10,
    });
    await bounded.read({ sessionId: sA.id, viewKind: 'worker', limit: 10 });
    await bounded.read({ sessionId: sB.id, viewKind: 'worker', limit: 10 });
    expect(bounded.cacheStats()).toMatchObject({ sessions: 2, records: 8, coldReads: 2 });

    // Touch sA so sB becomes LRU, then load sC -> sB evicted, sA remains hot.
    await bounded.read({ sessionId: sA.id, viewKind: 'worker', limit: 10 });
    await bounded.read({ sessionId: sC.id, viewKind: 'worker', limit: 10 });
    expect(bounded.cacheStats().sessions).toBe(2);
    expect(bounded.cacheStats().records).toBe(8);
    expect(bounded.cacheStats().evictions).toBeGreaterThanOrEqual(1);

    const coldBeforeA = bounded.cacheStats().coldReads;
    await bounded.read({ sessionId: sA.id, viewKind: 'worker', limit: 10 });
    expect(bounded.cacheStats().coldReads).toBe(coldBeforeA);

    const bigPage = await bounded.read({ sessionId: sBig.id, viewKind: 'worker', limit: 5 });
    expect(bigPage.records.map((r) => r.globalSeq)).toEqual([8, 9, 10, 11, 12]);
    expect(bounded.cacheStats().sessions).toBe(1);
    expect(bounded.cacheStats().records).toBe(12);

    const coldAfterBig = bounded.cacheStats().coldReads;
    const hitsBeforeBigRepeat = bounded.cacheStats().hits;
    const bigPageRepeat = await bounded.read({ sessionId: sBig.id, viewKind: 'worker', limit: 5 });
    expect(bigPageRepeat.records.map((r) => r.globalSeq)).toEqual([8, 9, 10, 11, 12]);
    expect(bounded.cacheStats().coldReads).toBe(coldAfterBig);
    expect(bounded.cacheStats().hits).toBe(hitsBeforeBigRepeat + 1);

    await writer.append({
      sessionId: sBig.id,
      runEpoch: 1,
      records: [input(12, 'big-12'), input(13, 'big-13')],
    });
    const incBeforeBig = bounded.cacheStats().incrementalReads;
    const bigAfterAppend = await bounded.read({ sessionId: sBig.id, viewKind: 'worker', limit: 3 });
    expect(bigAfterAppend.records.map((r) => r.globalSeq)).toEqual([12, 13, 14]);
    expect(bounded.cacheStats().coldReads).toBe(coldAfterBig);
    expect(bounded.cacheStats().incrementalReads).toBe(incBeforeBig + 1);
    expect(bounded.cacheStats().sessions).toBe(1);
    expect(bounded.cacheStats().records).toBe(14);

    await bounded.read({ sessionId: sA.id, viewKind: 'worker', limit: 10 });
    expect(bounded.cacheStats().sessions).toBe(1);
    expect(bounded.cacheStats().records).toBe(4);
  });

  test('keeps an oversized stream in memory across fresh reader cold reads and writer append growth', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const writer = new OarStreamStore({
      db,
      streamsDir: dir,
      maxCachedSessions: 2,
      maxCachedRecords: 10,
    });
    const sSmall = await writer.createSession({ teamId, kind: 'worker', runtime: 'pi' });
    const sGrow = await writer.createSession({ teamId, kind: 'worker', runtime: 'pi' });

    await writer.append({
      sessionId: sSmall.id,
      runEpoch: 1,
      records: Array.from({ length: 4 }, (_, i) => input(i, `small-${i}`)),
    });
    await writer.append({
      sessionId: sGrow.id,
      runEpoch: 1,
      records: Array.from({ length: 6 }, (_, i) => input(i, `grow-${i}`)),
    });
    expect(writer.cacheStats()).toMatchObject({ sessions: 2, records: 10 });

    await writer.append({
      sessionId: sGrow.id,
      runEpoch: 1,
      records: Array.from({ length: 6 }, (_, i) => input(6 + i, `grow-${6 + i}`)),
    });
    expect(writer.cacheStats()).toMatchObject({ sessions: 1, records: 12 });
    const coldBefore = writer.cacheStats().coldReads;
    const growPage = await writer.read({ sessionId: sGrow.id, viewKind: 'worker', limit: 4 });
    expect(growPage.records.map((r) => r.globalSeq)).toEqual([9, 10, 11, 12]);
    expect(writer.cacheStats().coldReads).toBe(coldBefore);

    const reader = new OarStreamStore({
      db,
      streamsDir: dir,
      maxCachedSessions: 2,
      maxCachedRecords: 10,
    });
    const asyncPage1 = await reader.read({ sessionId: sGrow.id, viewKind: 'worker', limit: 4 });
    expect(asyncPage1.records.map((r) => r.globalSeq)).toEqual([9, 10, 11, 12]);
    expect(reader.cacheStats()).toMatchObject({ sessions: 1, records: 12, coldReads: 1 });

    const asyncPage2 = await reader.read({ sessionId: sGrow.id, viewKind: 'worker', limit: 4 });
    expect(asyncPage2.records.map((r) => r.globalSeq)).toEqual([9, 10, 11, 12]);
    expect(reader.cacheStats()).toMatchObject({ sessions: 1, records: 12, coldReads: 1, hits: 1 });

    const disabled = new OarStreamStore({
      db,
      streamsDir: dir,
      maxCachedSessions: 2,
      maxCachedRecords: 0,
    });
    await disabled.read({ sessionId: sGrow.id, viewKind: 'worker', limit: 4 });
    expect(disabled.cacheStats()).toMatchObject({ sessions: 0, records: 0, coldReads: 1 });
  });

  test('O(1) window slicing handles all boundary cursors and isolates cached arrays from caller mutation', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'pi' });

    // Empty stream boundaries
    expect(
      await store.read({ sessionId: session.id, viewKind: 'worker', beforeSeq: 1, limit: 5 }),
    ).toMatchObject({ records: [], latestGlobalSeq: 0, nextBeforeSeq: null });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [input(0, 'r1'), input(1, 'r2'), input(2, 'r3'), input(3, 'r4')],
    });

    expect(
      (await store.read({ sessionId: session.id, viewKind: 'worker', beforeSeq: 1, limit: 5 }))
        .records,
    ).toEqual([]);
    expect(
      await store.read({ sessionId: session.id, viewKind: 'worker', beforeSeq: 2, limit: 5 }),
    ).toMatchObject({ nextBeforeSeq: null });
    expect(
      (
        await store.read({ sessionId: session.id, viewKind: 'worker', beforeSeq: 99, limit: 2 })
      ).records.map((r) => r.globalSeq),
    ).toEqual([3, 4]);
    expect(
      (await store.read({ sessionId: session.id, viewKind: 'worker', afterSeq: 4, limit: 5 }))
        .records,
    ).toEqual([]);
    expect(
      (await store.read({ sessionId: session.id, viewKind: 'worker', afterSeq: 99, limit: 5 }))
        .records,
    ).toEqual([]);

    // Caller mutating returned arrays must not corrupt cached order or length.
    const all = store.readAll(session.id);
    all.reverse();
    all.pop();
    const page = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    page.records.reverse();
    expect(store.readAll(session.id).map((r) => r.globalSeq)).toEqual([1, 2, 3, 4]);
  });

  test('reconcileOpeningSessions probes only the first line without full-file cold reads and fails torn-only line 1', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    db.insert(machineTable)
      .values(
        readyMachine({ id: 'm-1', teamId, name: 'm-1', online: true, claudeCodeReport: null }),
      )
      .run();
    const writer = new OarStreamStore({ db, streamsDir: dir, now: () => 1_000 });
    const durableOpening = await writer.createSession({
      teamId,
      kind: 'worker',
      runtime: 'pi',
      machineId: 'm-1',
    });
    const tornOnly = await writer.createSession({
      teamId,
      kind: 'worker',
      runtime: 'pi',
      machineId: 'm-1',
    });
    // Write a multi-record JSONL while leaving status='opening' (simulating SIGKILL between write & DB update).
    const durableLines = Array.from({ length: 50 }, (_, i) =>
      JSON.stringify({
        v: 1,
        sessionId: durableOpening.id,
        runEpoch: 1,
        oarSeq: i,
        globalSeq: i + 1,
        at: i + 1,
        kind: 'assistant',
        payload: { text: `line-${i}` },
      }),
    ).join('\n');
    writeFileSync(join(dir, `${durableOpening.id}.jsonl`), `${durableLines}\n`, 'utf8');
    writeFileSync(join(dir, `${tornOnly.id}.jsonl`), '{"v":1,"sessionId"', 'utf8');

    const fresh = new OarStreamStore({
      db,
      streamsDir: dir,
      now: () => 5_000,
      openingTimeoutMs: 500,
    });
    const reconciled = fresh.reconcileOpeningSessions({
      kind: 'worker',
      teamId,
      isMachineConnected: () => false,
    });
    expect(reconciled).toEqual([
      { sessionId: tornOnly.id, machineId: 'm-1', reason: 'opening_timeout' },
    ]);
    // Probing line 1 did not trigger a full-file cold read into the read cache.
    expect(fresh.cacheStats().coldReads).toBe(0);
  });

  test('writes a materialized view checkpoint at default checkpointEveryRecords (1000) and stays idempotent on replay', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 5_000 });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'pi' });
    expect(session.checkpointEveryRecords).toBe(1000);

    const firstHalf = Array.from({ length: 500 }, (_, i) => input(i, `msg-${i}`));
    await store.append({ sessionId: session.id, runEpoch: 1, records: firstHalf });

    const beforeThreshold = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      limit: 10,
    });
    expect(beforeThreshold.checkpoint).toBeNull();

    const secondHalf = Array.from({ length: 500 }, (_, idx) => {
      const oarSeq = 500 + idx;
      if (oarSeq === 500) {
        return {
          oarSeq,
          at: oarSeq + 1,
          kind: 'lifecycle' as const,
          payload: { event: 'model', model: 'claude-sonnet-4-5' },
        };
      }
      if (oarSeq === 501) {
        return {
          oarSeq,
          at: oarSeq + 1,
          kind: 'usage' as const,
          payload: { usage: { tokens: { input: 100, output: 20 } } },
        };
      }
      if (oarSeq === 502) {
        return {
          oarSeq,
          at: oarSeq + 1,
          kind: 'usage' as const,
          payload: { usage: { tokens: { input: 160, output: 50 } } },
        };
      }
      if (oarSeq === 503) {
        return {
          oarSeq,
          at: oarSeq + 1,
          kind: 'tool' as const,
          payload: { callId: 'call-closed', name: 'Read', stage: 'started' },
        };
      }
      if (oarSeq === 504) {
        return {
          oarSeq,
          at: oarSeq + 1,
          kind: 'tool' as const,
          payload: { callId: 'call-closed', stage: 'ended', result: 'ok' },
        };
      }
      if (oarSeq === 505) {
        return {
          oarSeq,
          at: oarSeq + 1,
          kind: 'tool' as const,
          payload: { callId: 'call-open', name: 'Bash', stage: 'started' },
        };
      }
      return input(oarSeq, `msg-${oarSeq}`);
    });

    await store.append({ sessionId: session.id, runEpoch: 1, records: secondHalf });

    const atThreshold = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      limit: 10,
    });
    expect(atThreshold.checkpoint).not.toBeNull();
    const parsed = streamViewCheckpointSchema.parse(atThreshold.checkpoint);
    expect(parsed.globalSeq).toBe(1000);
    expect(parsed.viewKind).toBe('worker');
    expect(parsed.createdAt).toBe(5_000);
    expect(parsed.state).toMatchObject({
      v: 1,
      viewKind: 'worker',
      foldedThroughSeq: 1000,
      recordCount: 1000,
      lastRunEpoch: 1,
      usage: { input: 160, output: 50, cacheRead: 0, cacheWrite: 0 },
      models: ['claude-sonnet-4-5'],
      openToolCalls: [
        {
          callId: 'call-open',
          name: 'Bash',
          startedSeq: 506,
          startedAt: 506,
        },
      ],
    });

    const replay = await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: secondHalf,
    });
    expect(replay).toMatchObject({ accepted: 0, duplicates: 500, lastGlobalSeq: 1000 });
    const rows = db
      .select()
      .from(streamCheckpoint)
      .where(eq(streamCheckpoint.sessionId, session.id))
      .all();
    expect(rows).toHaveLength(1);
  });

  test('snapshots mid-batch at custom checkpointEveryRecords and preserves deterministic state across restart', async () => {
    const dir = streamDir();
    const streamsDir = join(dir, 'streams');
    const dbPath = join(dir, 'server.db');
    const firstOpened = openDbWithHandle(dbPath);
    const teamId = seed(firstOpened.db).team.id;
    const firstStore = new OarStreamStore({ db: firstOpened.db, streamsDir, now: () => 2_000 });
    const created = await firstStore.createSession({ teamId, kind: 'worker', runtime: 'pi' });
    firstOpened.db
      .update(sessionTable)
      .set({ checkpointEveryRecords: 4 })
      .where(eq(sessionTable.id, created.id))
      .run();

    await firstStore.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: 10,
          kind: 'tool',
          payload: { callId: 'call-1', name: 'Bash', stage: 'started' },
        },
        {
          oarSeq: 1,
          at: 20,
          kind: 'usage',
          payload: { usage: { tokens: { input: 100, output: 20 } } },
        },
        input(2, 'progress', 30),
      ],
    });
    firstOpened.close();

    const reopened = openDbWithHandle(dbPath);
    try {
      const restarted = new OarStreamStore({ db: reopened.db, streamsDir, now: () => 3_000 });
      await restarted.append({
        sessionId: created.id,
        runEpoch: 1,
        records: [
          input(3, 'at-boundary-4', 40),
          {
            oarSeq: 4,
            at: 50,
            kind: 'tool',
            payload: { callId: 'call-2', name: 'Edit', stage: 'started' },
          },
          {
            oarSeq: 5,
            at: 60,
            kind: 'tool',
            payload: { callId: 'call-1', stage: 'ended', result: 'ok' },
          },
        ],
      });

      const firstCheckpointRead = await restarted.read({
        sessionId: created.id,
        viewKind: 'worker',
        limit: 10,
      });
      expect(firstCheckpointRead.checkpoint).toMatchObject({
        globalSeq: 4,
        viewKind: 'worker',
        createdAt: 3_000,
        state: {
          v: 1,
          foldedThroughSeq: 4,
          recordCount: 4,
          usage: { input: 100, output: 20 },
          openToolCalls: [{ callId: 'call-1', name: 'Bash', startedSeq: 1, startedAt: 10 }],
        },
      });

      await restarted.append({
        sessionId: created.id,
        runEpoch: 1,
        records: [input(6, 'seven', 70), input(7, 'at-boundary-8', 80)],
      });

      const secondCheckpointRead = await restarted.read({
        sessionId: created.id,
        viewKind: 'worker',
        limit: 10,
      });
      expect(secondCheckpointRead.checkpoint).toMatchObject({
        globalSeq: 8,
        state: {
          foldedThroughSeq: 8,
          recordCount: 8,
          openToolCalls: [{ callId: 'call-2', name: 'Edit', startedSeq: 5, startedAt: 50 }],
        },
      });
    } finally {
      reopened.close();
    }
  });

  test('publishes checkpoint events to live subscribers on auto-checkpoint and redacted manual writeCheckpoint', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 4_000 });
    const session = await store.createSession({ teamId, kind: 'worker', runtime: 'pi' });
    db.update(sessionTable)
      .set({ checkpointEveryRecords: 2 })
      .where(eq(sessionTable.id, session.id))
      .run();

    const received: unknown[] = [];
    const unsubscribe = store.subscribe(session.id, (event) => {
      received.push(streamServerEventSchema.parse(event));
    });
    try {
      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [input(0, 'one'), input(1, 'two')],
      });
      expect(received.map((event) => (event as { type: string }).type)).toEqual([
        'records',
        'checkpoint',
      ]);
      expect(received[1]).toMatchObject({
        type: 'checkpoint',
        sessionId: session.id,
        checkpoint: {
          sessionId: session.id,
          globalSeq: 2,
          viewKind: 'worker',
          createdAt: 4_000,
          state: { foldedThroughSeq: 2, recordCount: 2 },
        },
      });

      const fakeCheckpointSecret = `${'sk'}-live_test_1234567890abcdef`;
      const manual = await store.writeCheckpoint({
        sessionId: session.id,
        runEpoch: session.runEpoch,
        globalSeq: 2,
        viewKind: 'worker',
        state: { secret: fakeCheckpointSecret },
      });
      expect(JSON.stringify(manual.state)).not.toContain(fakeCheckpointSecret);
      expect(JSON.stringify(manual.state)).toContain('[REDACTED]');
      expect(received).toHaveLength(3);
      expect(received[2]).toMatchObject({
        type: 'checkpoint',
        sessionId: session.id,
        checkpoint: { globalSeq: 2, viewKind: 'worker' },
      });
    } finally {
      unsubscribe();
    }
  });

  test('clamps oversized usage values to MAX_SAFE_INTEGER and folds trailing records in the same batch', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 6_000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'pi',
      checkpointEveryRecords: 3,
    });

    const events: string[] = [];
    const unsubscribe = store.subscribe(session.id, (event) => {
      events.push(event.type);
    });
    try {
      const firstBatch = await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: 10,
            kind: 'usage',
            payload: {
              usage: { tokens: { input: 1e20, output: 1 } },
              context: { tokens: 1e20, contextWindow: 1e20 },
            },
          },
          {
            oarSeq: 1,
            at: 20,
            kind: 'usage',
            payload: {
              usage: { output: Number.MAX_SAFE_INTEGER },
            },
          },
          {
            oarSeq: 2,
            at: 30,
            kind: 'usage',
            payload: {
              usage: { output: 500 },
            },
          },
          input(3, 'trailing-after-checkpoint-boundary', 40),
        ],
      });
      expect(firstBatch).toMatchObject({ accepted: 4, duplicates: 0, lastGlobalSeq: 4 });
      expect(events).toEqual(['records', 'checkpoint']);

      const row = db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
      expect(row).toMatchObject({ status: 'active', nextGlobalSeq: 5 });

      const firstRead = await store.read({
        sessionId: session.id,
        viewKind: 'worker',
        limit: 10,
      });
      const parsed = streamViewCheckpointSchema.parse(firstRead.checkpoint);
      expect(parsed.globalSeq).toBe(3);
      expect(parsed.state).toMatchObject({
        foldedThroughSeq: 3,
        recordCount: 3,
        usage: {
          input: Number.MAX_SAFE_INTEGER,
          output: Number.MAX_SAFE_INTEGER,
          contextTokens: Number.MAX_SAFE_INTEGER,
          contextWindow: Number.MAX_SAFE_INTEGER,
        },
      });

      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [input(4, 'five', 50), input(5, 'six', 60)],
      });
      const secondRead = await store.read({
        sessionId: session.id,
        viewKind: 'worker',
        limit: 10,
      });
      expect(secondRead.checkpoint).toMatchObject({
        globalSeq: 6,
        state: {
          foldedThroughSeq: 6,
          recordCount: 6,
        },
      });
    } finally {
      unsubscribe();
    }
  });

  test('isolates auto-checkpoint persistence failures from committed session state and SSE records', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 7_000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'pi',
      checkpointEveryRecords: 2,
    });

    const receivedRecords: number[][] = [];
    const unsubscribe = store.subscribe(session.id, (event) => {
      if (event.type === 'records') {
        receivedRecords.push(event.records.map((r) => r.globalSeq));
      }
    });
    const origPersist = Reflect.get(store, 'persistCheckpoint');
    let threwOnce = false;
    Object.defineProperty(store, 'persistCheckpoint', {
      configurable: true,
      value(...args: unknown[]) {
        if (!threwOnce) {
          threwOnce = true;
          throw new Error('checkpoint db error');
        }
        return typeof origPersist === 'function'
          ? Reflect.apply(origPersist, this, args)
          : undefined;
      },
    });
    try {
      const res = await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [input(0, 'one', 10), input(1, 'two', 20), input(2, 'three', 30)],
      });
      expect(res).toMatchObject({ accepted: 3, duplicates: 0, lastGlobalSeq: 3 });
      expect(receivedRecords).toEqual([[1, 2, 3]]);

      const row = db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
      expect(row).toMatchObject({ status: 'active', nextGlobalSeq: 4 });

      const afterFailedCheckpoint = await store.read({
        sessionId: session.id,
        viewKind: 'worker',
        limit: 10,
      });
      expect(afterFailedCheckpoint.checkpoint).toBeNull();

      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [input(3, 'four', 40)],
      });
      const recovered = await store.read({
        sessionId: session.id,
        viewKind: 'worker',
        limit: 10,
      });
      expect(recovered.checkpoint).toMatchObject({
        globalSeq: 4,
        state: {
          foldedThroughSeq: 4,
          recordCount: 4,
        },
      });
    } finally {
      Reflect.deleteProperty(store, 'persistCheckpoint');
      unsubscribe();
    }
  });

  test('folds ACP toolCallId, title fallback, input stages, and top-level usage_update fields', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 8_000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'acp',
      checkpointEveryRecords: 5,
    });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: 10,
          kind: 'tool',
          payload: {
            event: 'tool_call',
            stage: 'started',
            toolCallId: 'acp-open',
            title: 'Read README.md',
          },
        },
        {
          oarSeq: 1,
          at: 20,
          kind: 'tool',
          payload: {
            event: 'tool_call',
            stage: 'started',
            toolCallId: 'acp-done',
            name: 'Shell',
          },
        },
        {
          oarSeq: 2,
          at: 30,
          kind: 'tool',
          payload: {
            event: 'tool_call',
            stage: 'ended',
            toolCallId: 'acp-done',
            status: 'completed',
          },
        },
        {
          oarSeq: 3,
          at: 40,
          kind: 'tool',
          payload: {
            stage: 'input',
            toolCallId: 'acp-open',
            content: 'draft input',
          },
        },
        {
          oarSeq: 4,
          at: 50,
          kind: 'usage',
          payload: {
            event: 'usage_update',
            used: 12_345,
            size: 200_000,
          },
        },
      ],
    });

    const read = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      limit: 10,
    });
    expect(read.checkpoint).toMatchObject({
      globalSeq: 5,
      viewKind: 'worker',
      state: {
        foldedThroughSeq: 5,
        recordCount: 5,
        usage: {
          contextTokens: 12_345,
          contextWindow: 200_000,
        },
        openToolCalls: [
          {
            callId: 'acp-open',
            name: 'Read README.md',
            startedSeq: 1,
            startedAt: 10,
          },
        ],
      },
    });
  });

  test('default turn-aware read snaps to whole user turn boundary when floor splits an earlier turn', async () => {
    const { db, teamId } = world();
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir, now: () => 1000 });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'pi',
      runtimeSessionId: 'pi-turn-snap',
    });
    const batch: Array<{
      kind: 'user' | 'thinking' | 'assistant';
      payload: Record<string, unknown>;
      at: number;
    }> = [];
    batch.push({ kind: 'user', payload: { text: 'turn 1' }, at: 1 });
    for (let i = 0; i < 400; i += 1) {
      batch.push({ kind: 'thinking', payload: { text: 't1' }, at: 2 + i });
    }
    batch.push({ kind: 'user', payload: { text: 'turn 2' }, at: 500 });
    for (let i = 0; i < 4700; i += 1) {
      batch.push({ kind: 'thinking', payload: { text: 't2' }, at: 501 + i });
    }
    batch.push({ kind: 'assistant', payload: { text: 'answer 2', final: true }, at: 6000 });
    for (let offset = 0; offset < batch.length; offset += 500) {
      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: batch.slice(offset, offset + 500).map((r, j) => ({ ...r, oarSeq: offset + j })),
      });
    }

    const page = await store.read({ sessionId: session.id, viewKind: 'worker' });
    expect(page.records[0]?.kind).toBe('user');
    expect(page.records[0]?.payload).toMatchObject({ text: 'turn 2' });
    expect(page.records.at(-1)?.kind).toBe('assistant');
    expect(page.nextBeforeSeq).toBe(402);
  });
});
