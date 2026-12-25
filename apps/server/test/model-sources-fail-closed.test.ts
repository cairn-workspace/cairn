import {
  ACCOUNT_VENDORS,
  type MachineCapabilities,
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, provider as providerTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { defaultCoordinatorChoice } from '../src/services/providers/routing-defaults.js';
import { listRoutingSettings } from '../src/services/providers/routing-rules.js';
import { listLiveModelCatalog } from '../src/services/providers/top-models.js';
import {
  acpAgentAccountReady,
  workerToolsRefusal,
} from '../src/services/tasks/dispatch-eligibility.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function buildAllRuntimes(
  authOverrides: Partial<Record<string, OarRuntimeInventoryEntry['authState']>> = {},
): OarRuntimeInventoryEntry[] {
  const now = nowMs();
  return OAR_MANAGED_HARNESSES.map((h) => ({
    runtime: h.id,
    installState: 'available' as const,
    version: '1.0.0',
    installable: true,
    authState: authOverrides[h.id] ?? 'logged_in',
    models:
      h.id === 'dsh'
        ? [
            { id: 'deepseek-official/deepseek-flash', name: 'DeepSeek Flash' },
            { id: 'deepseek-official/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
          ]
        : [{ id: `${h.id}-model`, name: `${h.label} Model` }],
    probedAt: now,
  }));
}

function emptyVendorAccounts(): NonNullable<MachineCapabilities['accounts']> {
  return Object.fromEntries(
    ACCOUNT_VENDORS.map((vendor) => [
      vendor,
      {
        activeAccountId: null,
        accounts: [],
        canSignIn: true,
        detected: { identity: `detected-${vendor}@example.com` },
      },
    ]),
  );
}

function dirtyMachineCapabilities(options: {
  includeAccounts: boolean;
  authOverrides?: Partial<Record<string, OarRuntimeInventoryEntry['authState']>>;
  extraAcpAgents?: NonNullable<MachineCapabilities['acp']>['agents'];
}): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    runtimes: buildAllRuntimes(options.authOverrides),
    devin: {
      installed: true,
      version: '1.0.0',
      models: [{ id: 'swe-2-1-xhigh', name: 'SWE 2.1 xHigh' }],
    },
    antigravity: {
      installed: true,
      version: '1.0.0',
      authenticated: true,
      models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
    },
    acp: {
      agents: [
        {
          id: 'doubao',
          name: '豆包 (Doubao)',
          status: 'available',
          source: 'auto',
          models: [
            { id: '9', name: 'Auto' },
            { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo' },
          ],
        },
        {
          id: 'kiro',
          name: 'Kiro CLI',
          status: 'available',
          source: 'auto',
          models: [{ id: 'default', name: 'Kiro' }],
        },
        ...(options.extraAcpAgents ?? []),
      ],
    },
    ...(options.includeAccounts ? { accounts: emptyVendorAccounts() } : {}),
  };
}

