import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  computerCall,
  coordinatorInput,
  session,
} from '../src/db/schema.js';
import { bootServer, issueApiKey, req, type TestServer } from './helpers.js';

const TOKEN = 'cairn-drain-status-test-token-0123456789';
const authHeaders = { authorization: `Bearer ${TOKEN}` };
const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function reqWith(
  s: TestServer,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

describe('GET /api/server/drain-status', () => {
  test('requires authentication when token auth is enabled and returns zero counts when idle', async () => {
    const s = bootServer({ authToken: TOKEN });
    servers.push(s);

    expect((await req(s.app, 'GET', '/api/server/drain-status')).status).toBe(401);

    const res = await reqWith(s, 'GET', '/api/server/drain-status', authHeaders);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      coordinatorTurns: 0,
      workerSessions: 0,
      computerCalls: 0,
      total: 0,
    });
  });

  test('counts active coordinator turns, live worker/helper sessions, and active computer calls with zero cooldown', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const now = Date.now();

    s.db
      .insert(chief)
      .values([
        { id: 'ch-1a', userId: s.user.id, teamId: s.team.id, createdAt: now },
        { id: 'ch-1b', userId: s.user.id, teamId: s.team.id, createdAt: now },
        { id: 'ch-1c', userId: s.user.id, teamId: s.team.id, createdAt: now },
      ])
      .run();

    s.db
      .insert(chiefThread)
      .values([
        {
          id: 'ct-active',
          chiefId: 'ch-1a',
          userId: s.user.id,
          teamId: s.team.id,
          title: 'Active Turn',
          activeRun: { phase: 'chief' },
          lastTurnAt: now,
          createdAt: now,
          updatedAt: now,
          sessionId: 'ct-active',
          sessionOpenedAt: now,
        },
        {
          id: 'ct-recent-idle',
          chiefId: 'ch-1b',
          userId: s.user.id,
          teamId: s.team.id,
          title: 'Just Finished',
          activeRun: null,
          lastTurnAt: now,
          createdAt: now,
          updatedAt: now,
          sessionId: 'ct-recent-idle',
          sessionOpenedAt: now,
        },
        {
          id: 'ct-archived',
          chiefId: 'ch-1c',
          userId: s.user.id,
          teamId: s.team.id,
          title: 'Archived',
          activeRun: { phase: 'chief' },
          archivedAt: now,
          createdAt: now,
          updatedAt: now,
          sessionId: 'ct-archived',
          sessionOpenedAt: now,
        },
      ])
      .run();

    s.db
      .insert(chiefMessage)
      .values({
        id: 'cm-recent',
        threadId: 'ct-recent-idle',
        role: 'assistant',
        content: 'done',
        createdAt: now,
      })
      .run();

    s.db
      .insert(coordinatorInput)
      .values({
        id: 'ci-pending',
        threadId: 'ct-recent-idle',
        stepId: 'step-1',
        kind: 'steer',
        ownerMessageIds: ['cm-recent'],
        content: 'follow-up',
        state: 'pending',
        createdAt: now,
      })
      .run();

    s.db
      .insert(session)
      .values([
        {
          id: 'sess-worker-active',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          status: 'active',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-helper-opening',
          teamId: s.team.id,
          kind: 'helper',
          runtime: 'codex',
          status: 'opening',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-worker-idle',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          status: 'warm_idle',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-coordinator-active',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'codex',
          status: 'active',
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const apiKey = await issueApiKey(s);
    const enrollRes = await reqWith(
      s,
      'POST',
      '/api/machine/enroll',
      { authorization: `Bearer ${apiKey}` },
      { teamId: s.team.id, name: 'mac-local', cliVersion: '0.2.3' },
    );
    expect(enrollRes.status).toBe(200);
    const { machineId } = (await enrollRes.json()) as { machineId: string };

    s.db
      .insert(computerCall)
      .values([
        {
          id: 'cc-running',
          teamId: s.team.id,
          stepId: 'step-1',
          toolCallId: 'tc-1',
          machineId,
          tool: 'bash',
          replaySafe: true,
          params: {},
          state: 'running',
          createdAt: now,
          deadlineAt: now + 60_000,
        },
        {
          id: 'cc-takeover',
          teamId: s.team.id,
          stepId: 'step-2',
          toolCallId: 'tc-2',
          machineId,
          tool: 'request_takeover',
          replaySafe: true,
          params: {},
          state: 'running',
          createdAt: now,
          deadlineAt: now + 60_000,
        },
      ])
      .run();

    const busyRes = await req(s.app, 'GET', '/api/server/drain-status');
    expect(busyRes.status).toBe(200);
    expect(await busyRes.json()).toEqual({
      coordinatorTurns: 2,
      workerSessions: 2,
      computerCalls: 1,
      total: 5,
    });
  });

  test('drops immediately to total 0 after activity finishes (no 5-minute cooldown)', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const now = Date.now();

    s.db
      .insert(chief)
      .values({ id: 'ch-2', userId: s.user.id, teamId: s.team.id, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'ct-done',
        chiefId: 'ch-2',
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Finished Just Now',
        activeRun: null,
        lastTurnAt: now,
        createdAt: now,
        updatedAt: now,
        sessionId: 'ct-done',
        sessionOpenedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'cm-just-now',
        threadId: 'ct-done',
        role: 'assistant',
        content: 'completed',
        createdAt: now,
      })
      .run();

    const versionBody = (await (await req(s.app, 'GET', '/api/server/version')).json()) as {
      busy: boolean;
    };
    expect(versionBody.busy).toBe(true);

    const drainRes = await req(s.app, 'GET', '/api/server/drain-status');
    expect(drainRes.status).toBe(200);
    expect(await drainRes.json()).toEqual({
      coordinatorTurns: 0,
      workerSessions: 0,
      computerCalls: 0,
      total: 0,
    });
  });
});
