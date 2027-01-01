import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getModelSources } from '../src/accounts/providers/provider-model-sources.js';
import { quotaWaitForSession } from '../src/accounts/providers/quota-wait.js';
import { machine as machineTable, session as sessionTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { resolveOarWorkerRunner } from '../src/runtime/oar/oar-worker-dispatch.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const CODEBUDDY_FREE_QUOTA =
  'Quota exceeded: 429 您的使用量已超出频率限制，将在 2026-12-19 18:12:59 UTC+8 重置，您也可以切换其他模型继续使用。 (01a28a15d0a278ab8aaa9ec01801/01a28a12-4384-7575-87c0-c6ec01744f13)';
const RESET_AT = Date.UTC(2026, 11, 19, 10, 12, 59);

const disposables: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 18, 17, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
  for (const dispose of disposables.splice(0)) dispose();
});

function bootCodebuddyRunner(): { s: TestServer; machineId: string; token: string } {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, {
    name: 'tw-dev',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      accounts: {
        codebuddy: {
          activeAccountId: 'acct-cb',
          accounts: [{ id: 'acct-cb', label: 'CodeBuddy', state: 'signed-in', paused: false }],
        },
      },
    },
  });
  disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return { s, machineId, token };
}

async function failOnFreeModelQuota(s: TestServer, machineId: string, token: string) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const created = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codebuddy',
      runtimeSessionId: 'cb-free',
    }),
  });
  const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
  s.db.update(sessionTable).set({ machineId }).where(eq(sessionTable.id, sessionId)).run();
  oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, { model: 'codebuddy/hy4flash-free' });
  const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'error',
          payload: {
            event: 'turn_ended',
            frameType: 'session/prompt/error',
            outcome: 'failed',
            failure: 'quota',
            status: 429,
            reason: CODEBUDDY_FREE_QUOTA,
          },
        },
      ],
    }),
  });
  expect(appended.status).toBe(200);
  return sessionId;
}

describe('a CodeBuddy free-model quota failure that states its reset', () => {
  test('parks the session until the stated reset instead of probing every few minutes', async () => {
    const { s, machineId, token } = bootCodebuddyRunner();
    const sessionId = await failOnFreeModelQuota(s, machineId, token);

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('rate_limited');
    expect(quotaWaitForSession({ db: s.db }, sessionId)?.probeAt).toBe(RESET_AT);
  });

  test('holds the free model of that account until the reset, so dispatch skips it while the paid model still runs', async () => {
    const { s, machineId, token } = bootCodebuddyRunner();
    await failOnFreeModelQuota(s, machineId, token);

    const deps = { db: s.db, machineHub: s.machineHub, teamId: s.team.id };
    expect(() =>
      resolveOarWorkerRunner(deps, undefined, {
        runtime: 'codebuddy',
        model: 'hy4flash-free',
        requiredCapabilities: null,
      }),
    ).toThrow(/rate limited/);
    expect(
      resolveOarWorkerRunner(deps, undefined, {
        runtime: 'codebuddy',
        model: 'hy4flash',
        requiredCapabilities: null,
      }).id,
    ).toBe(machineId);

    vi.setSystemTime(RESET_AT + 1_000);
    expect(
      resolveOarWorkerRunner(deps, undefined, {
        runtime: 'codebuddy',
        model: 'hy4flash-free',
        requiredCapabilities: null,
      }).id,
    ).toBe(machineId);
  });

  test('non-suffixed CodeBuddy model hy4.1-flash quota failure holds only that model and keeps source and sibling models runnable', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, {
      name: 'cb-host',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 6,
        accounts: {
          codebuddy: {
            activeAccountId: 'acct-cb',
            accounts: [
              {
                id: 'acct-cb',
                label: 'CodeBuddy',
                state: 'signed-in',
                paused: false,
                models: [
                  { id: 'hy4.1-flash', name: 'Hy4.1 flash', free: true },
                  { id: 'hy4', name: 'Hy4' },
                  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 flash' },
                ],
              },
            ],
          },
        },
      },
    });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    const token = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const created = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'cb-hy41',
      }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    s.db.update(sessionTable).set({ machineId }).where(eq(sessionTable.id, sessionId)).run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, { model: 'codebuddy/hy4.1-flash' });
    const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'error',
            payload: {
              event: 'turn_ended',
              frameType: 'session/prompt/error',
              outcome: 'failed',
              failure: 'quota',
              status: 429,
              reason: CODEBUDDY_FREE_QUOTA,
            },
          },
        ],
      }),
    });
    expect(appended.status).toBe(200);

    const updatedMachine = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    const acct = updatedMachine?.capabilities?.accounts?.codebuddy?.accounts[0];
    expect(acct?.state).toBe('signed-in');
    expect(acct?.limitedUntil).toBeUndefined();
    expect(acct?.modelHolds?.['hy4.1-flash']?.limitedUntil).toBe(RESET_AT);

    const sources = getModelSources({ db: s.db }, s.team.id);
    const cb = sources.sources.find((src) => src.runtime === 'codebuddy');
    expect(cb?.runnable).toBe(true);
    const byId = new Map((cb?.models ?? []).map((m) => [m.id, m.runnable]));
    expect(byId.get('hy4.1-flash')).toBe(false);
    expect(byId.get('hy4')).toBe(true);
    expect(byId.get('deepseek-v4.1-flash')).toBe(true);
  });
});
