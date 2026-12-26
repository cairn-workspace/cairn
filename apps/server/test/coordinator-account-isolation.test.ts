import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineAccountEntry } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDirs } from '../../../scripts/testing/test-tmpdir.mjs';
import { chief, chiefThread, provider, session } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { selectCoordinatorAccount } from '../src/services/coordinator/coordinator-account.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
  releaseTestTempDirs(tempDirs.splice(0));
});

function createLoadConfigStyleDirs() {
  const homeDir = makeTestTempDir('coord-acct-iso-home-');
  tempDirs.push(homeDir);
  const dataDir = join(homeDir, 'server');
  mkdirSync(dataDir, { recursive: true });
  return { homeDir, dataDir };
}

function bootWithLayout() {
  const { homeDir, dataDir } = createLoadConfigStyleDirs();
  const s = bootServer({ homeDir, dataDir });
  disposables.push(() => s.dispose());
  return s;
}

function seedAntigravityMachine(
  s: ReturnType<typeof bootWithLayout>,
  accounts: MachineAccountEntry[],
  activeAccountId: string,
  extraAccounts: Record<string, unknown> = {},
) {
  return insertMachine(s, {
    name: 'mac-mini-local',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: {
        ...extraAccounts,
        antigravity: { activeAccountId, accounts },
      },
    },
  });
}

