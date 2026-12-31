import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  accountDirFor,
  type Runtime,
  type SessionOptions,
} from '@cairn/oar-runtime';
import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, session } from '../src/db/schema.js';
import { chooseRunnerVendorAccount } from '../src/machines/runner-account-eligibility.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { resolveCoordinatorRuntimeInfo } from '../src/runtime/coordinator/agent-settings-control-plane.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { handleGetRuntimeAndQuota } from '../src/runtime/coordinator/oar-coordinator-mcp-query.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { relayOarWorkerInput } from '../src/runtime/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine, machineToken, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-l2-quota-runtime';
const NOW = 1_760_000_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function makeServer(): TestServer {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  return s;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAccount(
  id: string,
  overrides: Partial<MachineAccountEntry> = {},
): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    ...overrides,
  };
}

function win(
  id: string,
  usedPercent: number,
  resetOffsetMs: number,
  durationMs?: number,
): NonNullable<MachineAccountEntry['usage']>['windows'][number] {
  return {
    id,
    name: id,
    usedPercent,
    resetsAt: new Date(NOW + resetOffsetMs).toISOString(),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

describe('L2-5: multi-account balanced routing separates 5h/weekly and weights imminent reset', () => {
  test('imminent-reset Ultra (90% weekly left tonight, 80% 5h used, 2 in-flight) MUST beat Pro (0% used, 6d reset)', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'acct-pro',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-pro', {
          plan: 'Pro',
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 0, 5 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 0, 6 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
        makeAccount('acct-ultra', {
          plan: 'Ultra',
          weight: 5,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 80, 2 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 10, 3 * HOUR_MS, 7 * DAY_MS),
            ],
          },
        }),
      ],
    };

    const chosen = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm-ultra-tonight',
      inFlightByAccountId: new Map([['acct-ultra', 2]]),
    });
    expect(chosen?.id).toBe('acct-ultra');
  });

  test('equal-weight imminent-reset high-remaining account beats fresher 7-day account', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'acct-fresh',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-fresh', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('five_hour', 0, 5 * HOUR_MS, 5 * HOUR_MS),
              win('seven_day', 0, 6.5 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
        makeAccount('acct-tonight', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('five_hour', 10, 4 * HOUR_MS, 5 * HOUR_MS),
              win('seven_day', 10, 4 * HOUR_MS, 7 * DAY_MS),
            ],
          },
        }),
      ],
    };

    const chosen = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'codex', model: 'gpt-5.4' },
      role: 'worker',
      machineId: 'm-equal-weight',
    });
    expect(chosen?.id).toBe('acct-tonight');
  });

  test('separates 5h and weekly windows instead of collapsing via max(usedPercent)', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'acct-scarce-weekly',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-scarce-weekly', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 10, 4 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 70, 6 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
        makeAccount('acct-abundant-weekly', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 70, 4 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 10, 6 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
      ],
    };

    const chosen = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm-separate-windows',
    });
    expect(chosen?.id).toBe('acct-abundant-weekly');
  });

  test('imminent reset does NOT falsely boost an almost-empty account over a healthy one, and 100% 5h still blocks', () => {
    const lowRemainingPool: MachineVendorAccounts = {
      activeAccountId: 'acct-almost-empty',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-almost-empty', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 10, 4 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 90, 4 * HOUR_MS, 7 * DAY_MS),
            ],
          },
        }),
        makeAccount('acct-healthy', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 10, 4 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 10, 6 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
      ],
    };
    expect(
      chooseRunnerVendorAccount(lowRemainingPool, {
        now: NOW,
        scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
        role: 'worker',
        machineId: 'm-low-guard',
      })?.id,
    ).toBe('acct-healthy');

    const exhausted5hPool: MachineVendorAccounts = {
      activeAccountId: 'acct-ultra',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-ultra', {
          plan: 'Ultra',
          weight: 5,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 100, 2 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 10, 3 * HOUR_MS, 7 * DAY_MS),
            ],
          },
        }),
        makeAccount('acct-pro', {
          plan: 'Pro',
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('5h', 20, 4 * HOUR_MS, 5 * HOUR_MS),
              win('weekly', 20, 6 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
      ],
    };
    expect(
      chooseRunnerVendorAccount(exhausted5hPool, {
        now: NOW,
        scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
        role: 'worker',
        machineId: 'm-5h-block',
      })?.id,
    ).toBe('acct-pro');
  });

  test('5h-only imminent reset prioritizes soon-resetting high-remaining account, and Antigravity dual quota groups stay isolated', () => {
    const shortPool: MachineVendorAccounts = {
      activeAccountId: 'acct-later',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-later', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [win('5h', 0, 4.5 * HOUR_MS, 5 * HOUR_MS)],
          },
        }),
        makeAccount('acct-soon', {
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [win('5h', 10, 0.5 * HOUR_MS, 5 * HOUR_MS)],
          },
        }),
      ],
    };
    expect(
      chooseRunnerVendorAccount(shortPool, {
        now: NOW,
        scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
        role: 'worker',
        machineId: 'm-5h-soon',
      })?.id,
    ).toBe('acct-soon');

    const agyPool: MachineVendorAccounts = {
      activeAccountId: 'acct-a',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-a', {
          plan: 'Ultra',
          weight: 5,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('gemini-5h', 50, 2 * HOUR_MS, 5 * HOUR_MS),
              win('gemini-weekly', 10, 3 * HOUR_MS, 7 * DAY_MS),
              win('3p-5h', 100, 2 * HOUR_MS, 5 * HOUR_MS),
              win('3p-weekly', 100, 3 * DAY_MS, 7 * DAY_MS),
            ],
          },
        }),
        makeAccount('acct-b', {
          plan: 'Pro',
          weight: 1,
          usage: {
            updatedAt: NOW - 5_000,
            windows: [
              win('gemini-5h', 0, 5 * HOUR_MS, 5 * HOUR_MS),
              win('gemini-weekly', 0, 6 * DAY_MS, 7 * DAY_MS),
              win('3p-5h', 10, 4 * HOUR_MS, 5 * HOUR_MS),
              win('3p-weekly', 10, 4 * HOUR_MS, 7 * DAY_MS),
            ],
          },
        }),
      ],
    };
    expect(
      chooseRunnerVendorAccount(agyPool, {
        now: NOW,
        scope: { vendor: 'antigravity', model: 'gemini-4-hydrogen' },
        role: 'worker',
        machineId: 'm-agy-dual',
      })?.id,
    ).toBe('acct-a');
    expect(
      chooseRunnerVendorAccount(agyPool, {
        now: NOW,
        scope: { vendor: 'antigravity', model: 'claude-sonnet-4-6' },
        role: 'worker',
        machineId: 'm-agy-dual',
      })?.id,
    ).toBe('acct-b');
  });

  test('paused boundAccountId switches to an unpaused usable spare instead of sticking to paused', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'acct-a',
      routingMode: 'balanced',
      accounts: [
        makeAccount('acct-a', { paused: true, weight: 5 }),
        makeAccount('acct-b', { paused: false, weight: 1 }),
      ],
    };

    expect(
      chooseRunnerVendorAccount(pool, {
        boundAccountId: 'acct-a',
        now: NOW,
        scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
        role: 'coordinator',
        machineId: 'm-paused-bound',
      })?.id,
    ).toBe('acct-b');
  });
});

