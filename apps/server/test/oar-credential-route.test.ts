import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, session as sessionTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { createClaudeSubscription } from '../src/services/claude-subscriptions.js';
import { dispatchOarWorker } from '../src/services/oar-worker-dispatch.js';
import { bootServer, insertMachine, seedSessionRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-credential-route';
const CLAUDE_TOKEN = 'sk-ant-oat01-credential-route-secret-value-99999999999999999999999999999';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setMachineToken(s: TestServer, machineId: string, token: string): void {
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
}

function postCredential(s: TestServer, token: string, body: Record<string, unknown>) {
  return s.app.request('/api/machine/oar/credential', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ requestId: `cred-${Math.random().toString(36).slice(2)}`, ...body }),
  });
}

describe('POST /api/machine/oar/credential', () => {
  test('returns CLAUDE_CODE_OAUTH_TOKEN for the bound claude session without logging the token, and enforces machine/status/epoch checks', async () => {
    const logs: string[] = [];
    const s = bootServer({
      authToken: OWNER_TOKEN,
      logger: pino({ level: 'trace' }, { write: (line) => logs.push(line) }),
    });
    disposables.push(() => s.dispose());

    const machineId = insertMachine(s, { name: 'runner-cred-1' });
    const otherMachineId = insertMachine(s, { name: 'runner-cred-2' });
    const token1 = 'machine-token-cred-1';
    const token2 = 'machine-token-cred-2';
    setMachineToken(s, machineId, token1);
    setMachineToken(s, otherMachineId, token2);
    const detach1 = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const detach2 = s.machineHub.subscribeMachine(s.team.id, otherMachineId, () => {});
    disposables.push(detach1, detach2);

    createClaudeSubscription({ db: s.db, box: s.secretBox }, s.team.id, {
      label: 'Claude Cred',
      token: CLAUDE_TOKEN,
    });
    seedSessionRoute(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const claudeDispatch = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Claude task',
      cwd: '/tmp/project',
      clientMessageId: 'cred-claude-1',
    });

    const okRes = await postCredential(s, token1, {
      sessionId: claudeDispatch.workerSessionId,
      runEpoch: 1,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
    });
    expect(logs.join('')).not.toContain(CLAUDE_TOKEN);

    const foreignRes = await postCredential(s, token2, {
      sessionId: claudeDispatch.workerSessionId,
      runEpoch: 1,
    });
    expect(foreignRes.status).toBe(404);

    s.db
      .update(sessionTable)
      .set({ runEpoch: 2 })
      .where(eq(sessionTable.id, claudeDispatch.workerSessionId))
      .run();
    const staleRes = await postCredential(s, token1, {
      sessionId: claudeDispatch.workerSessionId,
      runEpoch: 1,
    });
    expect(staleRes.status).toBe(409);

    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, claudeDispatch.workerSessionId))
      .run();
    const completedRes = await postCredential(s, token1, {
      sessionId: claudeDispatch.workerSessionId,
      runEpoch: 2,
    });
    expect(completedRes.status).toBe(409);
  });

  test('returns empty env for an antigravity session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-agy-cred' });
    const token = 'machine-token-agy-cred';
    setMachineToken(s, machineId, token);
    const detach = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(detach);

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Antigravity task',
      cwd: '/tmp/project',
      clientMessageId: 'cred-agy-1',
    });

    const res = await postCredential(s, token, {
      sessionId: dispatched.workerSessionId,
      runEpoch: 1,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ env: {} });
  });
});