describe('coordinator account isolation (PR 1 of #7260)', () => {
  test('resolves isolated antigravity account env from homeDir (not dataDir = homeDir/server)', () => {
    const s = bootWithLayout();
    expect(s.dataDir).toBe(join(s.homeDir, 'server'));
    const acctId = 'acct-ag-isolated';
    const accountDir = join(s.homeDir, 'accounts', 'antigravity', acctId);
    const geminiDir = join(accountDir, '.gemini');
    mkdirSync(geminiDir, { recursive: true });

    seedAntigravityMachine(
      s,
      [
        {
          id: acctId,
          label: 'AG Isolated',
          identity: 'isolated@example.com',
          state: 'signed-in',
          paused: false,
        },
      ],
      acctId,
    );

    const selection = selectCoordinatorAccount(
      { db: s.db, homeDir: s.homeDir, dataDir: s.dataDir },
      { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
    );

    expect(selection.kind).toBe('selected');
    if (selection.kind !== 'selected') throw new Error('expected selected account');
    expect(selection.env).toMatchObject({
      GEMINI_HOME: geminiDir,
      HOME: accountDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    });
    expect(selection.env.GEMINI_HOME).not.toContain(s.dataDir);
  });

  test('fails closed when isolated account directory is missing instead of returning empty env', () => {
    const s = bootWithLayout();
    const acctId = 'acct-ag-missing';
    seedAntigravityMachine(
      s,
      [
        {
          id: acctId,
          label: 'AG Missing',
          identity: 'missing@example.com',
          state: 'signed-in',
          paused: false,
        },
      ],
      acctId,
    );

    expect(() =>
      selectCoordinatorAccount(
        { db: s.db, homeDir: s.homeDir, dataDir: s.dataDir },
        { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
      ),
    ).toThrow(/missing|refus/i);
  });

  test('fails closed when homeDir is omitted for a non-hostLogin isolated account', () => {
    const s = bootWithLayout();
    const acctId = 'acct-ag-no-home';
    // Even if someone mistakenly created the dir under dataDir, passing only dataDir must fail closed.
    mkdirSync(join(s.dataDir, 'accounts', 'antigravity', acctId, '.gemini'), { recursive: true });
    seedAntigravityMachine(
      s,
      [
        {
          id: acctId,
          label: 'AG Wrong Root',
          state: 'signed-in',
          paused: false,
        },
      ],
      acctId,
    );

    expect(() =>
      selectCoordinatorAccount(
        { db: s.db, dataDir: s.dataDir },
        { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
      ),
    ).toThrow(/homeDir|refus/i);
  });

  test('allows empty launch env explicitly for hostLogin: true accounts', () => {
    const s = bootWithLayout();
    const acctId = 'acct-ag-host';
    seedAntigravityMachine(
      s,
      [
        {
          id: acctId,
          label: 'AG Host Login',
          identity: 'host@example.com',
          state: 'signed-in',
          paused: false,
          hostLogin: true,
        },
      ],
      acctId,
    );

    const selection = selectCoordinatorAccount(
      { db: s.db, homeDir: s.homeDir, dataDir: s.dataDir },
      { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
    );
    expect(selection.kind).toBe('selected');
    if (selection.kind !== 'selected') throw new Error('expected selected account');
    expect(selection.env).toEqual({});
  });

  test('system prompt omits Current runtime: and activeAccount=', async () => {
    const s = bootWithLayout();
    seedAntigravityMachine(
      s,
      [
        {
          id: 'acct-ag-prompt',
          label: 'AG Prompt',
          identity: 'secret-label-account@example.com',
          state: 'signed-in',
          paused: false,
        },
      ],
      'acct-ag-prompt',
    );

    const loader = defaultAppendSystemPromptLoader(s.db, s.dataDir, s.skillsDir);
    const prompt = await loader({
      teamId: s.team.id,
      threadId: 'thread-no-acct',
      projectId: null,
      runtime: 'antigravity',
    });

    expect(prompt).not.toContain('Current runtime:');
    expect(prompt).not.toContain('activeAccount=');
    expect(prompt).not.toContain('secret-label-account@example.com');
  });

  test('get_runtime_info MCP returns actual bound account for current harness vendor without secrets', async () => {
    const s = bootWithLayout();
    const rawApiKey = 'sk-runtime-info-secret-123456';
    const rawSecretVal = 'ghp_runtime_info_token_654321';
    const now = nowMs();

    createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'PRIVATE_TOKEN', value: rawSecretVal, description: 'secret' },
    );
    s.db
      .insert(provider)
      .values({
        id: 'prov-rt-info',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.example/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [],
        apiKeyCipher: s.secretBox.seal(rawApiKey),
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Put claude first in capabilities.accounts to verify we never fall back to Object.values(accounts)[0].
    seedAntigravityMachine(
      s,
      [
        {
          id: 'acct-ag-active',
          label: 'AG Active',
          identity: 'active-ag@example.com',
          plan: 'pro',
          state: 'signed-in',
          paused: false,
        },
        {
          id: 'acct-ag-bound',
          label: 'AG Bound',
          identity: 'bound-ag@example.com',
          plan: 'ultra',
          state: 'signed-in',
          paused: false,
        },
      ],
      'acct-ag-active',
      {
        claude: {
          activeAccountId: 'acct-claude-wrong',
          accounts: [
            {
              id: 'acct-claude-wrong',
              label: 'Wrong Claude',
              identity: 'wrong-claude@example.com',
              plan: 'max',
              state: 'signed-in',
              paused: false,
            },
          ],
        },
      },
    );

    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.homeDir, 'streams') });
    const sessionId = 'sess-rt-info-1';
    const threadId = 'chief-rt-info-1';
    s.db
      .insert(chief)
      .values({
        id: 'chief-rt-1',
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-rt-1',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Runtime Info',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'antigravity',
        sessionId,
        sessionOpenedAt: now,
        modelChoice: { provider: 'antigravity', modelId: 'gemini-4-hydrogen', thinkingLevel: null },
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'coordinator',
        runtime: 'antigravity',
        status: 'active',
        parentChiefThreadId: threadId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    store.writeSessionMetadata(sessionId, { accountId: 'acct-ag-bound' });

    expect(COORDINATOR_CORE_TOOL_NAMES).toContain('get_runtime_info');
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId,
      threadId,
      homeDir: s.homeDir,
      dataDir: s.dataDir,
      attachmentsDir: s.attachmentsDir,
    });
    const tool = tools.find((t) => t.name === 'get_runtime_info');
    expect(tool).toBeDefined();

    const result = await tool?.invoke({});
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(rawApiKey);
    expect(serialized).not.toContain(rawSecretVal);
    expect(serialized).not.toContain('apiKeyCipher');
    expect(serialized).not.toContain('sk-runtime');
    expect(serialized).not.toContain('ghp_runtime');

    expect(result).toMatchObject({
      liveSession: {
        sessionId,
        threadId,
        sessionRuntime: 'antigravity',
        harness: 'antigravity',
        vendor: 'antigravity',
        accountId: 'acct-ag-bound',
        modelChoice: { provider: 'antigravity', modelId: 'gemini-4-hydrogen', thinkingLevel: null },
        account: {
          id: 'acct-ag-bound',
          label: 'bound-ag@example.com',
          identity: 'bound-ag@example.com',
          plan: 'ultra',
          state: 'signed-in',
          paused: false,
          hostLogin: false,
          machineName: 'mac-mini-local',
        },
      },
    });
  });
});