describe('L2-5: get_runtime_info truthification from active session and ACP vendor resolution', () => {
  test('reads actual runtime, model, and bound accountId from active session metadata even when team default is acp and machine activeAccountId differs', async () => {
    const s = makeServer();
    const machineId = insertMachine(s, {
      name: 'dev-studio',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: 'acct-pro',
            accounts: [
              makeAccount('acct-pro', { label: 'Pro', identity: 'pro@example.test', weight: 1 }),
              makeAccount('acct-ultra', {
                label: 'Ultra',
                identity: 'ultra@example.test',
                weight: 5,
              }),
            ],
          },
          doubao: {
            activeAccountId: 'acct-doubao',
            accounts: [
              makeAccount('acct-doubao', {
                label: 'Doubao Main',
                identity: 'doubao-owner@example.test',
              }),
            ],
          },
        },
      },
    });

    seedRoute(s, 'coordinator', {
      provider: 'acp:doubao',
      modelId: 'person-deepseek-v4-1-flash-261017',
      machineId,
    });

    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'claude',
      parentChiefThreadId: 'chief-truth-1',
      dispatchClientMessageId: 'chief-truth-1',
    });
    store.writeSessionMetadata(created.session.id, {
      model: 'claude-opus-4-6',
      accountId: 'acct-ultra',
      nativeSessionAccountId: 'acct-ultra',
    });

    const result = await handleGetRuntimeAndQuota({
      db: s.db,
      teamId: s.team.id,
      store,
      sessionId: created.session.id,
      threadId: 'chief-truth-1',
    });

    expect(result).toMatchObject({
      runtime: 'claude',
      harness: 'claude',
      vendor: 'claude',
      model: 'claude-opus-4-6',
      machine: 'dev-studio',
      accountId: 'acct-ultra',
      activeAccount: 'ultra@example.test',
      settingsReadAllowed: true,
    });
  });

  test('resolves ACP agent vendor (e.g. doubao) instead of returning distorted acp/none', async () => {
    const s = makeServer();
    const machineId = insertMachine(s, {
      name: 'tw-dev',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          doubao: {
            activeAccountId: 'acct-doubao-1',
            accounts: [
              makeAccount('acct-doubao-1', {
                label: 'Doubao CLI',
                identity: 'doubao@example.test',
              }),
            ],
          },
        },
      },
    });

    seedRoute(s, 'coordinator', {
      provider: 'acp:doubao',
      modelId: 'person-deepseek-v4-1-flash-261017',
      machineId,
    });

    const info = resolveCoordinatorRuntimeInfo(s.db, s.team.id);
    expect(info).toEqual({
      runtime: 'acp',
      harness: 'acp',
      vendor: 'doubao',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      machine: 'tw-dev',
      accountId: 'acct-doubao-1',
      activeAccount: 'doubao@example.test',
    });
  });

  test('live OarCoordinatorSupervisor MCP get_runtime_info returns real bound accountId and model', async () => {
    const s = makeServer();
    const homeDir = makeTempDir('cairn-coord-runtime-info-');
    const dataDir = join(homeDir, 'server');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(accountDirFor(homeDir, 'codex', 'acct-pro'), { recursive: true });
    mkdirSync(accountDirFor(homeDir, 'codex', 'acct-ultra'), { recursive: true });

    const machineId = insertMachine(s, {
      name: 'mini-live',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          codex: {
            activeAccountId: 'acct-pro',
            routingMode: 'balanced',
            accounts: [
              makeAccount('acct-pro', {
                label: 'Pro',
                identity: 'pro@example.test',
                plan: 'Pro',
                weight: 1,
                usage: {
                  updatedAt: Date.now() - 5_000,
                  windows: [
                    {
                      id: '5h',
                      name: '5h',
                      usedPercent: 0,
                      resetsAt: new Date(Date.now() + 5 * HOUR_MS).toISOString(),
                      durationMs: 5 * HOUR_MS,
                    },
                    {
                      id: 'weekly',
                      name: 'weekly',
                      usedPercent: 0,
                      resetsAt: new Date(Date.now() + 6 * DAY_MS).toISOString(),
                      durationMs: 7 * DAY_MS,
                    },
                  ],
                },
              }),
              makeAccount('acct-ultra', {
                label: 'Ultra',
                identity: 'ultra@example.test',
                plan: 'Ultra',
                weight: 5,
                usage: {
                  updatedAt: Date.now() - 5_000,
                  windows: [
                    {
                      id: '5h',
                      name: '5h',
                      usedPercent: 10,
                      resetsAt: new Date(Date.now() + 3 * HOUR_MS).toISOString(),
                      durationMs: 5 * HOUR_MS,
                    },
                    {
                      id: 'weekly',
                      name: 'weekly',
                      usedPercent: 10,
                      resetsAt: new Date(Date.now() + 3 * HOUR_MS).toISOString(),
                      durationMs: 7 * DAY_MS,
                    },
                  ],
                },
              }),
            ],
          },
        },
      },
    });

    seedRoute(s, 'coordinator', {
      provider: 'acp:doubao',
      modelId: 'person-deepseek-v4-1-flash-261017',
      machineId,
    });

    const fakeRuntime: Runtime = {
      ...createCoordinatorRuntimeRegistry().get('pi'),
      id: 'codex',
      async installation() {
        return { kind: 'available', via: 'executable', command: '/bin/fake-codex', version: '1.0' };
      },
      async session(_installation: AvailableInstallation, _options: SessionOptions) {
        return {
          id: 'native-codex-live-1',
          deliver: async () => ({ landed: 'prompted' as const }),
          rawEvents: () => () => {},
          events: () => () => {},
          status: () => ({ value: { kind: 'idle' as const } }),
          waitForIdle: async () => {},
          interrupt: async () => ({ kind: 'accepted' as const }),
          dispose: async () => {},
        } as never;
      },
    };

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        homeDir,
        dataDir,
      },
      storageDir: join(dataDir, 'coordinator'),
      logger: pino({ level: 'silent' }),
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { codex: fakeRuntime } }),
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    await coordinator.supervisor.prewarmThread({
      teamId: s.team.id,
      threadId: 'chief-live-1',
      runtime: 'codex',
      provider: 'codex',
      model: 'gpt-5.4',
    });

    const sessionId = coordinator.supervisor.getThreadSessionId('chief-live-1');
    expect(sessionId).toBeDefined();

    // Also verify invoking the mounted MCP tool directly returns the live truth.
    const supState: unknown = Reflect.get(coordinator.supervisor, 'state');
    const threads: unknown =
      typeof supState === 'object' && supState !== null ? Reflect.get(supState, 'threads') : null;
    const threadObj: unknown = threads instanceof Map ? threads.get('chief-live-1') : null;
    const mcpMount: unknown =
      typeof threadObj === 'object' && threadObj !== null
        ? Reflect.get(threadObj, 'mcpMount')
        : null;
    const rawTools: unknown =
      typeof mcpMount === 'object' && mcpMount !== null ? Reflect.get(mcpMount, 'tools') : null;
    const tool = Array.isArray(rawTools)
      ? rawTools.find(
          (entry): entry is { name: string; invoke: (args: object) => Promise<unknown> } =>
            typeof entry === 'object' &&
            entry !== null &&
            Reflect.get(entry, 'name') === 'get_runtime_and_quota' &&
            typeof Reflect.get(entry, 'invoke') === 'function',
        )
      : undefined;
    expect(tool).toBeDefined();
    const capturedRuntimeInfo = await tool?.invoke({});

    expect(capturedRuntimeInfo).toMatchObject({
      runtime: 'codex',
      harness: 'codex',
      vendor: 'codex',
      model: 'gpt-5.4',
      machine: 'mini-live',
      accountId: 'acct-ultra',
      activeAccount: 'ultra@example.test',
      settingsReadAllowed: true,
    });
  });
});

