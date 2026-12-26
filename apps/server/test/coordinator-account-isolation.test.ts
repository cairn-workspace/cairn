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
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
import { resolveCoordinatorRuntimeInfo } from '../src/services/coordinator/agent-settings-control-plane.js';
import {
  assertCoordinatorAccountLaunchEnv,
  selectCoordinatorAccount,
} from '../src/services/coordinator/coordinator-account.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import {
  COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import {
  composeTurnPrompt,
  defaultAppendSystemPromptLoader,
} from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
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
      harness: 'codex',
      vendor: 'codex',
      machine: 'studio-mini',
      activeAccount: 'codex-active@example.test',
    });

    expect('getRuntimeInfo' in TOOL_NAMES).toBe(false);
    expect(COORDINATOR_CORE_TOOL_NAMES as readonly string[]).not.toContain('get_runtime_info');
    expect(COORDINATOR_ALWAYS_LOAD_TOOL_NAMES.has('get_runtime_info')).toBe(false);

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

    const state = {
      deps: { db: s.db, streamsDir: s.dataDir },
      reanchorTracker: {
        reset: () => {},
        peekTurn: () => 0,
        next: () => null,
      },
      subdirAgentsTracker: { drainTailDeltas: () => [] },
    } as never;
    const managed = {
      teamId: s.team.id,
      threadId: 'chief-1',
      projectId: null,
      runtime: 'codex',
      sessionId: 'sess-1',
      live: { runEpoch: 1 },
      pendingSystemPreamble: null,
      pendingToolsChangedNotice: null,
      pendingShadowIncrementalTurns: [],
      lastDeliveredRuntimeIdentity: null,
      currentToolSnapshot: [],
    } as never;

    const first = composeTurnPrompt(state, managed, 'hello', {
      handoff: null,
      includeMemoryTail: false,
    });
    expect(first.text).toContain(
      '[Runtime context] Current runtime: harness=codex machine=studio-mini activeAccount=codex-active@example.test',
    );
    expect(first.runtimeIdentity).toBe(
      'Current runtime: harness=codex machine=studio-mini activeAccount=codex-active@example.test',
    );
    (managed as { lastDeliveredRuntimeIdentity: string | null }).lastDeliveredRuntimeIdentity =
      first.runtimeIdentity;

    const unchanged = composeTurnPrompt(state, managed, 'next question', {
      handoff: null,
      includeMemoryTail: false,
    });
    expect(unchanged.text).not.toContain('[Runtime context]');
    expect(unchanged.runtimeIdentity).toBeNull();

    s.db
      .update(machine)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            codex: {
              activeAccountId: 'acct-codex-2',
              accounts: [
                {
                  id: 'acct-codex-2',
                  label: 'Second Codex',
                  identity: 'codex-second@example.test',
                  state: 'signed-in',
                  paused: false,
                },
              ],
            },
          },
        },
      })
      .where(eq(machine.id, machineId))
      .run();

    const switched = composeTurnPrompt(state, managed, 'who am i?', {
      handoff: null,
      includeMemoryTail: false,
    });
    expect(switched.text).toContain(
      '[Runtime context] Current runtime: harness=codex machine=studio-mini activeAccount=codex-second@example.test',
    );
    (managed as { lastDeliveredRuntimeIdentity: string | null }).lastDeliveredRuntimeIdentity =
      switched.runtimeIdentity;

    const afterHandoff = composeTurnPrompt(state, managed, 'after reset', {
      handoff: { since: null },
      includeMemoryTail: false,
    });
    expect(afterHandoff.text).toContain(
      '[Runtime context] Current runtime: harness=codex machine=studio-mini activeAccount=codex-second@example.test',
    );
  });
});
