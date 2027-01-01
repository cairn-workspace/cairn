import { join } from 'node:path';
import { accountVendorOfHarnessRuntime, MANAGED_UPDATE_RUNTIMES } from '@cairn/shared';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { defaultCoordinatorChoice } from '../src/accounts/providers/routing-defaults.js';
import { chief, chiefMessage, chiefThread, machine as machineTable } from '../src/db/schema.js';
import { coordinatorRuntimeBlock } from '../src/runtime/coordinator/host-runtime-block.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

function withSignedInClaudeCapabilities() {
  return {
    osPlatform: 'darwin' as const,
    mcpServers: [],
    skills: [],
    runtimes: [
      {
        runtime: 'claude' as const,
        installState: 'available' as const,
        installable: true,
        authState: 'logged_in' as const,
        probedAt: 1,
      },
    ],
    accounts: {
      claude: {
        activeAccountId: 'acct-claude-1',
        accounts: [
          {
            id: 'acct-claude-1',
            label: 'Claude',
            state: 'signed-in' as const,
            paused: false,
          },
        ],
      },
    },
  };
}

describe('Coordinator local-host CLI eligibility and prewarm suppression (#7049)', () => {
  test('defaultCoordinatorChoice ignores Claude, Antigravity, Devin, and ACP logins on remote Runners', () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    insertMachine(s, {
      name: 'docker-container',
      kind: 'local',
      capabilities: null,
      claudeCodeReport: null,
    });

    insertMachine(s, {
      name: 'mac-runner',
      kind: 'remote',
      claudeCodeReport: {
        installed: true,
        hostname: 'mac-runner',
        models: [],
        auth: { state: 'logged-in' },
      },
      capabilities: {
        ...withSignedInClaudeCapabilities(),
        antigravity: {
          installed: true,
          models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
        },
        devin: {
          installed: true,
          models: [{ id: 'devin-default', name: 'Devin' }],
        },
        acp: {
          agents: [
            {
              id: 'doubao',
              name: 'Doubao',
              status: 'available',
              source: 'auto',
              models: [{ id: 'doubao-seed', name: 'Doubao Seed' }],
            },
          ],
        },
        accounts: {
          ...withSignedInClaudeCapabilities().accounts,
          antigravity: {
            activeAccountId: 'ag-1',
            accounts: [{ id: 'ag-1', label: 'AG', state: 'signed-in', paused: false }],
          },
          devin: {
            activeAccountId: 'dv-1',
            accounts: [{ id: 'dv-1', label: 'Devin', state: 'signed-in', paused: false }],
          },
          doubao: {
            activeAccountId: 'db-1',
            accounts: [{ id: 'db-1', label: 'Doubao', state: 'signed-in', paused: false }],
          },
        },
      },
    });

    expect(defaultCoordinatorChoice(s.db, s.team.id)).toBeNull();
  });

  test('defaultCoordinatorChoice accepts Claude Code when signed in on the local server host', () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    insertMachine(s, {
      name: 'mac-server',
      kind: 'local',
      claudeCodeReport: {
        installed: true,
        hostname: 'mac-server',
        models: [],
        auth: { state: 'logged-in' },
      },
      capabilities: withSignedInClaudeCapabilities(),
    });

    expect(defaultCoordinatorChoice(s.db, s.team.id)).toMatchObject({
      reason: 'claude-code',
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('coordinatorRuntimeBlock does not block when local host has no capability information, and blocks only when explicitly reported not installed (#7082)', () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    const containerId = insertMachine(s, {
      name: 'container-host',
      kind: 'local',
      capabilities: null,
      claudeCodeReport: null,
    });

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'claude-code')).toBeNull();
    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'acp:doubao')).toBeNull();

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
        },
      })
      .run();

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'claude-code')).toBeNull();

    s.db
      .update(machineTable)
      .set({
        claudeCodeReport: {
          installed: false,
          hostname: 'container-host',
          models: [],
          auth: { state: 'not-logged-in' },
        },
      })
      .run();

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'claude-code')).toEqual({
      reason: 'not_installed',
      machineId: containerId,
      machineName: 'container-host',
      vendor: 'claude',
      runtime: 'claude',
    });

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'claude',
              installState: 'not_found',
              installable: false,
              authState: 'unknown',
              probedAt: 1,
            },
          ],
        },
      })
      .run();

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'claude-code')).toEqual({
      reason: 'not_installed',
      machineId: containerId,
      machineName: 'container-host',
      vendor: 'claude',
      runtime: 'claude',
    });
  });

  test.each(
    MANAGED_UPDATE_RUNTIMES.filter(
      (runtime) => runtime === 'doubao' || accountVendorOfHarnessRuntime(runtime) !== null,
    ).map((runtime) => (runtime === 'doubao' ? 'acp:doubao' : runtime)),
  )(
    '%s: a machine that has not reported it does not block, a launch that finds none does',
    (provider) => {
      const s = bootServer({ claimHoldMs: 50 });
      servers.push(s);
      insertMachine(s, { name: 'server-host', kind: 'local', capabilities: null });
      const block = (launchError?: string) =>
        coordinatorRuntimeBlock(s.db, s.team.id, provider, launchError);

      expect(block()).toBeNull();
      expect(block('Coordinator runtime x is unavailable: probe_failed')).toBeNull();
      expect(block('Coordinator runtime x is unavailable: not_found')).toMatchObject({
        reason: 'not_installed',
        machineName: 'server-host',
      });

      s.db
        .update(machineTable)
        .set({ capabilities: { osPlatform: 'darwin', mcpServers: [], skills: [], runtimes: [] } })
        .run();
      expect(block()).toBeNull();
    },
  );

  test('after a not_found runtime error prewarm stops repeating and a message says it is not installed', async () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    seedRoute(s, 'coordinator', { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        createdAt: 1,
      })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-prewarm-7049',
        chiefId,
        teamId: s.team.id,
        userId: s.user.id,
        projectId: null,
        title: 'Main',
        createdAt: 1,
        updatedAt: 1,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: 1,
      })
      .run();

    insertMachine(s, { name: 'server-host', kind: 'local', capabilities: null });
    const installation = vi.fn(async () => ({ kind: 'not_found' as const }));
    const base = createCoordinatorRuntimeRegistry().get('pi');
    const registry = createCoordinatorRuntimeRegistry({
      overrides: {
        claude: {
          ...base,
          id: 'claude',
          installation,
        },
      },
    });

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
        dataDir: s.dataDir,
      },
      storageDir: join(s.dataDir, 'streams'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: registry,
      tickMs: 60_000,
    });

    try {
      coordinator.prewarmThread('thread-prewarm-7049');
      await new Promise((r) => setTimeout(r, 80));
      coordinator.prewarmThread('thread-prewarm-7049');
      await new Promise((r) => setTimeout(r, 80));
      coordinator.prewarmThread('thread-prewarm-7049');
      await new Promise((r) => setTimeout(r, 80));
      expect(installation).toHaveBeenCalledTimes(1);

      sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
        threadId: 'thread-prewarm-7049',
        content: 'hello',
      });
      coordinator.wake('thread-prewarm-7049');
      await coordinator.idle();
      const reply = s.db
        .select()
        .from(chiefMessage)
        .all()
        .map((row) => JSON.stringify(row.content));
      expect(reply.join('\n')).toContain('not_installed');
    } finally {
      await coordinator.close();
    }
  });

  test('does not block single-OS-user runner runtimes when host login is detected or runtime authState is logged_in', () => {
    const s = bootServer({ claimHoldMs: 50 });
    servers.push(s);

    const machineId = insertMachine(s, {
      name: 'host-doubao',
      kind: 'local',
      capabilities: {
        osPlatform: 'linux',
        mcpServers: [],
        skills: [],
        accounts: {
          doubao: {
            activeAccountId: null,
            accounts: [],
            canSignIn: true,
            detected: { identity: 'ID 1014187177031284' },
          },
        },
      },
    });

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'acp:doubao')).toBeNull();

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'doubao',
              installState: 'available',
              version: '2.43.1',
              installable: true,
              authState: 'logged_in',
              probedAt: 1,
            },
          ],
          accounts: {
            doubao: {
              activeAccountId: null,
              accounts: [],
              canSignIn: true,
            },
          },
        },
      })
      .run();

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'acp:doubao')).toBeNull();

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'doubao',
              installState: 'available',
              version: '2.43.1',
              installable: true,
              authState: 'logged_out',
              probedAt: 1,
            },
          ],
          accounts: {
            doubao: {
              activeAccountId: null,
              accounts: [],
              canSignIn: true,
            },
          },
        },
      })
      .run();

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'acp:doubao')).toEqual({
      reason: 'signed_out',
      machineId,
      machineName: 'host-doubao',
      vendor: 'doubao',
    });

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
          runtimes: [
            {
              runtime: 'doubao',
              installState: 'available',
              version: '2.43.1',
              installable: true,
              authState: 'logged_in',
              probedAt: 1,
            },
          ],
          accounts: {
            doubao: {
              activeAccountId: 'db-1',
              accounts: [{ id: 'db-1', label: 'Doubao', state: 'signed-out', paused: false }],
              canSignIn: true,
            },
          },
        },
      })
      .run();

    expect(coordinatorRuntimeBlock(s.db, s.team.id, 'acp:doubao')).toEqual({
      reason: 'signed_out',
      machineId,
      machineName: 'host-doubao',
      vendor: 'doubao',
      signInAgainAccountId: 'db-1',
    });
  });
});