describe('L2-5: server helper account inheritance and warm_idle continuation re-check', () => {
  test('registered helper inherits parent worker accountId on same vendor when usable, and falls back when paused/different vendor', async () => {
    const s = makeServer();
    const machineId = insertMachine(s, {
      name: 'runner-helper-acct',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: 'acct-a',
            routingMode: 'balanced',
            accounts: [
              makeAccount('acct-a', { label: 'Claude A', weight: 1 }),
              makeAccount('acct-b', { label: 'Claude B', weight: 1 }),
            ],
          },
          codex: {
            activeAccountId: 'acct-codex-1',
            accounts: [makeAccount('acct-codex-1', { label: 'Codex 1', weight: 1 })],
          },
        },
      },
    });
    const token = machineToken(s, machineId);
    const store = oarStreamStoreOf(s.ctx);

    const parentRes = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: s.team.id, kind: 'worker', runtime: 'claude' }),
    });
    expect(parentRes.status).toBe(200);
    const parentId = ((await parentRes.json()) as { session: { id: string } }).session.id;
    s.db.update(session).set({ status: 'active' }).where(eq(session.id, parentId)).run();
    store.writeSessionMetadata(parentId, { accountId: 'acct-b', model: 'claude-sonnet-4-6' });

    const sameVendorRes = await s.app.request(`/api/machine/oar/sessions/${parentId}/helpers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        parentRunEpoch: 1,
        helperKey: 'same-vendor-1',
        runtime: 'claude',
        workspaceMode: 'shared',
      }),
    });
    expect(sameVendorRes.status).toBe(200);
    const sameVendorId = ((await sameVendorRes.json()) as { session: { id: string } }).session.id;
    expect(store.readSessionMetadata(sameVendorId)?.accountId).toBe('acct-b');

    const diffVendorRes = await s.app.request(`/api/machine/oar/sessions/${parentId}/helpers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        parentRunEpoch: 1,
        helperKey: 'diff-vendor-1',
        runtime: 'codex',
        workspaceMode: 'shared',
      }),
    });
    expect(diffVendorRes.status).toBe(200);
    const diffVendorId = ((await diffVendorRes.json()) as { session: { id: string } }).session.id;
    expect(store.readSessionMetadata(diffVendorId)?.accountId).toBe('acct-codex-1');

    // Pause parent's acct-b -> next same-vendor helper must fall back to healthy acct-a
    s.db
      .update(machine)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-a',
              routingMode: 'balanced',
              accounts: [
                makeAccount('acct-a', { label: 'Claude A', weight: 1 }),
                makeAccount('acct-b', { label: 'Claude B', weight: 1, paused: true }),
              ],
            },
            codex: {
              activeAccountId: 'acct-codex-1',
              accounts: [makeAccount('acct-codex-1', { label: 'Codex 1', weight: 1 })],
            },
          },
        },
      })
      .where(eq(machine.id, machineId))
      .run();

    const fallbackRes = await s.app.request(`/api/machine/oar/sessions/${parentId}/helpers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        parentRunEpoch: 1,
        helperKey: 'same-vendor-fallback-1',
        runtime: 'claude',
        workspaceMode: 'shared',
      }),
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackId = ((await fallbackRes.json()) as { session: { id: string } }).session.id;
    expect(store.readSessionMetadata(fallbackId)?.accountId).toBe('acct-a');

    const listed = await s.app.request('/api/oar/sessions?kind=helper', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(listed.status).toBe(200);
    const { sessions } = (await listed.json()) as {
      sessions: Array<{ id: string; account?: { vendor: string; accountId: string } }>;
    };
    expect(sessions.find((row) => row.id === sameVendorId)?.account).toEqual({
      vendor: 'claude',
      accountId: 'acct-b',
    });
    expect(sessions.find((row) => row.id === diffVendorId)?.account).toEqual({
      vendor: 'codex',
      accountId: 'acct-codex-1',
    });
    expect(sessions.find((row) => row.id === fallbackId)?.account).toEqual({
      vendor: 'claude',
      accountId: 'acct-a',
    });
  });

  test('warm_idle continuation re-checks bound account eligibility and disposes/switches when bound account became limited or paused without pendingAccountSwitchEpoch', async () => {
    const s = makeServer();
    const machineId = insertMachine(s, {
      name: 'runner-warm-recheck',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: 'acct-a',
            routingMode: 'balanced',
            accounts: [
              makeAccount('acct-a', { label: 'Claude A', weight: 1 }),
              makeAccount('acct-b', { label: 'Claude B', weight: 1 }),
            ],
          },
        },
      },
    });
    const events: Array<Record<string, unknown>> = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    disposables.push(unsub);

    const store = oarStreamStoreOf(s.ctx);
    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId,
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'Initial work',
      model: 'claude-sonnet-4-6',
      accountId: 'acct-a',
    });
    s.db
      .update(session)
      .set({ status: 'warm_idle', runtimeSessionId: 'native-warm-1' })
      .where(eq(session.id, created.id))
      .run();

    // First verify healthy warm_idle sends oar.worker.input directly (no dispose)
    const healthyResult = await relayOarWorkerInput(dispatchDeps, created.id, {
      text: 'Still healthy follow-up',
      clientMessageId: 'msg-healthy-1',
    });
    expect(healthyResult).toEqual({ ok: true });
    expect(events.some((e) => e.type === 'oar.worker.input')).toBe(true);
    expect(events.some((e) => e.type === 'oar.worker.dispose')).toBe(false);

    // Return session to warm_idle, then mark acct-a quota-limited (WITHOUT pendingAccountSwitchEpoch)
    events.length = 0;
    s.db.update(session).set({ status: 'warm_idle' }).where(eq(session.id, created.id)).run();
    s.db
      .update(machine)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-a',
              routingMode: 'balanced',
              accounts: [
                makeAccount('acct-a', {
                  label: 'Claude A',
                  state: 'limited',
                  limitedUntil: Date.now() + 3 * HOUR_MS,
                  weight: 1,
                }),
                makeAccount('acct-b', { label: 'Claude B', weight: 1 }),
              ],
            },
          },
        },
      })
      .where(eq(machine.id, machineId))
      .run();

    const switchedResult = await relayOarWorkerInput(dispatchDeps, created.id, {
      text: 'Follow-up after acct-a limited',
      clientMessageId: 'msg-after-limit-1',
    });
    expect(switchedResult).toEqual({ ok: true, queued: true });
    expect(events.some((e) => e.type === 'oar.worker.input')).toBe(false);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'oar.worker.dispose',
          sessionId: created.id,
        }),
      ]),
    );

    // Runner confirms disposed -> server resumes fresh epoch on healthy acct-b
    events.length = 0;
    const token = machineToken(s, machineId);
    const disposedRes = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: created.id,
        status: 'disposed',
        runEpoch: 1,
      }),
    });
    expect(disposedRes.status).toBe(200);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: created.id,
          accountId: 'acct-b',
        }),
      ]),
    );
    expect(store.readSessionMetadata(created.id)?.accountId).toBe('acct-b');
  });
});
