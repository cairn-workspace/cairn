import {
  type MachineStreamEvent,
  machineEnrollResponseSchema,
  parseStoredCapabilities,
  type RunnerAccountChangeResult,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine } from '../src/db/schema.js';
import { bootServer, createTestApiKey, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const s of servers.splice(0)) s.dispose();
});

const LEGACY_DEVIN = {
  activeAccountId: 'static-devin',
  accounts: [{ id: 'static-devin', label: 'Devin 订阅', state: 'signed-out', paused: false }],
} as const;

async function runnerWithLegacyDevin(protocol?: number) {
  const s = bootServer();
  servers.push(s);
  const apiKey = createTestApiKey(s, {
    teamId: s.team.id,
    name: 'account-change-enroll',
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
  const enrollRes = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(
      readyMachine({
        teamId: s.team.id,
        name: 'mac-mini',
        cliVersion: '0.1.0',
        capabilities: {
          accounts: { devin: LEGACY_DEVIN },
          ...(protocol !== undefined ? { runnerProtocolVersion: protocol } : {}),
        },
      }),
    ),
  });
  expect(enrollRes.status).toBe(200);
  const enrolled = machineEnrollResponseSchema.parse(await enrollRes.json());

  const ctrl = new AbortController();
  const streamRes = await s.app.request('/api/machine/stream', {
    headers: { authorization: `Bearer ${enrolled.token}` },
    signal: ctrl.signal,
  });
  expect(streamRes.status).toBe(200);
  const received: MachineStreamEvent[] = [];
  let answer: ((event: MachineStreamEvent) => void) | undefined;
  let hello!: (connectionId: string) => void;
  const helloSeen = new Promise<string>((resolve) => {
    hello = resolve;
  });
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        const frames = buffered.split('\n\n');
        buffered = frames.pop() ?? '';
        for (const frame of frames) {
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('\n');
          if (!data) continue;
          const event = JSON.parse(data) as MachineStreamEvent;
          received.push(event);
          if (event.type === 'hello') hello(event.connectionId);
          answer?.(event);
        }
      }
    } catch {}
  })();
  cleanups.push(() => ctrl.abort());
  const connectionId = await helloSeen;

  return {
    s,
    removals: () =>
      received.flatMap((event) =>
        event.type === 'machine.account.delete' ? [[event.accountId, event.everywhere]] : [],
      ),
    removeLegacyDevin: (query = '') =>
      req(
        s.app,
        'DELETE',
        `/api/teams/${s.team.id}/machines/${enrolled.machineId}/accounts/devin/static-devin${query}`,
      ),
    storedDevin: () =>
      parseStoredCapabilities(
        s.db.select().from(machine).where(eq(machine.id, enrolled.machineId)).get()?.capabilities,
      )?.accounts?.devin?.accounts.map((account) => account.id),
    reportWithoutAccounts: () =>
      s.app.request('/api/machine/presence', {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolled.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId,
          capabilities: readyMachine({ name: 'mac-mini' }).capabilities,
        }),
      }),
    runnerAnswers(result: RunnerAccountChangeResult) {
      answer = (event) => {
        if (event.type !== 'machine.account.delete' || event.requestId === undefined) return;
        void s.app.request(`/api/machine/accounts/change/${event.requestId}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${enrolled.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ connectionId, result }),
        });
      };
    },
  };
}

describe('removing an account on a runner', () => {
  test('a removal the runner refuses answers with the reason and keeps the row', async () => {
    const runner = await runnerWithLegacyDevin();
    runner.runnerAnswers({
      status: 'refused',
      refusal: 'still-signed-in',
      detail: 'Devin is still signed in on this runner, so the account stays: timed_out',
    });

    const res = await runner.removeLegacyDevin();

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'account-change-still-signed-in' });
    expect(runner.storedDevin()).toEqual(['static-devin']);
  });

  test('the row goes only once the runner confirms the removal', async () => {
    const runner = await runnerWithLegacyDevin();
    runner.runnerAnswers({ status: 'done' });

    const res = await runner.removeLegacyDevin();

    expect(res.status).toBe(200);
    expect(runner.storedDevin()).toEqual([]);
    expect(runner.removals()).toEqual([['static-devin', undefined]]);
  });

  test('a removal from every runner tells this runner so, and only then may it revoke the login', async () => {
    const runner = await runnerWithLegacyDevin();
    runner.runnerAnswers({ status: 'done' });

    expect((await runner.removeLegacyDevin('?everywhere=1')).status).toBe(200);

    expect(runner.removals()).toEqual([['static-devin', true]]);
  });

  test('a runner too old to confirm is asked to update instead of being told it worked', async () => {
    const runner = await runnerWithLegacyDevin(7);

    const res = await runner.removeLegacyDevin();

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'account-change-runner-outdated' });
    expect(runner.storedDevin()).toEqual(['static-devin']);
    expect(runner.removals()).toEqual([]);
  });

  test('a report sent while the runner is still re-reading its accounts keeps the stored rows', async () => {
    const runner = await runnerWithLegacyDevin();

    expect((await runner.reportWithoutAccounts()).status).toBe(200);

    expect(runner.storedDevin()).toEqual(['static-devin']);
  });
});
