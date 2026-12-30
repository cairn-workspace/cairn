import { MACHINE_API_ROUTES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, session as sessionTable, team } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  readWorkerHistory,
  searchWorkerHistory,
  WORKER_HISTORY_TRUST,
} from '../src/services/oar/worker-history.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function seedMachine(s: TestServer, name: string, teamId = s.team.id) {
  const id = insertMachine(s, { name });
  const token = `tok-${id}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(token), teamId })
    .where(eq(machine.id, id))
    .run();
  return { id, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

function seedWorkerSession(
  s: TestServer,
  opts: { machineId: string; teamId?: string; runEpoch?: number },
): string {
  const id = newRecordId();
  const ts = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: opts.teamId ?? s.team.id,
      machineId: opts.machineId,
      kind: 'worker',
      runtime: 'codex',
      status: 'active',
      runEpoch: opts.runEpoch ?? 1,
      epochCursors: {},
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  return id;
}

describe('worker read-only historical transcript lookup (#8577)', () => {
  test('compacted worker searches and reads pre-compaction turns and tool artifacts from its own OAR stream store', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'history-runner');
    const sessionId = seedWorkerSession(s, { machineId: runner.id, runEpoch: 1 });
    const store = oarStreamStoreOf(s.ctx);
    const baseAt = nowMs();

    await store.append({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: baseAt,
          kind: 'user',
          payload: { text: 'Investigate the Quasar billing migration drift in ledger-v2.' },
        },
        {
          oarSeq: 1,
          at: baseAt + 10,
          kind: 'tool',
          payload: {
            name: 'attach_file',
            arguments: { path: 'reports/quasar-ledger-diff.json' },
            result: 'Artifact uploaded: quasar-ledger-diff.json (42 mismatched rows)',
          },
        },
        {
          oarSeq: 2,
          at: baseAt + 20,
          kind: 'assistant',
          payload: { text: 'Found 42 mismatched Quasar rows; writing rollback patch next.' },
        },
        {
          oarSeq: 3,
          at: baseAt + 30,
          kind: 'lifecycle',
          payload: { event: 'compaction_completed', summary: 'Compacted context at turn 3' },
        },
      ],
    });

    s.db.update(sessionTable).set({ runEpoch: 2 }).where(eq(sessionTable.id, sessionId)).run();
    await store.append({
      sessionId,
      runEpoch: 2,
      records: [
        {
          oarSeq: 0,
          at: baseAt + 40,
          kind: 'assistant',
          payload: { text: 'Resumed after compaction; verifying rollback patch.' },
        },
      ],
    });

    const searchRes = await s.app.request(MACHINE_API_ROUTES.oarHistorySearch, {
      method: 'POST',
      headers: runner.headers,
      body: JSON.stringify({
        sessionId,
        runEpoch: 2,
        query: 'QUASAR mismatched',
      }),
    });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      trust: string;
      sessionId: string;
      hits: {
        seq: number;
        runEpoch: number;
        kind: string;
        snippet: string;
        preCompaction?: true;
      }[];
      truncated: boolean;
      nextBeforeSeq: number | null;
    };
    expect(searchBody.trust).toBe(WORKER_HISTORY_TRUST);
    expect(searchBody.sessionId).toBe(sessionId);
    expect(searchBody.truncated).toBe(false);
    expect(searchBody.hits.map((h) => h.seq)).toEqual([3, 2]);
    expect(searchBody.hits.every((h) => h.preCompaction === true)).toBe(true);
    expect(searchBody.hits[1]?.kind).toBe('tool');
    expect(searchBody.hits[1]?.snippet).toContain('quasar-ledger-diff.json');

    const readRes = await s.app.request(MACHINE_API_ROUTES.oarHistoryRead, {
      method: 'POST',
      headers: runner.headers,
      body: JSON.stringify({
        sessionId,
        runEpoch: 2,
        seqs: [2, 3],
        maxChars: 35,
      }),
    });
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as {
      trust: string;
      sessionId: string;
      entries: {
        seq: number;
        kind: string;
        content: string;
        totalChars: number;
        nextOffset: number | null;
        preCompaction?: true;
      }[];
    };
    expect(readBody.trust).toBe(WORKER_HISTORY_TRUST);
    expect(readBody.entries).toHaveLength(2);
    expect(readBody.entries[0]?.seq).toBe(2);
    expect(readBody.entries[0]?.preCompaction).toBe(true);
    expect(readBody.entries[0]?.content.length).toBe(35);
    expect(readBody.entries[0]?.nextOffset).toBe(35);

    const page2 = readWorkerHistory(
      s.db,
      store,
      { teamId: s.team.id, sessionId, machineId: runner.id },
      { seqs: [2], offset: 35, maxChars: 200 },
    );
    expect(page2.entries[0]?.content).toContain('quasar-ledger-diff.json');
    expect(page2.entries[0]?.nextOffset).toBeNull();

    const browse = readWorkerHistory(
      s.db,
      store,
      { teamId: s.team.id, sessionId, machineId: runner.id },
      { beforeSeq: 5, limit: 2 },
    );
    expect(browse.entries.map((e) => e.seq)).toEqual([4, 3]);
    expect(browse.nextBeforeSeq).toBe(3);
  });

  test('enforces strict session, machine, and team scope isolation', async () => {
    const s = bootServer();
    const runnerA = seedMachine(s, 'runner-a');
    const runnerB = seedMachine(s, 'runner-b');
    const otherTeamId = newRecordId();
    s.db.insert(team).values({ id: otherTeamId, name: 'Other Team', createdAt: nowMs() }).run();
    const otherTeamRunner = seedMachine(s, 'other-team-runner', otherTeamId);

    const sessionA = seedWorkerSession(s, { machineId: runnerA.id });
    const sessionB = seedWorkerSession(s, { machineId: runnerB.id });
    const otherTeamSession = seedWorkerSession(s, {
      machineId: otherTeamRunner.id,
      teamId: otherTeamId,
    });
    const store = oarStreamStoreOf(s.ctx);
    const ts = nowMs();

    await store.append({
      sessionId: sessionB,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: ts,
          kind: 'assistant',
          payload: { text: 'Confidential alpha-beta-gamma' },
        },
      ],
    });
    await store.append({
      sessionId: otherTeamSession,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: ts, kind: 'assistant', payload: { text: 'Other team secret-omega' } },
      ],
    });

    const crossMachineSearch = await s.app.request(MACHINE_API_ROUTES.oarHistorySearch, {
      method: 'POST',
      headers: runnerA.headers,
      body: JSON.stringify({ sessionId: sessionB, runEpoch: 1, query: 'alpha-beta-gamma' }),
    });
    expect(crossMachineSearch.status).toBe(404);

    const crossTeamRead = await s.app.request(MACHINE_API_ROUTES.oarHistoryRead, {
      method: 'POST',
      headers: runnerA.headers,
      body: JSON.stringify({ sessionId: otherTeamSession, runEpoch: 1, seqs: [1] }),
    });
    expect(crossTeamRead.status).toBe(404);

    const ownSearch = await s.app.request(MACHINE_API_ROUTES.oarHistorySearch, {
      method: 'POST',
      headers: runnerA.headers,
      body: JSON.stringify({ sessionId: sessionA, runEpoch: 1, query: 'alpha-beta-gamma' }),
    });
    expect(ownSearch.status).toBe(200);
    expect(((await ownSearch.json()) as { hits: unknown[] }).hits).toEqual([]);
  });

  test('redacts secrets in both search snippets and read entries and rejects invalid inputs', async () => {
    const s = bootServer();
    const runner = seedMachine(s, 'redact-runner');
    const sessionId = seedWorkerSession(s, { machineId: runner.id });
    const store = oarStreamStoreOf(s.ctx);
    const leakedApiKey = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz1234567890'].join('-');
    const leakedGhToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz1234'].join('_');

    await store.append({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: nowMs(),
          kind: 'tool',
          payload: {
            name: 'bash',
            result: `Exported marker-redaction-check key=${leakedApiKey} gh=${leakedGhToken}`,
          },
        },
      ],
    });

    const found = searchWorkerHistory(
      s.db,
      store,
      { teamId: s.team.id, sessionId, machineId: runner.id },
      { query: 'marker-redaction-check' },
    );
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0]?.snippet).not.toContain(leakedApiKey);
    expect(found.hits[0]?.snippet).not.toContain(leakedGhToken);

    const read = readWorkerHistory(
      s.db,
      store,
      { teamId: s.team.id, sessionId, machineId: runner.id },
      { seqs: [1] },
    );
    expect(read.entries).toHaveLength(1);
    expect(read.entries[0]?.content).not.toContain(leakedApiKey);
    expect(read.entries[0]?.content).not.toContain(leakedGhToken);
    expect(read.entries[0]?.content).toContain('marker-redaction-check');

    const badSearch = await s.app.request(MACHINE_API_ROUTES.oarHistorySearch, {
      method: 'POST',
      headers: runner.headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, query: '   ' }),
    });
    expect(badSearch.status).toBe(400);

    const badRead = await s.app.request(MACHINE_API_ROUTES.oarHistoryRead, {
      method: 'POST',
      headers: runner.headers,
      body: JSON.stringify({ sessionId, runEpoch: 1 }),
    });
    expect(badRead.status).toBe(400);

    s.db.update(sessionTable).set({ runEpoch: 3 }).where(eq(sessionTable.id, sessionId)).run();
    const staleEpoch = await s.app.request(MACHINE_API_ROUTES.oarHistorySearch, {
      method: 'POST',
      headers: runner.headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, query: 'marker-redaction-check' }),
    });
    expect(staleEpoch.status).toBe(409);
  });
});
