import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  accountDirFor,
  type Runtime,
  type SessionOptions,
} from '@cairn/oar-runtime';
import { TOOL_NAMES } from '@cairn/shared';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { resolveCoordinatorRuntimeInfo } from '../src/runtime/coordinator/agent-settings-control-plane.js';
import {
  assertCoordinatorAccountLaunchEnv,
  selectCoordinatorAccount,
} from '../src/runtime/coordinator/coordinator-account.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { COORDINATOR_CORE_TOOL_NAMES } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { handleGetRuntimeAndQuota } from '../src/runtime/coordinator/oar-coordinator-mcp-query.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { defaultAppendSystemPromptLoader } from '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeServer(): TestServer {
  const s = bootServer({ authToken: 'owner-token-coord-isolation' });
  disposables.push(() => s.dispose());
  return s;
}

describe('Coordinator account isolation and get_runtime_info (#7260 PR 1)', () => {
  test('selectCoordinatorAccount resolves isolated account env from homeDir instead of server dataDir', () => {
    const s = makeServer();
    const homeDir = makeTempDir('cairn-home-');
    const serverDataDir = join(homeDir, 'server');
    mkdirSync(serverDataDir, { recursive: true });
    mkdirSync(accountDirFor(homeDir, 'antigravity', 'acct-agy-1'), { recursive: true });

    insertMachine(s, {
      name: 'mac-mini',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-agy-1',
            accounts: [
              {
                id: 'acct-agy-1',
                label: 'Work AGY',
                identity: 'work-agy@example.test',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      },
    });

    const selection = selectCoordinatorAccount(
      { db: s.db, homeDir },
      { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
    );

    expect(selection.kind).toBe('selected');
    if (selection.kind !== 'selected') return;
    expect(selection.missingAccountDir).toBeUndefined();
    const launchEnv = assertCoordinatorAccountLaunchEnv(selection);
    expect(launchEnv).toBeDefined();
    expect(Object.keys(launchEnv ?? {}).length).toBeGreaterThan(0);
    expect(Object.values(launchEnv ?? {}).some((v) => v.includes(homeDir))).toBe(true);
    expect(Object.values(launchEnv ?? {}).some((v) => v.includes(serverDataDir))).toBe(false);
  });

  test.each(['antigravity', 'claude', 'codex'] as const)(
    'the started Coordinator opens %s on the directory the Runner made for the account',
    async (vendor) => {
      const s = makeServer();
      const homeDir = makeTempDir('cairn-home-started-');
      const dataDir = join(homeDir, 'server');
      mkdirSync(dataDir, { recursive: true });
      const accountDir = accountDirFor(homeDir, vendor, 'acct-added');
      mkdirSync(accountDir, { recursive: true });
      insertMachine(s, {
        name: 'mac-mini',
        kind: 'local',
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            [vendor]: {
              activeAccountId: 'acct-added',
              accounts: [
                {
                  id: 'acct-added',
                  label: 'Added in Cairn',
                  identity: 'added@example.test',
                  state: 'signed-in',
                  paused: false,
                },
              ],
            },
          },
        },
      });

      const opened: Array<Readonly<Record<string, string | null>>> = [];
      const runtime: Runtime = {
        ...createCoordinatorRuntimeRegistry().get('pi'),
        id: vendor,
        async installation() {
          return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
        },
        async session(_installation: AvailableInstallation, options: SessionOptions) {
          opened.push(options.env ?? {});
          throw new Error('opened');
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
        oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { [vendor]: runtime } }),
        tickMs: 60_000,
      });
      disposables.push(() => coordinator.close());

      await expect(
        coordinator.supervisor.checkReadiness({
          teamId: s.team.id,
          runtime: vendor,
          provider: vendor,
          model: 'model-under-test',
        }),
      ).rejects.toThrow('opened');
      expect(opened).toHaveLength(1);
      expect(Object.values(opened[0] ?? {}).some((value) => value?.startsWith(accountDir))).toBe(
        true,
      );
    },
  );

  test('an added account without a known home is refused instead of using the host login', () => {
    const s = makeServer();
    insertMachine(s, {
      name: 'mac-mini',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          codex: {
            activeAccountId: 'acct-added',
            accounts: [
              {
                id: 'acct-added',
                label: 'Added',
                identity: 'added@example.test',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      },
    });
    const selection = selectCoordinatorAccount(
      { db: s.db, homeDir: undefined },
      { teamId: s.team.id, runtime: 'codex', model: 'gpt-5-codex' },
    );
    expect(() => assertCoordinatorAccountLaunchEnv(selection)).toThrow(/refusing to fall back/i);
  });

  test('refuses to fall back to host env when isolated account directory is missing under homeDir', () => {
    const s = makeServer();
    const homeDir = makeTempDir('cairn-home-missing-');
    const serverDataDir = join(homeDir, 'server');
    mkdirSync(serverDataDir, { recursive: true });

    insertMachine(s, {
      name: 'mac-mini',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-missing',
            accounts: [
              {
                id: 'acct-missing',
                label: 'Missing AGY',
                identity: 'missing@example.test',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      },
    });

    const selection = selectCoordinatorAccount(
      { db: s.db, homeDir },
      { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
    );

    expect(selection.kind).toBe('selected');
    if (selection.kind !== 'selected') return;
    expect(selection.missingAccountDir).toBe(accountDirFor(homeDir, 'antigravity', 'acct-missing'));
    expect(() => assertCoordinatorAccountLaunchEnv(selection)).toThrow(/refusing to fall back/i);
  });

  test('allows explicit hostLogin accounts without an isolated account directory', () => {
    const s = makeServer();
    const homeDir = makeTempDir('cairn-home-hostlogin-');

    insertMachine(s, {
      name: 'mac-mini',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-host',
            accounts: [
              {
                id: 'acct-host',
                label: 'Host AGY',
                identity: 'host@example.test',
                state: 'signed-in',
                hostLogin: true,
                paused: false,
              },
            ],
          },
        },
      },
    });

    const selection = selectCoordinatorAccount(
      { db: s.db, homeDir },
      { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
    );

    expect(selection.kind).toBe('selected');
    if (selection.kind !== 'selected') return;
    expect(selection.missingAccountDir).toBeUndefined();
    expect(assertCoordinatorAccountLaunchEnv(selection)).toEqual({});
  });

  test('resolveCoordinatorRuntimeInfo selects active harness vendor and prompt omits Current runtime line', async () => {
    const s = makeServer();
    const machineId = insertMachine(s, {
      name: 'studio-mini',
      kind: 'local',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: 'acct-claude',
            accounts: [
              {
                id: 'acct-claude',
                label: 'Wrong Vendor Claude',
                identity: 'claude-first@example.test',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
          codex: {
            activeAccountId: 'acct-codex',
            accounts: [
              {
                id: 'acct-codex',
                label: 'Active Codex',
                identity: 'codex-active@example.test',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      },
    });

    seedRoute(s, 'coordinator', {
      provider: 'codex',
      modelId: 'gpt-5.4',
      machineId,
    });

    const info = resolveCoordinatorRuntimeInfo(s.db, s.team.id, { runtime: 'codex' });
    expect(info).toEqual({
      runtime: 'codex',
      harness: 'codex',
      vendor: 'codex',
      model: 'gpt-5.4',
      machine: 'studio-mini',
      accountId: 'acct-codex',
      activeAccount: 'codex-active@example.test',
    });

    expect(TOOL_NAMES.getRuntimeAndQuota).toBe('get_runtime_and_quota');
    expect(COORDINATOR_CORE_TOOL_NAMES).toContain('get_runtime_and_quota');

    const toolResult = await handleGetRuntimeAndQuota({
      db: s.db,
      teamId: s.team.id,
    });
    expect(toolResult).toMatchObject({
      runtime: 'codex',
      harness: 'codex',
      vendor: 'codex',
      model: 'gpt-5.4',
      machine: 'studio-mini',
      accountId: 'acct-codex',
      activeAccount: 'codex-active@example.test',
      settingsReadAllowed: true,
    });

    const loader = defaultAppendSystemPromptLoader(s.db, s.dataDir, undefined);
    const prompt = await loader({
      teamId: s.team.id,
      threadId: 'chief-1',
      projectId: null,
      runtime: 'codex',
      cwd: s.dataDir,
    });
    expect(prompt).not.toContain('Current runtime:');
    expect(prompt).not.toContain('activeAccount=');
  });
});
