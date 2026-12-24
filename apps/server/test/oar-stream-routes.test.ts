import { afterEach, describe, expect, test } from 'vitest';
import { projectCoordinatorEntriesToStreamRecords } from '../src/routes/oar-streams.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  ownerHeaders,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-stream-routes';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function createSession(s: TestServer, token: string, machineId: string) {
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    session: { id: string; machineId: string | null; teamId: string };
  };
  return body.session;
}

describe('OAR stream routes', () => {
  test('machine runner creates and appends its own session; owner reads the redacted stream', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    expect(session.machineId).toBe(machineId);

    const append = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: 1,
            kind: 'assistant',
            payload: { text: 'token sk-12345678901234567890' },
          },
        ],
      }),
    });
    expect(append.status).toBe(200);
    expect(await append.json()).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 1 });

    const read = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker&afterSeq=0&limit=10`,
      {
        headers: ownerHeaders(OWNER_TOKEN),
      },
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      records: Array<{ payload: { text: string } }>;
    };
    expect(body.records).toHaveLength(1);
    expect(body.records[0]?.payload.text).not.toContain('sk-12345678901234567890');
    expect(body.records[0]?.payload.text).toContain('[REDACTED]');
  });

  test('another machine cannot append to a session it does not own', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const firstId = insertMachine(s, { name: 'first' });
    const secondId = insertMachine(s, { name: 'second' });
    const firstToken = machineToken(s, firstId);
    const secondToken = machineToken(s, secondId);
    const session = await createSession(s, firstToken, firstId);
    const response = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(secondToken),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 0, at: 1, kind: 'assistant', payload: { text: 'foreign' } }],
      }),
    });
    expect(response.status).toBe(404);
  });

  test('machine cannot create a session for another team and owner read requires auth', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const wrongTeam = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({ teamId: 'other-team', kind: 'worker', runtime: 'antigravity' }),
    });
    expect(wrongTeam.status).toBe(403);
    const unauthenticated = await s.app.request('/api/oar/sessions/session-1/records');
    expect(unauthenticated.status).toBe(401);
  });

  test('the newest page carries the whole session changes and subagents, however far back they were recorded', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    const headSha = 'a'.repeat(40);
    const early = [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: '修好登录' } },
      { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: '先查', agentPath: ['Explore'] } },
      {
        oarSeq: 2,
        at: 3,
        kind: 'tool',
        payload: { name: 'edit', callId: 'c-1', input: { file_path: 'src/login.ts' } },
      },
      {
        oarSeq: 3,
        at: 4,
        kind: 'tool',
        payload: {
          type: 'git_receipt',
          name: 'git_receipt',
          output: {
            branch: 'cairn/task-1',
            headSha,
            ahead: 1,
            files: ['src/login.ts'],
            pushed: true,
            reason: null,
          },
        },
      },
    ];
    const later = Array.from({ length: 300 }, (_, n) => ({
      oarSeq: n + 4,
      at: n + 5,
      kind: 'assistant',
      payload: { text: `第 ${n} 步` },
    }));
    for (const records of [early, later.slice(0, 150), later.slice(150)]) {
      const append = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
        method: 'POST',
        headers: machineHeaders(token),
        body: JSON.stringify({ sessionId: session.id, runEpoch: 1, records }),
      });
      expect(append.status).toBe(200);
    }

    const read = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker&limit=200`,
      {
        headers: ownerHeaders(OWNER_TOKEN),
      },
    );
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      records: Array<{ globalSeq: number }>;
      summary: {
        throughSeq: number;
        gitReceipt: { receipt: { headSha: string; files: string[] }; at: number } | null;
        subagentPaths: string[][];
        editedFiles: string[];
      };
    };
    expect(body.records[0]?.globalSeq).toBe(105);
    expect(body.summary).toEqual({
      throughSeq: 304,
      gitReceipt: { receipt: expect.objectContaining({ headSha, files: ['src/login.ts'] }), at: 4 },
      subagentPaths: [['Explore']],
      editedFiles: ['src/login.ts'],
    });
  });

  test('stream sequence gaps surface as a client-visible conflict rather than a 500', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const session = await createSession(s, token, machineId);
    const response = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [{ oarSeq: 1, at: 1, kind: 'assistant', payload: { text: 'gap' } }],
      }),
    });
    expect(response.status).toBe(409);
  });
  test('projects coordinator stream records with expected defaults', () => {
    const projected = projectCoordinatorEntriesToStreamRecords(
      [
        {
          sessionId: 'old',
          runEpoch: 9,
          globalSeq: 99,
          oarSeq: 0,
          at: 1000,
          kind: 'assistant',
          payload: { text: 'hello' },
        },
      ],
      { sessionId: 'coord-1' },
    );
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      sessionId: 'coord-1',
      runEpoch: 1,
      globalSeq: 1,
      oarSeq: 0,
    });
  });
});
