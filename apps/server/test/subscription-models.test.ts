import {
  type MachineCapabilities,
  type MachineStreamEvent,
  type OarRuntimeInventoryEntry,
  type ProviderTestResult,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-subscription-models';
const owner = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function codebuddyRunner(
  models: string[],
  protocol = RUNNER_PROTOCOL_VERSION,
): MachineCapabilities {
  const entry: OarRuntimeInventoryEntry = {
    runtime: 'codebuddy',
    installState: 'available',
    version: '2.190.0',
    installable: true,
    authState: 'logged_in',
    models: models.map((id) => ({ id, name: id.toUpperCase() })),
    probedAt: Date.now(),
  };
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: protocol,
    runtimes: [entry],
    accounts: {
      codebuddy: {
        activeAccountId: 'acct-cb',
        accounts: [
          {
            id: 'acct-cb',
            label: 'CodeBuddy',
            identity: 'xmon',
            state: 'signed-in',
            paused: false,
          },
        ],
      },
    },
  };
}

function boot(): TestServer {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  return s;
}

function runner(
  s: TestServer,
  name: string,
  capabilities: MachineCapabilities,
  answer?: (event: Extract<MachineStreamEvent, { type: 'machine.model.check' }>) => unknown,
) {
  const id = insertMachine(s, { name, capabilities });
  const token = `machine-token-${name}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, id))
    .run();
  const checks: Extract<MachineStreamEvent, { type: 'machine.model.check' }>[] = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, id, (event) => {
      if (event.type !== 'machine.model.check') return;
      checks.push(event);
      if (answer === undefined) return;
      void s.app.request(`/api/machine/model-check/${event.requestId}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId: s.machineHub.connectionId(id),
          result: answer(event),
        }),
      });
    }),
  );
  return { id, checks };
}

const path = (s: TestServer, rest: string) => `/api/teams/${s.team.id}/subscription-models/${rest}`;

describe('a subscription chooses which of its discovered models the pickers offer', () => {
  test('retired subscription-models and subscription-quota routes return 404', async () => {
    const s = boot();
    const cases: Array<[string, string, string | undefined]> = [
      ['GET', path(s, 'codebuddy'), undefined],
      ['PUT', path(s, 'codebuddy'), JSON.stringify({ models: ['hy4flash'] })],
      ['GET', path(s, 'codebuddy/upstream'), undefined],
      ['GET', `/api/teams/${s.team.id}/subscription-quota/subscription/codebuddy`, undefined],
    ];
    for (const [method, url, body] of cases) {
      const res = await s.app.request(url, { method, headers: owner, body });
      expect(res.status, `${method} ${url}`).toBe(404);
    }
  });

  test('a model test runs once on a signed-in runner and shows what the runner answered', async () => {
    const s = boot();
    const twDev = runner(s, 'tw-dev', codebuddyRunner(['hy4flash']), () => ({
      status: 'ok',
      latencyMs: 2100,
    }));
    const res = await s.app.request(path(s, 'codebuddy/test'), {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ model: 'hy4flash' }),
    });
    const result = (await res.json()) as ProviderTestResult;
    expect(result).toMatchObject({ status: 'ok', failure: null, latencyMs: 2100 });
    expect(twDev.checks).toEqual([
      expect.objectContaining({ vendor: 'codebuddy', model: 'hy4flash', accountId: 'acct-cb' }),
    ]);
  });

  test('a failed run comes back as that failure', async () => {
    const s = boot();
    runner(s, 'tw-dev', codebuddyRunner(['hy4flash']), () => ({
      status: 'failed',
      failure: 'not-found',
      detail: 'model not enabled',
      latencyMs: 900,
    }));
    const res = await s.app.request(path(s, 'codebuddy/test'), {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ model: 'hy4flash' }),
    });
    expect(await res.json()).toMatchObject({
      status: 'failed',
      failure: 'not-found',
      detail: 'model not enabled',
    });
  });

  test('with no signed-in runner, or only an outdated one, the test says so without sending anything', async () => {
    const s = boot();
    const test = () =>
      s.app.request(path(s, 'codebuddy/test'), {
        method: 'POST',
        headers: owner,
        body: JSON.stringify({ model: 'hy4flash' }),
      });
    expect(await (await test()).json()).toMatchObject({ status: 'failed', failure: 'auth' });
    const old = runner(s, 'old', codebuddyRunner(['hy4flash'], 8), () => ({
      status: 'ok',
      latencyMs: 1,
    }));
    expect(await (await test()).json()).toMatchObject({ status: 'failed', failure: 'network' });
    expect(old.checks).toEqual([]);
  });
});

describe('checkRunner prioritizes online runners over offline runners (#5924)', () => {
  test('prefers an online current runner in limited state over an offline signed-in runner', async () => {
    const s = boot();
    insertMachine(s, { name: 'offline-mac', capabilities: codebuddyRunner(['hy4flash']) });
    const limitedCaps = codebuddyRunner(['hy4flash']);
    const cbAccount = limitedCaps.accounts?.codebuddy?.accounts[0];
    if (cbAccount) cbAccount.state = 'limited';
    const online = runner(s, 'online-linux', limitedCaps, () => ({
      status: 'ok',
      latencyMs: 37,
    }));

    const res = await s.app.request(path(s, 'codebuddy/test'), {
      method: 'POST',
      headers: owner,
      body: JSON.stringify({ model: 'hy4flash' }),
    });
    const body = (await res.json()) as ProviderTestResult;
    expect(res.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.latencyMs).toBe(37);
    expect(online.checks).toHaveLength(1);
  });
});
