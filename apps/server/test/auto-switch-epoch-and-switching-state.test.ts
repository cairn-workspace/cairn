import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCOUNT_SWITCH_EVENT, type MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, project as projectTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { resumeQuotaParkedWorker } from '../src/runtime/oar/worker-dispatch-presence-and-quota.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'owner-token-9046';
const HOUR_MS = 60 * 60 * 1000;

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
  records: Array<{ oarSeq: number; at: number; kind: string; payload: unknown }>,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, records }),
  });
}

async function reportStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
  status: string,
  runtimeSessionId?: string,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      sessionId,
      runEpoch,
      status,
      ...(runtimeSessionId !== undefined ? { runtimeSessionId } : {}),
    }),
  });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-9046-repo-'));
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

describe('auto-switch switchingAccount exposure, sequence safety, and quota-resumed switch record', () => {
  test('exposes switchingAccount and model on session payload while turn drains without oarSeq conflict, then clears on next epoch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const patchRes = await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });
    expect(patchRes.status).toBe(200);

    const machineId = insertMachine(s, { name: 'mac-mini-9046' });
    const token = machineToken(s, machineId);
    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: {
        antigravity: {
          activeAccountId: 'acct-a',
          accounts: [
            { id: 'acct-a', label: 'Account A', state: 'signed-in', paused: false },
            { id: 'acct-b', label: 'Account B', state: 'signed-in', paused: false },
          ],
        },
      },
    };
    s.db
      .update(machineTable)
      .set({ capabilities: caps })
      .where(eq(machineTable.id, machineId))
      .run();

    const sentFrames: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
        sentFrames.push({ ...frame });
      }),
    );

    const localPath = makeRepo();
    const projectId = `proj-9046-${Math.random().toString(36).slice(2, 8)}`;
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        name: 'cairn-9046',
        teamId: s.team.id,
        repoKind: 'local',
        localPath,
        localMachineId: machineId,
      })
      .run();

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        projectId,
        prompt: 'Verify auto-switch handoff',
        clientMessageId: 'cli-9046-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    const store = oarStreamStoreOf(s.ctx);
    const existingMeta = store.readSessionMetadata(sessionId) ?? {};
    store.writeSessionMetadata(sessionId, {
      ...existingMeta,
      accountId: 'acct-a',
      model: 'gemini-pro-orchestrator-neon',
    });

    await reportStatus(s, token, sessionId, 1, 'active', 'ag-sess-1');

    const quotaRes = await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: nowMs(),
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          reason:
            '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m49s.',
        },
      },
    ]);
    expect(quotaRes.status).toBe(200);

    const duringRes = await s.app.request(`/api/oar/sessions/${sessionId}`, {
      headers: ownerHeaders(),
    });
    expect(duringRes.status).toBe(200);
    const duringBody = (await duringRes.json()) as {
      session: {
        runEpoch: number;
        switchingAccount?: boolean;
        model?: string | null;
        account?: { vendor: string; accountId: string } | null;
      };
    };
    expect(duringBody.session.runEpoch).toBe(1);
    expect(duringBody.session.switchingAccount).toBe(true);
    expect(duringBody.session.model).toBe('gemini-pro-orchestrator-neon');

    // Runner must keep appending sequential oarSeq frames in epoch 1 without sequence conflict.
    const followFrameRes = await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 1,
        at: nowMs(),
        kind: 'lifecycle',
        payload: { event: 'exited', code: 0 },
      },
    ]);
    expect(followFrameRes.status).toBe(200);

    const settleRes = await reportStatus(s, token, sessionId, 1, 'failed', 'ag-sess-1');
    expect(settleRes.status).toBe(200);

    const afterRes = await s.app.request(`/api/oar/sessions/${sessionId}`, {
      headers: ownerHeaders(),
    });
    expect(afterRes.status).toBe(200);
    const afterBody = (await afterRes.json()) as {
      session: {
        runEpoch: number;
        switchingAccount?: boolean;
        account?: { vendor: string; accountId: string } | null;
      };
    };
    expect(afterBody.session.runEpoch).toBe(2);
    expect(afterBody.session.switchingAccount).toBeUndefined();
    expect(afterBody.session.account?.accountId).toBe('acct-b');
    expect(sentFrames.some((f) => f.type === 'oar.worker' && f.runEpoch === 2)).toBe(true);
  });

  test('resumeQuotaParkedWorker emits automatic account_switch switched record when prior metadata lacks accountId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const machineId = insertMachine(s, { name: 'mac-mini-legacy' });
    const now = nowMs();
    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: {
        antigravity: {
          activeAccountId: 'acct-healthy',
          accounts: [
            {
              id: 'acct-limited',
              label: 'Legacy Limited',
              state: 'limited',
              paused: false,
              limitedUntil: now + 3 * HOUR_MS,
            },
            {
              id: 'acct-healthy',
              label: 'Fresh Healthy',
              state: 'signed-in',
              paused: false,
            },
          ],
        },
      },
    };
    s.db
      .update(machineTable)
      .set({ capabilities: caps })
      .where(eq(machineTable.id, machineId))
      .run();
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));

    const localPath = makeRepo();
    const projectId = `proj-legacy-${Math.random().toString(36).slice(2, 8)}`;
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        name: 'cairn-legacy',
        teamId: s.team.id,
        repoKind: 'local',
        localPath,
        localMachineId: machineId,
      })
      .run();

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        projectId,
        prompt: 'Legacy task without accountId metadata',
        clientMessageId: 'cli-legacy-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    const store = oarStreamStoreOf(s.ctx);
    const meta = store.readSessionMetadata(sessionId) ?? {};
    const { accountId: _drop, ...metaWithoutAccount } = meta;
    store.writeSessionMetadata(sessionId, metaWithoutAccount);
    await store.updateSessionStatus({
      sessionId,
      status: 'rate_limited',
      runtimeSessionId: 'legacy-rt-1',
    });

    const outcome = await resumeQuotaParkedWorker(oarWorkerDispatchOf(s.ctx), {
      sessionId,
      prompt: 'Resume automatically after quota recovery',
      promptOrigin: { kind: 'automation', source: 'quota-resumed' },
      clientMessageId: `quota-resume-${sessionId}`,
      now,
    });
    expect(outcome.kind).toBe('resumed');

    const records = store.readAll(sessionId);
    const switchRec = records.find(
      (r) =>
        r.kind === 'lifecycle' &&
        typeof r.payload === 'object' &&
        r.payload !== null &&
        (r.payload as Record<string, unknown>).event === ACCOUNT_SWITCH_EVENT &&
        (r.payload as Record<string, unknown>).state === 'switched',
    );
    expect(switchRec).toBeDefined();
    expect(switchRec?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'antigravity',
      fromAccountId: 'acct-limited',
      toAccountId: 'acct-healthy',
      automatic: true,
    });
  });
});