describe('fail-closed model source gating across all 25 OAR_HARNESS_CATALOG harnesses and ACP', () => {
  test('Scenario A: dirty machine with zero imported accounts keeps every non-pi source non-runnable and leaves default coordinator empty', () => {
    expect(Object.keys(OAR_HARNESS_CATALOG)).toHaveLength(25);

    const s = bootServer();
    disposables.push(() => s.dispose());

    const macId = insertMachine(s, { name: 'dirty-macbook-unsupported' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        claudeCodeReport: {
          installed: true,
          hostname: 'dirty-macbook-unsupported',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
          auth: { state: 'logged-in' },
        },
        capabilities: dirtyMachineCapabilities({
          includeAccounts: true,
          authOverrides: { dsh: 'unsupported', fx: 'unsupported' },
        }),
      })
      .where(eq(machineTable.id, macId))
      .run();

    const linuxId = insertMachine(s, { name: 'dirty-linux-logged-in' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        capabilities: dirtyMachineCapabilities({
          includeAccounts: true,
          authOverrides: { dsh: 'logged_in', fx: 'logged_in' },
        }),
      })
      .where(eq(machineTable.id, linuxId))
      .run();

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    const nonPiSources = sources.filter((src) => src.runtime !== 'pi');

    for (const h of OAR_MANAGED_HARNESSES) {
      if (h.id === 'pi' || workerToolsRefusal(h.id) !== null) continue;
      const expectedRuntime = h.id === 'claude' ? 'claude-code' : h.id;
      const matching = nonPiSources.filter((src) => src.runtime === expectedRuntime);
      expect(matching.length, `expected discovered source for ${h.id}`).toBeGreaterThan(0);
      for (const src of matching) {
        expect(src.runnable, `expected ${h.id} on ${src.hostname} to be non-runnable`).toBe(false);
      }
    }

    for (const acpProvider of ['acp:doubao', 'acp:kiro']) {
      const matching = nonPiSources.filter((src) => src.provider === acpProvider);
      expect(matching.length, `expected discovered source for ${acpProvider}`).toBeGreaterThan(0);
      for (const src of matching) {
        expect(src.runnable, `expected ${acpProvider} to be non-runnable`).toBe(false);
      }
    }

    expect(listLiveModelCatalog(s.db, s.team.id, { runnableOnly: true }).sources).toEqual([]);
    expect(defaultCoordinatorChoice(s.db, s.team.id)).toBeNull();
    expect(listRoutingSettings(s.db, s.team.id).coordinatorDefault).toEqual({
      reason: 'none',
      provider: null,
      modelId: null,
    });
  });

  test('Scenario B: startup race with capabilities.accounts undefined stays fail-closed for all runner harnesses and auto/unmarked ACP agents', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const id = insertMachine(s, { name: 'race-macbook' });
    const capabilities = dirtyMachineCapabilities({
      includeAccounts: false,
      authOverrides: { dsh: 'unsupported', fx: 'logged_in' },
      extraAcpAgents: [
        {
          id: 'unmarked-acp',
          name: 'Unmarked ACP',
          status: 'available',
          models: [{ id: 'default', name: 'Unmarked' }],
        },
      ],
    });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: nowMs(),
        claudeCodeReport: {
          installed: true,
          hostname: 'race-macbook',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
          login: { state: 'ok' },
        },
        capabilities,
      })
      .where(eq(machineTable.id, id))
      .run();

    const row = s.db.select().from(machineTable).where(eq(machineTable.id, id)).get()!;
    expect(acpAgentAccountReady(row, 'doubao', 'auto')).toBe(false);
    expect(acpAgentAccountReady(row, 'kiro', 'auto')).toBe(false);
    expect(acpAgentAccountReady(row, 'unmarked-acp', undefined)).toBe(false);

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    const nonPiSources = sources.filter((src) => src.runtime !== 'pi');
    expect(nonPiSources.length).toBeGreaterThan(0);
    for (const src of nonPiSources) {
      expect(src.runnable, `startup race leaked ${src.provider ?? src.runtime} as runnable`).toBe(
        false,
      );
    }

    expect(listLiveModelCatalog(s.db, s.team.id, { runnableOnly: true }).sources).toEqual([]);
    expect(defaultCoordinatorChoice(s.db, s.team.id)).toBeNull();
  });

  test('Scenario C: explicit account imports, config ACP agents, and configured team providers become runnable while everything else stays closed', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = nowMs();

    const accounts = emptyVendorAccounts();
    accounts.doubao = {
      activeAccountId: 'acct-doubao',
      accounts: [
        { id: 'acct-doubao', label: '豆包', identity: 'ID 999', state: 'signed-in', paused: false },
      ],
      canSignIn: true,
    };
    accounts.claude = {
      activeAccountId: 'acct-claude',
      accounts: [
        {
          id: 'acct-claude',
          label: 'Claude',
          identity: 'u@anthropic.test',
          state: 'signed-in',
          paused: false,
        },
      ],
      canSignIn: true,
    };
    accounts.codebuddy = {
      activeAccountId: 'acct-cb',
      accounts: [
        {
          id: 'acct-cb',
          label: 'CodeBuddy',
          identity: 'u@cb.test',
          state: 'signed-in',
          paused: false,
        },
      ],
      canSignIn: true,
    };

    const machineId = insertMachine(s, { name: 'whitelisted-macbook' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        lastSeenAt: now,
        capabilities: {
          ...dirtyMachineCapabilities({
            includeAccounts: false,
            authOverrides: { dsh: 'unsupported', fx: 'unsupported' },
            extraAcpAgents: [
              {
                id: 'custom-config-acp',
                name: 'Custom Config ACP',
                status: 'available',
                source: 'config',
                models: [{ id: 'custom-m1', name: 'Custom M1' }],
              },
            ],
          }),
          accounts,
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    s.db
      .insert(providerTable)
      .values({
        id: 'prov-dsh-explicit',
        teamId: s.team.id,
        providerId: 'dsh',
        label: 'DSH',
        baseUrl: 'https://api.deepseek.com/v1',
        api: 'openai-completions',
        apiKeyCipher: 'encrypted-dsh-key',
        compat: {},
        models: [],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    const runnableOf = (predicate: (src: (typeof sources)[number]) => boolean) =>
      sources.find(predicate)?.runnable;

    expect(runnableOf((src) => src.provider === 'acp:doubao')).toBe(true);
    expect(runnableOf((src) => src.runtime === 'claude-code')).toBe(true);
    expect(runnableOf((src) => src.runtime === 'codebuddy')).toBe(true);
    expect(runnableOf((src) => src.provider === 'acp:custom-config-acp')).toBe(true);
    expect(runnableOf((src) => src.runtime === 'dsh')).toBe(true);

    expect(runnableOf((src) => src.runtime === 'fx')).toBe(false);
    expect(runnableOf((src) => src.runtime === 'codex')).toBe(false);
    expect(runnableOf((src) => src.provider === 'acp:kiro')).toBe(false);

    const liveRunnable = listLiveModelCatalog(s.db, s.team.id, { runnableOnly: true }).sources;
    const liveProviders = new Set(liveRunnable.map((src) => src.provider));
    expect(liveProviders.has('acp:doubao')).toBe(true);
    expect(liveProviders.has('claude-code')).toBe(true);
    expect(liveProviders.has('codebuddy')).toBe(true);
    expect(liveProviders.has('acp:custom-config-acp')).toBe(true);
    expect(liveProviders.has('dsh')).toBe(true);
    expect(liveProviders.has('fx')).toBe(false);
    expect(liveProviders.has('acp:kiro')).toBe(false);

    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();
    const afterOffline = getModelSources({ db: s.db }, s.team.id).sources;
    expect(afterOffline.find((src) => src.provider === 'acp:custom-config-acp')?.runnable).toBe(
      false,
    );
  });
});
