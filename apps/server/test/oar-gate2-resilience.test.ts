import { spawn } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { machine as machineTable, session as sessionTable } from '../src/db/schema.js';
import { sweepOfflineRunners } from '../src/machines/runner-offline.js';
import { readOarStreamFileRecords } from '../src/runtime/oar/oar-stream-file-io.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import type { OarWorkerDispatchDeps } from '../src/runtime/oar/oar-worker-dispatch-deps.js';
import { bootServer, insertMachine } from './helpers.js';
import { createEphemeralSecretBox } from './test-secret-box.js';

const dirs: string[] = [];
function tempHome(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const SERVER_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(SERVER_ROOT, 'src');

function frame(oarSeq: number, text: string) {
  return { oarSeq, at: oarSeq + 10, kind: 'assistant' as const, payload: { text } };
}

function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (existsSync(path)) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${path}`));
      setTimeout(poll, 20);
    };
    poll();
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** PIDs (other than ours) whose cwd or command line points into the private home. */
function livePidsUnder(dir: string): number[] {
  let roots = [dir];
  try {
    roots = [...roots, realpathSync(dir)];
  } catch {
    // dir may have been removed; the literal root still covers our fixtures.
  }
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cwd = readlinkSync(`/proc/${name}/cwd`).replace(/ \(deleted\)$/, '');
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ');
      if (
        roots.some((root) => cwd === root || cwd.startsWith(`${root}/`) || cmdline.includes(dir))
      ) {
        pids.push(pid);
      }
    } catch {
      // Process exited between listing and reading.
    }
  }
  return pids;
}

interface WriterState {
  sessionId: string;
  teamId: string;
  nativeSessionId: string;
  ackedGlobalSeq: number;
  unackedBuffer: Array<{
    runEpoch: number;
    oarSeq: number;
    at: number;
    kind: 'assistant';
    payload: { text: string };
    globalSeq: number;
  }>;
}

describe('Gate 2 — extreme resilience', () => {
  test('SIGKILL mid-run then restart replays unackedBuffer with zero lost/duplicate frames and no false failure', async () => {
    const home = tempHome('gate2-kill-');
    const streamsDir = join(home, 'streams');
    const dbPath = join(home, 'server.db');
    const statePath = join(home, 'runner-state.json');

    // A real subprocess owns the real SQLite file and the real ~/.cairn/streams/*.jsonl.
    // It appends two acked frames, then leaves a torn tail (as a SIGKILL mid-append would)
    // while the runner still holds frames 2 and 3 unacked in its buffer.
    const writerScript = `
      import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
      const { openDbWithHandle } = await import(${JSON.stringify(join(SRC, 'db/client.js'))});
      const { seed } = await import(${JSON.stringify(join(SRC, 'db/seed.js'))});
      const { OarStreamStore } = await import(${JSON.stringify(join(SRC, 'runtime/oar/oar-stream-store.js'))});
      const opened = openDbWithHandle(${JSON.stringify(dbPath)});
      const teamId = seed(opened.db).team.id;
      const store = new OarStreamStore({ db: opened.db, streamsDir: ${JSON.stringify(streamsDir)}, now: () => 1000 });
      const frame = (oarSeq, text) => ({ oarSeq, at: oarSeq + 10, kind: 'assistant', payload: { text } });
      const session = await store.createSession({
        teamId, kind: 'worker', runtime: 'antigravity', runtimeSessionId: 'native-gate2-1',
      });
      await store.append({ sessionId: session.id, runEpoch: 1, records: [frame(0, 'frame-0'), frame(1, 'frame-1')] });
      // A torn final line: the append was interrupted before the record became durable.
      const streamPath = ${JSON.stringify(streamsDir)} + '/' + session.id + '.jsonl';
      appendFileSync(streamPath, '{"v":1,"sessionId":"' + session.id + '","runEpoch":1,"oarSeq":2,');
      writeFileSync(${JSON.stringify(`${statePath}.partial`)}, JSON.stringify({
        sessionId: session.id,
        teamId,
        nativeSessionId: 'native-gate2-1',
        ackedGlobalSeq: 2,
        unackedBuffer: [frame(2, 'frame-2'), frame(3, 'frame-3')].map((f, i) => ({ ...f, runEpoch: 1, globalSeq: 3 + i })),
      }));
      renameSync(${JSON.stringify(`${statePath}.partial`)}, ${JSON.stringify(statePath)});
      setInterval(() => {}, 1000);
    `;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', writerScript],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let childOutput = '';
    child.stdout?.on('data', (chunk: Buffer) => (childOutput += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (childOutput += chunk.toString()));
    const childDone = new Promise<{ code: number | null; signal: string | null }>(
      (resolve, reject) => {
        child.on('error', reject);
        child.on('exit', (code, signal) => resolve({ code, signal }));
      },
    );

    try {
      await waitForFile(statePath);
    } catch (error) {
      child.kill('SIGKILL');
      throw new Error(`${String(error)}: ${childOutput}`);
    }
    child.kill('SIGKILL');
    const killed = await childDone;
    expect(killed).toMatchObject({ signal: 'SIGKILL' });

    const state = JSON.parse(readFileSync(statePath, 'utf8')) as WriterState;
    const opened = openDbWithHandle(dbPath);
    try {
      const { OarStreamStore } = await import('../src/runtime/oar/oar-stream-store.js');
      const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 2000 });

      // Startup reconciliation runs before the runner reconnects. An already-active
      // task must never be misclassified as failed merely because the hub is cold.
      const reconciled = store.reconcileOpeningSessions({
        kind: 'worker',
        teamId: state.teamId,
        isMachineConnected: () => false,
      });
      expect(reconciled).toEqual([]);
      const afterKill = opened.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, state.sessionId))
        .get();
      expect(afterKill).toMatchObject({
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 3,
        runtimeSessionId: 'native-gate2-1',
      });

      const replayRecords = state.unackedBuffer.map(({ oarSeq, at, kind, payload }) => ({
        oarSeq,
        at,
        kind,
        payload,
      }));
      // The torn tail is healed and the runner's unacked records are accepted once.
      const replay = await store.append({
        sessionId: state.sessionId,
        runEpoch: 1,
        records: replayRecords,
      });
      expect(replay).toMatchObject({ accepted: 2, duplicates: 0, lastGlobalSeq: 4 });

      // Reconnect replay is idempotent: the same frames are duplicates, not new frames.
      const again = await store.append({
        sessionId: state.sessionId,
        runEpoch: 1,
        records: replayRecords,
      });
      expect(again).toMatchObject({ accepted: 0, duplicates: 2, lastGlobalSeq: 4 });

      // A resumed epoch restarts oarSeq at zero while globalSeq continues monotonically.
      // The server allocates the epoch when it dispatches the resume; the Runner only adopts it.
      store.setRunEpoch(state.sessionId, 2);
      const resumed = await store.append({
        sessionId: state.sessionId,
        runEpoch: 2,
        records: [frame(0, 'epoch-2')],
      });
      expect(resumed).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 5 });

      const read = await store.read({
        sessionId: state.sessionId,
        viewKind: 'worker',
        afterSeq: 0,
        limit: 100,
      });
      expect(
        read.records.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq]),
      ).toEqual([
        [1, 0, 1],
        [1, 1, 2],
        [1, 2, 3],
        [1, 3, 4],
        [2, 0, 5],
      ]);
      expect(read.records.map((record) => (record.payload as { text: string }).text)).toEqual([
        'frame-0',
        'frame-1',
        'frame-2',
        'frame-3',
        'epoch-2',
      ]);
      expect(new Set(read.records.map((record) => record.globalSeq)).size).toBe(5);

      // The on-disk JSONL is the authority: well-formed, contiguous, no torn tail.
      const fileRecords = readOarStreamFileRecords(streamsDir, state.sessionId);
      expect(fileRecords.map((record) => record.globalSeq)).toEqual([1, 2, 3, 4, 5]);
      const rows = readFileSync(join(streamsDir, `${state.sessionId}.jsonl`), 'utf8')
        .trim()
        .split('\n');
      expect(rows.every((line) => line.endsWith('}'))).toBe(true);

      const restarted = opened.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, state.sessionId))
        .get();
      expect(restarted).toMatchObject({
        status: 'active',
        runEpoch: 2,
        nextGlobalSeq: 6,
        runtimeSessionId: 'native-gate2-1',
      });
    } finally {
      opened.close();
    }
  }, 25_000);

  test('a SIGKILL between JSONL append and DB status update keeps a streaming task honest, never failed', async () => {
    const home = tempHome('gate2-crash-window-');
    const streamsDir = join(home, 'streams');
    const opened = openDbWithHandle(join(home, 'server.db'));
    try {
      const { OarStreamStore } = await import('../src/runtime/oar/oar-stream-store.js');
      const { oarStreamPath } = await import('../src/runtime/oar/oar-stream-store.js');
      const { seed } = await import('../src/db/seed.js');
      const teamId = seed(opened.db).team.id;
      const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
      const session = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
        runtimeSessionId: 'native-crash-window',
      });

      // The writer was SIGKILLed after appendFileSync but before the DB status update:
      // the JSONL already proves the runner streamed, while the row still says `opening`.
      writeFileSync(
        oarStreamPath(streamsDir, session.id),
        `${JSON.stringify({
          v: 1,
          sessionId: session.id,
          runEpoch: 1,
          oarSeq: 0,
          globalSeq: 1,
          at: 10,
          kind: 'assistant',
          payload: { text: 'streamed-before-crash' },
        })}\n`,
      );

      const reconciled = store.reconcileOpeningSessions({
        kind: 'worker',
        teamId,
        isMachineConnected: () => false,
      });
      expect(reconciled).toEqual([]);
      const during = opened.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, session.id))
        .get();
      expect(during?.status).not.toBe('failed');

      // The runner reconnects and replays; the already-durable frame is a duplicate and
      // the continuation advances globalSeq without resurrecting a `failed` status.
      const replay = await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [frame(0, 'streamed-before-crash')],
      });
      expect(replay).toMatchObject({ accepted: 0, duplicates: 1, lastGlobalSeq: 1 });
      const continued = await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [frame(1, 'after-crash')],
      });
      expect(continued).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
      const after = opened.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, session.id))
        .get();
      expect(after).toMatchObject({ status: 'active', runEpoch: 1, nextGlobalSeq: 3 });
      expect(
        readOarStreamFileRecords(streamsDir, session.id).map((record) => record.globalSeq),
      ).toEqual([1, 2]);
    } finally {
      opened.close();
    }
  }, 15_000);

  test('lid sleep parks honestly and reconnect resumes the next epoch with zero orphan children', async () => {
    const home = tempHome('gate2-lid-');
    const dbPath = join(home, 'server.db');
    const opened = openDbWithHandle(dbPath);
    const s = bootServer({ db: opened.db, homeDir: home });
    const machineId = insertMachine(s, { name: 'gate2-runner' });

    // A real detached runner process tree holding the session's scratch cwd.
    const rootMarker = join(home, 'runner.pid');
    const grandchildMarker = join(home, 'runner-child.pid');
    const runnerScript = `
      import { spawn } from 'node:child_process';
      import { renameSync, writeFileSync } from 'node:fs';
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      writeFileSync(${JSON.stringify(rootMarker)}, String(process.pid));
      writeFileSync(${JSON.stringify(`${grandchildMarker}.partial`)}, String(child.pid));
      renameSync(${JSON.stringify(`${grandchildMarker}.partial`)}, ${JSON.stringify(grandchildMarker)});
      setInterval(() => {}, 1000);
    `;
    const runner = spawn(process.execPath, ['--input-type=module', '-e', runnerScript], {
      cwd: home,
      detached: true,
      stdio: 'ignore',
    });
    await waitForFile(grandchildMarker);
    const rootPid = Number(readFileSync(rootMarker, 'utf8'));
    const grandchildPid = Number(readFileSync(grandchildMarker, 'utf8'));
    expect(alive(rootPid)).toBe(true);
    expect(alive(grandchildPid)).toBe(true);
    expect(livePidsUnder(home).length).toBeGreaterThanOrEqual(2);

    const { oarStreamStoreOf } = await import('../src/routes/oar-streams.js');
    const store = oarStreamStoreOf(s.ctx);
    const session = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
      runtimeSessionId: 'native-lid-1',
    });
    store.writeSessionMetadata(session.id, { prompt: 'continue the task', projectId: null });
    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [frame(0, 'before-lid-sleep')],
    });
    const events: Array<Parameters<Parameters<typeof s.machineHub.subscribeMachine>[2]>[0]> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });

    // Lid sleep: the socket drops and the machine goes stale past the offline grace.
    release();
    s.db
      .update(machineTable)
      .set({ online: false, lastSeenAt: 1_000 })
      .where(eq(machineTable.id, machineId))
      .run();
    sweepOfflineRunners(s.svc, 1_000 + 2 * 60_000 + 1);
    const parked = s.db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
    expect(parked).toMatchObject({
      status: 'parked_offline',
      runEpoch: 1,
      runtimeSessionId: 'native-lid-1',
    });

    // The lid closes: the runner's native process tree is torn down. A group kill must
    // leave no descendant behind holding the session's scratch cwd.
    if (runner.pid !== undefined) process.kill(-runner.pid, 'SIGTERM');
    for (let i = 0; i < 100 && (alive(rootPid) || alive(grandchildPid)); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(alive(rootPid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
    expect(livePidsUnder(home)).toEqual([]);

    // Reconnect: presence (new boot, empty held) redispatches lost active/parked worker at epoch+1.
    s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, machineId)).run();
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    sweepOfflineRunners(s.svc, 1_000 + 2 * 60_000 + 2);
    const { reconcileOarWorkerPresence } = await import(
      '../src/runtime/oar/oar-worker-dispatch.js'
    );
    reconcileOarWorkerPresence(
      {
        db: s.db,
        machineHub: s.machineHub,
        store,
        teamId: s.team.id,
        secretBox: s.secretBox,
      },
      { machineId, bootId: 'boot-2', held: [] },
    );
    const resumed = s.db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
    expect(resumed).toMatchObject({
      status: 'opening',
      runEpoch: 2,
      runtimeSessionId: 'native-lid-1',
    });
    const dispatches = events.filter((event) => event.type === 'oar.worker');
    expect(dispatches.length).toBeGreaterThanOrEqual(1);
    expect(dispatches[0]).toMatchObject({
      runEpoch: 2,
      sessionId: session.id,
    });

    // Frame continuity is preserved across the redispatch boundary.
    const continued = await store.append({
      sessionId: session.id,
      runEpoch: 2,
      records: [frame(0, 'after-reconnect')],
    });
    expect(continued).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 2 });
    const records = readOarStreamFileRecords(join(home, 'streams'), session.id);
    expect(records.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [1, 0, 1],
      [2, 0, 2],
    ]);

    s.dispose();
    opened.close();
  }, 25_000);

  test('unconfirmed input is resent on hello after delivery timeout (s43)', async () => {
    const { relayOarWorkerInput, resendUnconfirmedOarWorkerInputsForMachine } = await import(
      '../src/runtime/oar/oar-worker-dispatch.js'
    );

    const home = tempHome('s43-input-');
    const dbPath = join(home, 'server.db');
    const opened = openDbWithHandle(dbPath);
    const { seed } = await import('../src/db/seed.js');
    const teamId = seed(opened.db).team.id;
    const machineId = 'machine-1';
    const sessionId = 'sess-1';
    const now = 1_000;
    opened.db
      .insert(machineTable)
      .values({
        id: machineId,
        teamId,
        name: 'm1',
        kind: 'remote',
        online: true,
        capabilities: null,
        lastSeenAt: now,
      })
      .run();
    opened.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId,
        kind: 'worker',
        status: 'active',
        runtime: 'acp',
        runEpoch: 1,
        machineId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const sent: unknown[] = [];
    const deps: OarWorkerDispatchDeps = {
      db: opened.db,
      machineHub: {
        isConnected: (id: string) => id === machineId,
        sendToMachine: (_id: string, event: unknown) => {
          sent.push(event);
          return true;
        },
      },
      store: new OarStreamStore({ db: opened.db, streamsDir: tempHome('cairn-gate2-store-') }),
      teamId,
      secretBox: createEphemeralSecretBox(),
    };

    await relayOarWorkerInput(deps, sessionId, { text: 'hello', clientMessageId: 'cm-1' });
    expect(sent).toHaveLength(1);

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_000);
    try {
      await resendUnconfirmedOarWorkerInputsForMachine(deps, machineId);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        type: 'oar.worker.input',
        sessionId,
        runEpoch: 1,
        text: 'hello',
        clientMessageId: 'cm-1',
      });
    } finally {
      nowSpy.mockRestore();
    }

    opened.close();
  }, 15_000);

  test('regular presence heartbeat never double-sends live steer and delayed resend preserves origin and interrupt', async () => {
    const {
      drainQueuedOarFollowupsForMachine,
      relayOarWorkerInput,
      resendUnconfirmedOarWorkerInputsForMachine,
    } = await import('../src/runtime/oar/oar-worker-dispatch.js');

    const home = tempHome('s43-single-resend-');
    const dbPath = join(home, 'server.db');
    const opened = openDbWithHandle(dbPath);
    const { seed } = await import('../src/db/seed.js');
    const teamId = seed(opened.db).team.id;
    const machineId = 'machine-single-resend';
    const sessionId = 'sess-single-resend';
    const now = 1_000;
    opened.db
      .insert(machineTable)
      .values({
        id: machineId,
        teamId,
        name: 'm-single',
        kind: 'remote',
        online: true,
        capabilities: null,
        lastSeenAt: now,
      })
      .run();
    opened.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId,
        kind: 'worker',
        status: 'active',
        runtime: 'acp',
        runEpoch: 1,
        machineId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const sent: Array<Record<string, unknown>> = [];
    const deps: OarWorkerDispatchDeps = {
      db: opened.db,
      machineHub: {
        isConnected: (id: string) => id === machineId,
        sendToMachine: (_id: string, event: unknown) => {
          sent.push(event as Record<string, unknown>);
          return true;
        },
      },
      store: new OarStreamStore({ db: opened.db, streamsDir: tempHome('cairn-single-store-') }),
      teamId,
      secretBox: createEphemeralSecretBox(),
    };

    await relayOarWorkerInput(
      deps,
      sessionId,
      { text: 'urgent steer', clientMessageId: 'cm-single-1', arrival: 'interrupt' },
      { origin: 'coordinator' },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'oar.worker.input',
      clientMessageId: 'cm-single-1',
      origin: { kind: 'user', source: 'coordinator' },
      interrupt: true,
    });

    // Immediate presence sweep must not double-send the already relayed live input.
    await resendUnconfirmedOarWorkerInputsForMachine(deps, machineId);
    await drainQueuedOarFollowupsForMachine(deps, machineId);
    expect(sent).toHaveLength(1);

    // After delivery timeout, single resend channel retries once preserving origin and interrupt.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_000);
    try {
      await resendUnconfirmedOarWorkerInputsForMachine(deps, machineId);
      await drainQueuedOarFollowupsForMachine(deps, machineId);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        type: 'oar.worker.input',
        sessionId,
        runEpoch: 1,
        text: 'urgent steer',
        clientMessageId: 'cm-single-1',
        origin: { kind: 'user', source: 'coordinator' },
        interrupt: true,
      });
    } finally {
      nowSpy.mockRestore();
    }

    opened.close();
  }, 15_000);

  test('daemon restarts separated by epoch progress redispatch while consecutive zero-progress losses still interrupt (s218)', async () => {
    const home = tempHome('s218-loss-reset-');
    const dbPath = join(home, 'server.db');
    const opened = openDbWithHandle(dbPath);
    const { seed } = await import('../src/db/seed.js');
    const teamId = seed(opened.db).team.id;
    const machineId = 'machine-s218-restart';
    const now = 1_000;
    opened.db
      .insert(machineTable)
      .values({
        id: machineId,
        teamId,
        name: 'm-s218',
        kind: 'runner',
        online: true,
        capabilities: null,
        lastSeenAt: now,
      } as typeof machineTable.$inferInsert)
      .run();

    const store = new OarStreamStore({
      db: opened.db,
      streamsDir: join(home, 'streams'),
      now: () => now,
    });
    const created = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'codex',
      machineId,
    });
    const sessionId = created.id;
    store.writeSessionMetadata(sessionId, {
      prompt: 'Finish cross-stack task cleanly',
      projectId: null,
    });
    await store.append({
      sessionId,
      runEpoch: 1,
      records: [frame(0, 'epoch-1-progress')],
    });
    await store.updateSessionStatus({ sessionId, status: 'active' });

    const sent: unknown[] = [];
    const { reconcileOarWorkerPresence } = await import(
      '../src/runtime/oar/oar-worker-dispatch.js'
    );
    const deps: Parameters<typeof reconcileOarWorkerPresence>[0] = {
      db: opened.db,
      machineHub: {
        isConnected: (id: string) => id === machineId,
        sendToMachine: (_id, event) => {
          sent.push(event);
          return true;
        },
      },
      store,
      teamId,
      secretBox: { seal: () => '', open: () => '' },
    };

    reconcileOarWorkerPresence(deps, { machineId, bootId: 'boot-s218-1', held: [] });
    let row = opened.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row).toMatchObject({ status: 'opening', runEpoch: 2, dispatchLossCount: 1 });
    expect(sent).toHaveLength(1);

    await store.append({
      sessionId,
      runEpoch: 2,
      records: [frame(0, 'epoch-2-progress')],
    });

    reconcileOarWorkerPresence(deps, { machineId, bootId: 'boot-s218-2', held: [] });
    row = opened.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row).toMatchObject({ status: 'opening', runEpoch: 3, dispatchLossCount: 1 });
    expect(sent).toHaveLength(2);

    await store.updateSessionStatus({ sessionId, status: 'active' });
    reconcileOarWorkerPresence(deps, { machineId, bootId: 'boot-s218-3', held: [] });
    row = opened.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row).toMatchObject({ status: 'interrupted', runEpoch: 3, dispatchLossCount: 2 });

    const warm = await store.updateSessionStatus({ sessionId, status: 'warm_idle' });
    expect(warm.dispatchLossCount).toBe(0);

    opened.close();
  }, 15_000);
});
