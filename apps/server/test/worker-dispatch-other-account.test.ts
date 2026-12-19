import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { team as teamTable } from '../src/db/schema.js';
import { resolveOarWorkerRunner } from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-worker-other-account';
const HOUR_MS = 60 * 60 * 1000;

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function bootWithLimitedActiveAndSpareAccount(automaticSwitching: boolean) {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  s.db
    .update(teamTable)
    .set({ automaticAccountSwitching: automaticSwitching })
    .where(eq(teamTable.id, s.team.id))
    .run();
  const machineId = insertMachine(s, {
    name: 'mac-mini',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: {
        antigravity: {
          activeAccountId: 'acct-a',
          accounts: [
            {
              id: 'acct-a',
              label: 'A',
              state: 'limited',
              paused: false,
              limitedUntil: Date.now() + 2 * HOUR_MS,
            },
            { id: 'acct-b', label: 'B', state: 'signed-in', paused: false },
          ],
        },
      },
    },
  });
  const events: Array<Record<string, unknown>> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    }),
  );
  return { s, machineId, events };
}

function dispatch(s: TestServer, machineId: string) {
  return s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      machineId,
      runtime: 'antigravity',
      prompt: 'Inspect the repository',
      clientMessageId: 'other-account-client',
    }),
  });
}

describe('a runner whose active account is out of quota but holds another account with quota', () => {
  test('takes the worker on that other account when automatic switching is on', async () => {
    const { s, machineId, events } = bootWithLimitedActiveAndSpareAccount(true);
    const deps = { db: s.db, machineHub: s.machineHub, teamId: s.team.id };
    expect(
      resolveOarWorkerRunner(deps, undefined, {
        runtime: 'antigravity',
        model: 'gemini-4-hydrogen',
        requiredCapabilities: null,
      }).id,
    ).toBe(machineId);

    const response = await dispatch(s, machineId);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { session: { status: string } };
    expect(body.session.status).toBe('opening');
    expect(events.find((event) => event.type === 'oar.worker')).toMatchObject({
      accountId: 'acct-b',
    });
  });

  test('stays out of quota while automatic switching is off', () => {
    const { s } = bootWithLimitedActiveAndSpareAccount(false);
    expect(() =>
      resolveOarWorkerRunner({ db: s.db, machineHub: s.machineHub, teamId: s.team.id }, undefined, {
        runtime: 'antigravity',
        model: 'gemini-4-hydrogen',
        requiredCapabilities: null,
      }),
    ).toThrow(/rate limited/);
  });
});
