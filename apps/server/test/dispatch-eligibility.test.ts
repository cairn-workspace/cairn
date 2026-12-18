import {
  AGENT_TOOL_PUSH,
  type ClaudeCodeReport,
  GITHUB_PUSH_REPORT_MAX_AGE_MS,
  type MachineCapabilities,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  MODEL_SOURCE_RUNTIME_LABELS,
  OAR_MANAGED_HARNESSES,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { CODEX_PROVIDER_ID } from '../src/coordinator/codex-login.js';
import { machine, provider as providerTable } from '../src/db/schema.js';
import { t } from '../src/lib/ui.js';
import {
  antigravityUsable,
  availableRuntimes,
  claudeCodeUsable,
  codexProviderKeyed,
  devinUsable,
  type EligibilityInput,
  githubPushCapable,
  harnessRuntimeForProvider,
  harnessRuntimeForTeamProvider,
  hasDevinStaticProvider,
  homeMachineRejectReason,
  machineEligibility,
  missingCapabilityItems,
  providerHasServerApiKey,
  requiredGithubPushRepoForStep,
  runnerCannotConnect,
  runnerVendorSignedIn,
  runtimeGatePasses,
  stepRuntimeFor,
} from '../src/services/dispatch-eligibility.js';
import { bootServer, insertMachine } from './helpers.js';

describe('dispatch-eligibility fail-closed runtime routing', () => {
  test('never silently falls back non-Pi OAR harnesses to pi, while preserving keyed opencode-go', async () => {
    const s = await bootServer();
    try {
      const now = Date.now();
      for (const h of OAR_MANAGED_HARNESSES) {
        if (h.id === 'pi') continue;
        s.db
          .insert(providerTable)
          .values({
            id: `prov-de-${h.id}`,
            teamId: s.team.id,
            providerId: h.id,
            label: h.label,
            api: 'openai-completions',
            baseUrl: 'https://api.example.invalid/v1',
            apiKeyCipher: 'encrypted-test-key',
            compat: {},
            models: [],
            createdBy: s.user.id,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        expect(harnessRuntimeForProvider(h.id)).toBe(h.id);
        expect(harnessRuntimeForTeamProvider(s.db, s.team.id, h.id)).toBe(h.id);
      }

      expect(harnessRuntimeForTeamProvider(s.db, s.team.id, 'opencode-go')).toBe('opencode');

      s.db
        .insert(providerTable)
        .values({
          id: 'prov-de-opencode-go',
          teamId: s.team.id,
          providerId: 'opencode-go',
          label: 'OpenCode Go',
          api: 'openai-completions',
          baseUrl: 'https://api.example.invalid/v1',
          apiKeyCipher: 'encrypted-test-key',
          compat: {},
          models: [],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      expect(harnessRuntimeForTeamProvider(s.db, s.team.id, 'opencode-go')).toBe('pi');
    } finally {
      s.dispose();
    }
  });

  test('stepRuntimeFor normalizes claude aliases, preserves backend runtimes, and defaults unknown to pi', () => {
    expect(stepRuntimeFor('claude-code')).toBe('claude-code');
    expect(stepRuntimeFor('claude')).toBe('claude-code');
    expect(stepRuntimeFor('codex')).toBe('codex');
    expect(stepRuntimeFor('kimi')).toBe('kimi');
    expect(stepRuntimeFor('openai')).toBe('pi');
    expect(stepRuntimeFor(null)).toBe('pi');
    expect(stepRuntimeFor(undefined)).toBe('pi');
  });

  test('availableRuntimes orders pi and claude-code first without duplicating aliases', () => {
    const rt = (
      runtime: OarRuntimeInventoryEntry['runtime'],
      installState: OarRuntimeInventoryEntry['installState'],
      authState: OarRuntimeInventoryEntry['authState'],
    ): OarRuntimeInventoryEntry => ({
      runtime,
      installState,
      authState,
      installable: false,
      probedAt: 0,
    });
    const runtimes = availableRuntimes({
      claudeCodeReport: null,
      capabilities: {
        runtimes: [
          rt('pi', 'available', 'unsupported'),
          rt('claude', 'available', 'logged_in'),
          rt('codex', 'available', 'logged_in'),
          rt('kimi', 'available', 'logged_in'),
          rt('devin', 'not_found', 'logged_out'),
        ],
      },
    });
    expect(runtimes).toEqual(['pi', 'claude-code', 'codex', 'kimi']);
  });

  test('runnerVendorSignedIn evaluates capabilities.accounts: a paused account is still signed in; limited and devinStaticKeyed rules', () => {
    const caps = (extra: Partial<MachineCapabilities>): MachineCapabilities => ({
      mcpServers: [],
      skills: [],
      ...extra,
    });

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            accounts: {
              codex: {
                activeAccountId: 'a1',
                accounts: [{ id: 'a1', label: 'A1', state: 'signed-in', paused: false }],
              },
            },
          }),
        },
        'codex',
      ),
    ).toBe(true);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            accounts: {
              codex: {
                activeAccountId: 'a1',
                accounts: [{ id: 'a1', label: 'A1', state: 'limited', paused: false }],
              },
            },
          }),
        },
        'codex',
      ),
    ).toBe(true);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            accounts: {
              codex: {
                activeAccountId: 'a1',
                accounts: [{ id: 'a1', label: 'A1', state: 'signed-in', paused: true }],
              },
            },
          }),
        },
        'codex',
      ),
    ).toBe(true);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            accounts: {
              codex: {
                activeAccountId: null,
                accounts: [{ id: 'a1', label: 'A1', state: 'signed-out', paused: false }],
              },
            },
          }),
        },
        'codex',
        { devinStaticKeyed: true },
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            accounts: {
              devin: {
                activeAccountId: null,
                accounts: [{ id: 'd1', label: 'D1', state: 'signed-out', paused: false }],
              },
            },
          }),
        },
        'devin',
        { devinStaticKeyed: false },
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            accounts: {
              devin: {
                activeAccountId: null,
                accounts: [{ id: 'd1', label: 'D1', state: 'signed-out', paused: false }],
              },
            },
          }),
        },
        'devin',
        { devinStaticKeyed: true },
      ),
    ).toBe(true);
  });

  test('runnerVendorSignedIn evaluates capabilities.runtimes inventory and legacy fallbacks', () => {
    const caps = (extra: Partial<MachineCapabilities>): MachineCapabilities => ({
      mcpServers: [],
      skills: [],
      ...extra,
    });
    const rt = (
      runtime: OarRuntimeInventoryEntry['runtime'],
      installState: OarRuntimeInventoryEntry['installState'],
      authState: OarRuntimeInventoryEntry['authState'],
    ): OarRuntimeInventoryEntry => ({
      runtime,
      installState,
      authState,
      installable: false,
      probedAt: 0,
    });

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            runtimes: [
              rt('codex', 'available', 'logged_out'),
              rt('kimi', 'available', 'logged_in'),
            ],
          }),
        },
        'kimi',
      ),
    ).toBe(true);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            runtimes: [
              rt('codex', 'available', 'logged_in'),
              rt('kimi', 'available', 'logged_out'),
            ],
          }),
        },
        'kimi',
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            runtimes: [rt('kimi', 'not_found', 'logged_in')],
          }),
        },
        'kimi',
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            devin: { installed: true },
            runtimes: [rt('devin', 'available', 'logged_out')],
          }),
        },
        'devin',
        { devinStaticKeyed: false },
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            runtimes: [rt('devin', 'available', 'logged_out')],
          }),
        },
        'devin',
        { devinStaticKeyed: true },
      ),
    ).toBe(true);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            runtimes: [rt('claude', 'available', 'logged_out')],
          }),
        },
        'claude',
        { devinStaticKeyed: true },
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        {
          capabilities: caps({
            devin: { installed: true },
            runtimes: [rt('devin', 'available', 'unknown')],
          }),
        },
        'devin',
      ),
    ).toBe(true);

    expect(
      runnerVendorSignedIn(
        {
          claudeCodeReport: { login: { state: 'ok' } } as never,
        },
        'claude',
      ),
    ).toBe(true);
    expect(
      runnerVendorSignedIn(
        {
          claudeCodeReport: { login: { state: 'ok' } } as never,
        },
        'codex',
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn(
        { capabilities: caps({ antigravity: { installed: true, authenticated: true } }) },
        'antigravity',
      ),
    ).toBe(true);
    expect(
      runnerVendorSignedIn(
        { capabilities: caps({ antigravity: { installed: true, authenticated: false } }) },
        'antigravity',
      ),
    ).toBe(false);
    expect(
      runnerVendorSignedIn(
        { capabilities: caps({ antigravity: { installed: true, authenticated: true } }) },
        'kimi',
      ),
    ).toBe(false);

    expect(
      runnerVendorSignedIn({ capabilities: caps({ devin: { installed: true } }) }, 'devin'),
    ).toBe(true);
    expect(
      runnerVendorSignedIn({ capabilities: caps({ devin: { installed: true } }) }, 'kimi'),
    ).toBe(false);
    expect(
      runnerVendorSignedIn({ capabilities: caps({}) }, 'devin', { devinStaticKeyed: true }),
    ).toBe(true);
    expect(
      runnerVendorSignedIn({ capabilities: caps({}) }, 'devin', { devinStaticKeyed: false }),
    ).toBe(false);
    expect(
      runnerVendorSignedIn({ capabilities: caps({}) }, 'kimi', { devinStaticKeyed: true }),
    ).toBe(false);

    const claudeReport = (overrides: Partial<ClaudeCodeReport>): ClaudeCodeReport => ({
      installed: true,
      hostname: 'runner-1',
      models: [],
      ...overrides,
    });
    expect(
      runnerVendorSignedIn(
        { claudeCodeReport: claudeReport({ login: { state: 'expiring' } }) },
        'claude',
      ),
    ).toBe(true);
    expect(
      runnerVendorSignedIn(
        { claudeCodeReport: claudeReport({ login: { state: 'expired' } }) },
        'claude',
      ),
    ).toBe(false);
    expect(
      runnerVendorSignedIn(
        { claudeCodeReport: claudeReport({ auth: { state: 'logged-in' } }) },
        'claude',
      ),
    ).toBe(true);
    expect(
      runnerVendorSignedIn(
        { claudeCodeReport: claudeReport({ auth: { state: 'not-logged-in' } }) },
        'claude',
      ),
    ).toBe(false);
    expect(runnerVendorSignedIn({ claudeCodeReport: null }, 'claude')).toBe(false);
  });

  test('harnessRuntimeForProvider, providerHasServerApiKey, and hasDevinStaticProvider handle aliases and empty keys', () => {
    const s = bootServer();
    try {
      expect(harnessRuntimeForProvider('claude-code')).toBe('claude');
      expect(harnessRuntimeForProvider('openai')).toBe('pi');
      expect(providerHasServerApiKey(s.db, s.team.id, '')).toBe(false);
      expect(providerHasServerApiKey(s.db, s.team.id, null)).toBe(false);
      expect(providerHasServerApiKey(s.db, s.team.id, undefined)).toBe(false);
      expect(hasDevinStaticProvider(s.db, s.team.id)).toBe(false);

      const now = Date.now();
      s.db
        .insert(providerTable)
        .values({
          id: 'prov-de-devin-static',
          teamId: s.team.id,
          providerId: 'devin',
          label: 'Devin',
          api: 'openai-completions',
          baseUrl: 'https://api.example.invalid/v1',
          apiKeyCipher: 'encrypted-devin-key',
          compat: {},
          models: [],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      expect(hasDevinStaticProvider(s.db, s.team.id)).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('runnerCannotConnect and runtimeGatePasses enforce legacy mac sandbox TLS rules', () => {
    const legacyMacCaps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      osPlatform: 'darwin',
      confinement: {
        state: 'ready',
        invocation: '00000000-0000-4000-8000-000000000001',
        generation: 1,
        revision: 1,
      },
      antigravity: { installed: true, authenticated: true },
    };
    const linuxCaps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      osPlatform: 'linux',
      devin: { installed: true },
    };

    expect(runnerCannotConnect(legacyMacCaps, 'devin', false)).toBe(true);
    expect(runnerCannotConnect(legacyMacCaps, 'antigravity', false)).toBe(true);
    expect(runnerCannotConnect(legacyMacCaps, 'antigravity', true)).toBe(false);
    expect(runnerCannotConnect(legacyMacCaps, 'pi', false)).toBe(false);
    expect(runnerCannotConnect(linuxCaps, 'devin', false)).toBe(false);

    const legacyAntigravityMachine = { claudeCodeReport: null, capabilities: legacyMacCaps };
    expect(runtimeGatePasses(legacyAntigravityMachine, 'antigravity')).toBe(false);
    expect(runtimeGatePasses(legacyAntigravityMachine, 'antigravity', true)).toBe(true);
    expect(runtimeGatePasses({ claudeCodeReport: null, capabilities: null }, 'devin')).toBe(false);
  });

  test('claudeCodeUsable, devinUsable, and antigravityUsable enforce online, availability, and login checks', () => {
    const s = bootServer();
    try {
      const rt = (
        runtime: OarRuntimeInventoryEntry['runtime'],
        installState: OarRuntimeInventoryEntry['installState'],
        authState: OarRuntimeInventoryEntry['authState'],
      ): OarRuntimeInventoryEntry => ({
        runtime,
        installState,
        authState,
        installable: false,
        probedAt: 0,
      });

      const machineCaps = (overrides: Partial<MachineCapabilities>): MachineCapabilities => ({
        mcpServers: [],
        skills: [],
        ...overrides,
      });

      const claudeMachineId = insertMachine(s, { name: 'claude-box' });
      s.db
        .update(machine)
        .set({
          capabilities: machineCaps({ runtimes: [rt('claude', 'available', 'logged_out')] }),
          claudeCodeReport: null,
        })
        .where(eq(machine.id, claudeMachineId))
        .run();
      expect(claudeCodeUsable(s.db, s.team.id)).toBe(false);

      s.db
        .update(machine)
        .set({
          capabilities: machineCaps({ runtimes: [rt('claude', 'available', 'logged_in')] }),
        })
        .where(eq(machine.id, claudeMachineId))
        .run();
      expect(claudeCodeUsable(s.db, s.team.id)).toBe(true);

      const devinMachineId = insertMachine(s, { name: 'devin-box' });
      s.db
        .update(machine)
        .set({
          online: false,
          capabilities: machineCaps({
            devin: { installed: true },
            runtimes: [rt('devin', 'available', 'logged_in')],
          }),
        })
        .where(eq(machine.id, devinMachineId))
        .run();
      expect(devinUsable(s.db, s.team.id)).toBe(false);

      s.db.update(machine).set({ online: true }).where(eq(machine.id, devinMachineId)).run();
      expect(devinUsable(s.db, s.team.id)).toBe(true);

      const now = Date.now();
      s.db
        .insert(providerTable)
        .values({
          id: 'prov-de-devin-usable',
          teamId: s.team.id,
          providerId: 'devin',
          label: 'Devin',
          api: 'openai-completions',
          baseUrl: 'https://api.example.invalid/v1',
          apiKeyCipher: 'encrypted-devin-key',
          compat: {},
          models: [],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      s.db
        .update(machine)
        .set({
          capabilities: machineCaps({}),
        })
        .where(eq(machine.id, devinMachineId))
        .run();
      expect(devinUsable(s.db, s.team.id)).toBe(false);

      s.db
        .update(machine)
        .set({
          capabilities: machineCaps({ devin: { installed: false } }),
        })
        .where(eq(machine.id, devinMachineId))
        .run();
      expect(devinUsable(s.db, s.team.id)).toBe(true);

      const agMachineId = insertMachine(s, { name: 'ag-box' });
      s.db
        .update(machine)
        .set({
          online: false,
          capabilities: machineCaps({ antigravity: { installed: true, authenticated: true } }),
        })
        .where(eq(machine.id, agMachineId))
        .run();
      expect(antigravityUsable(s.db, s.team.id)).toBe(false);

      s.db
        .update(machine)
        .set({
          online: true,
          capabilities: machineCaps({ antigravity: { installed: true, authenticated: false } }),
        })
        .where(eq(machine.id, agMachineId))
        .run();
      expect(antigravityUsable(s.db, s.team.id)).toBe(false);

      s.db
        .update(machine)
        .set({
          online: true,
          capabilities: machineCaps({ antigravity: { installed: true, authenticated: true } }),
        })
        .where(eq(machine.id, agMachineId))
        .run();
      expect(antigravityUsable(s.db, s.team.id)).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('codexProviderKeyed checks for keyed codex provider row', () => {
    const s = bootServer();
    try {
      expect(codexProviderKeyed(s.db, s.team.id)).toBe(false);
      const now = Date.now();
      s.db
        .insert(providerTable)
        .values({
          id: 'prov-de-codex-keyed',
          teamId: s.team.id,
          providerId: CODEX_PROVIDER_ID,
          label: 'Codex',
          api: 'openai-completions',
          baseUrl: 'https://api.example.invalid/v1',
          apiKeyCipher: 'encrypted-codex-key',
          compat: {},
          models: [],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      expect(codexProviderKeyed(s.db, s.team.id)).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('missingCapabilityItems detects OS, MCP server, and model gaps', () => {
    expect(missingCapabilityItems({ capabilities: null, claudeCodeReport: null }, null)).toEqual({
      mcpServers: [],
      models: [],
    });

    const linuxRow = {
      capabilities: {
        mcpServers: ['github'],
        skills: [],
        osPlatform: 'linux' as const,
        runtimes: [
          {
            runtime: 'codex' as const,
            installState: 'available' as const,
            authState: 'logged_in' as const,
            installable: false,
            probedAt: 0,
            models: [{ id: 'gpt-5', name: 'GPT-5' }],
          },
        ],
      },
      claudeCodeReport: { models: [{ id: 'claude-sonnet-4' }] },
    };

    expect(
      missingCapabilityItems(linuxRow, {
        os: 'macos',
        mcpServers: ['GitHub', 'Linear'],
        models: ['claude-sonnet-4', 'gpt-5', 'claude-opus-4'],
      }),
    ).toEqual({
      os: 'macos',
      mcpServers: ['linear'],
      models: ['claude-opus-4'],
    });

    expect(
      missingCapabilityItems(linuxRow, {
        os: 'linux',
        mcpServers: ['github'],
        models: ['claude-sonnet-4'],
      }),
    ).toEqual({
      mcpServers: [],
      models: [],
    });

    const noOsResult = missingCapabilityItems(linuxRow, { mcpServers: [] });
    expect('os' in noOsResult).toBe(false);
  });

  test('homeMachineRejectReason reports missing runtime and claude-code model availability', () => {
    const emptyMachine = { name: 'box-1', claudeCodeReport: null, capabilities: null };
    expect(homeMachineRejectReason(emptyMachine, { provider: 'devin', modelId: 'm1' })).toBe(
      t('http.dispatch.missing_devin', { name: 'box-1' }),
    );
    expect(homeMachineRejectReason(emptyMachine, { provider: 'antigravity', modelId: 'm1' })).toBe(
      t('http.dispatch.missing_antigravity', { name: 'box-1' }),
    );
    expect(homeMachineRejectReason(emptyMachine, { provider: 'codex', modelId: 'm1' })).toBe(
      t('http.dispatch.missing_runtime', {
        name: 'box-1',
        runtime: MODEL_SOURCE_RUNTIME_LABELS.codex,
      }),
    );

    const claudeMachine = {
      name: 'claude-box',
      claudeCodeReport: {
        installed: true,
        hostname: 'claude-box',
        models: [{ id: 'm-reported', name: 'Reported' }],
      },
      capabilities: {
        mcpServers: [],
        skills: [],
        runtimes: [
          {
            runtime: 'pi' as const,
            installState: 'available' as const,
            authState: 'unsupported' as const,
            installable: false,
            probedAt: 0,
          },
          {
            runtime: 'claude' as const,
            installState: 'available' as const,
            authState: 'logged_in' as const,
            installable: false,
            probedAt: 0,
          },
        ],
      },
    };

    expect(homeMachineRejectReason(claudeMachine, { provider: 'openai', modelId: 'gpt-5' })).toBe(
      null,
    );
    expect(homeMachineRejectReason(claudeMachine, { provider: 'claude-code', modelId: '' })).toBe(
      null,
    );

    const catalog = [
      { id: 'm-alive', liveness: 'alive' as const },
      { id: 'm-dead', liveness: 'dead' as const },
    ];
    expect(
      homeMachineRejectReason(
        claudeMachine,
        { provider: 'claude-code', modelId: 'm-dead' },
        catalog,
      ),
    ).toBe(t('http.dispatch.model_delisted', { name: 'claude-box', model: 'm-dead' }));
    expect(
      homeMachineRejectReason(
        claudeMachine,
        { provider: 'claude-code', modelId: 'm-alive' },
        catalog,
      ),
    ).toBe(null);

    const noReportMachine = { ...claudeMachine, claudeCodeReport: null };
    expect(
      homeMachineRejectReason(
        noReportMachine,
        { provider: 'claude-code', modelId: 'm-missing' },
        [],
      ),
    ).toBe(t('http.dispatch.models_unreported', { name: 'claude-box', model: 'm-missing' }));

    expect(
      homeMachineRejectReason(
        claudeMachine,
        { provider: 'claude-code', modelId: 'm-reported' },
        [],
      ),
    ).toBe(null);
    expect(
      homeMachineRejectReason(claudeMachine, { provider: 'claude-code', modelId: 'm-missing' }, []),
    ).toBe(t('http.dispatch.model_not_configured', { name: 'claude-box', model: 'm-missing' }));
  });

  test('githubPushCapable enforces freshness, login state, and per-repo write access', () => {
    const now = 1_000_000_000;
    const stale = now - GITHUB_PUSH_REPORT_MAX_AGE_MS - 1;

    expect(githubPushCapable(undefined, 'org/repo', now)).toBe(true);
    expect(
      githubPushCapable(
        { githubPush: { login: 'unauthenticated', checkedAt: now, repos: [] } },
        'org/repo',
        now,
      ),
    ).toBe(false);
    expect(
      githubPushCapable(
        { githubPush: { login: 'unauthenticated', checkedAt: stale, repos: [] } },
        'org/repo',
        now,
      ),
    ).toBe(true);
    expect(
      githubPushCapable(
        {
          githubPush: {
            login: 'unknown',
            checkedAt: now,
            repos: [{ repo: 'org/repo', state: 'no-write', checkedAt: now }],
          },
        },
        'org/repo',
        now,
      ),
    ).toBe(true);

    const okReport = {
      githubPush: {
        login: 'ok' as const,
        checkedAt: now,
        repos: [
          { repo: 'org/writable', state: 'write' as const, checkedAt: now },
          { repo: 'Org/ReadOnly', state: 'no-write' as const, checkedAt: now },
          { repo: 'org/unauth', state: 'unauthenticated' as const, checkedAt: now },
          { repo: 'org/stale-readonly', state: 'no-write' as const, checkedAt: stale },
        ],
      },
    };
    expect(githubPushCapable(okReport, 'org/writable', now)).toBe(true);
    expect(githubPushCapable(okReport, 'org/readonly', now)).toBe(false);
    expect(githubPushCapable(okReport, 'org/unauth', now)).toBe(false);
    expect(githubPushCapable(okReport, 'org/stale-readonly', now)).toBe(true);
    expect(githubPushCapable(okReport, 'org/unlisted', now)).toBe(true);
  });

  test('requiredGithubPushRepoForStep checks output type, repo ref, push tool, and step kind', () => {
    const ghProject = { repoKind: 'github' as const, githubRepo: 'acme/app' };
    const localProject = { repoKind: 'local' as const, githubRepo: null };
    const pushTools = [AGENT_TOOL_PUSH];
    const localMergePrompt = JSON.stringify({
      kind: 'local-merge',
      command: {
        projectId: 'proj-1',
        buildId: 'build-1',
        defaultBranch: 'main',
        workBranch: 'feat/x',
        judgedBase: 'a'.repeat(40),
        judgedHead: 'b'.repeat(40),
        message: 'merge',
        identity: { name: 'Dev', email: 'dev@example.com' },
      },
    });
    const attachVerifyPrompt = `${JSON.stringify({ kind: 'verify', evidence: 'attachments' })}\ncheck`;
    const repoVerifyPrompt = `${JSON.stringify({ kind: 'verify', evidence: 'repo' })}\ncheck`;

    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'build', prompt: null },
        todo: { output: 'info' },
        agentTools: pushTools,
      }),
    ).toBe(null);
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'build', prompt: null },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe('acme/app');
    expect(
      requiredGithubPushRepoForStep({
        project: localProject,
        step: { kind: 'build', prompt: null },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe(null);
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'build', prompt: null },
        todo: { output: 'code' },
        agentTools: [],
      }),
    ).toBe(null);
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'session', prompt: null },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe('acme/app');
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'merge', prompt: null },
        todo: { output: 'info' },
        agentTools: pushTools,
      }),
    ).toBe('acme/app');
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'merge', prompt: localMergePrompt },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe(null);
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'verify', prompt: repoVerifyPrompt },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe('acme/app');
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'verify', prompt: attachVerifyPrompt },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe(null);
    expect(
      requiredGithubPushRepoForStep({
        project: ghProject,
        step: { kind: 'plan', prompt: null },
        todo: { output: 'code' },
        agentTools: pushTools,
      }),
    ).toBe(null);
  });

  test('machineEligibility evaluates protocol, sandbox, harness drift, model, capability, local-path, and subscription gates', () => {
    const baseCaps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
      osPlatform: 'linux',
      devin: { installed: true },
      antigravity: { installed: true, authenticated: true },
      runtimes: [
        {
          runtime: 'pi',
          installState: 'available',
          authState: 'unsupported',
          installable: false,
          probedAt: 0,
        },
        {
          runtime: 'claude',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: 0,
          version: '1.0.0',
        },
        {
          runtime: 'devin',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: 0,
        },
        {
          runtime: 'antigravity',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: 0,
        },
      ],
    };

    const baseInput = (overrides: Partial<EligibilityInput> = {}): EligibilityInput => ({
      machine: {
        id: 'm-1',
        name: 'runner-1',
        claudeCodeReport: {
          installed: true,
          hostname: 'runner-1',
          models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
        },
        capabilities: baseCaps,
      },
      agent: { machineId: null, requiredCapabilities: null },
      model: { provider: 'openai', modelId: 'gpt-5' },
      catalog: [],
      localProject: false,
      claudeRateBlocked: false,
      claudeSubscriptionMissing: false,
      devinSubscriptionMissing: false,
      antigravitySubscriptionMissing: false,
      antigravityHostLogin: false,
      githubPushMissing: false,
      ...overrides,
    });

    expect(machineEligibility(baseInput())).toBe(null);

    expect(
      machineEligibility(
        baseInput({
          machine: {
            ...baseInput().machine,
            capabilities: { ...baseCaps, runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL - 1 },
          },
        }),
      ),
    ).toEqual({ kind: 'runner-outdated' });

    const legacyMacCaps: MachineCapabilities = {
      ...baseCaps,
      osPlatform: 'darwin',
      confinement: {
        state: 'ready',
        invocation: '00000000-0000-4000-8000-000000000001',
        generation: 1,
        revision: 1,
      },
    };
    expect(
      machineEligibility(
        baseInput({
          machine: { ...baseInput().machine, capabilities: legacyMacCaps },
          model: { provider: 'antigravity', modelId: 'ag-1' },
          antigravityHostLogin: false,
        }),
      ),
    ).toEqual({ kind: 'runner-outdated' });
    expect(
      machineEligibility(
        baseInput({
          machine: { ...baseInput().machine, capabilities: legacyMacCaps },
          model: { provider: 'antigravity', modelId: 'ag-1' },
          antigravityHostLogin: true,
        }),
      ),
    ).toBe(null);

    expect(
      machineEligibility(
        baseInput({
          model: { provider: 'claude-code', modelId: 'claude-sonnet-4' },
          desiredHarnessVersions: { claude: { version: '1.0.0' } },
        }),
      ),
    ).toBe(null);
    expect(
      machineEligibility(
        baseInput({
          model: { provider: 'claude-code', modelId: 'claude-sonnet-4' },
          desiredHarnessVersions: { claude: { version: '2.0.0' } },
        }),
      ),
    ).toEqual({
      kind: 'harness-drift',
      runtime: 'claude',
      desiredVersion: '2.0.0',
      reportedVersion: '1.0.0',
      status: 'version_mismatch',
    });

    const missingVerDrift = machineEligibility(
      baseInput({
        model: { provider: 'devin', modelId: 'devin-1' },
        desiredHarnessVersions: { devin: { version: '2.0.0' } },
      }),
    );
    expect(missingVerDrift).toEqual({
      kind: 'harness-drift',
      runtime: 'devin',
      desiredVersion: '2.0.0',
      status: 'version_mismatch',
    });
    expect(missingVerDrift && 'reportedVersion' in missingVerDrift).toBe(false);

    expect(
      machineEligibility(
        baseInput({
          agent: { machineId: 'm-1', requiredCapabilities: null },
          model: { provider: 'claude-code', modelId: 'm-unlisted' },
        }),
      ),
    ).toBe(null);
    expect(
      machineEligibility(
        baseInput({
          agent: { machineId: 'm-other', requiredCapabilities: null },
          model: { provider: 'claude-code', modelId: 'm-unlisted' },
        }),
      ),
    ).toEqual({
      kind: 'model',
      reason: t('http.dispatch.model_not_configured', {
        name: 'runner-1',
        model: 'm-unlisted',
      }),
    });

    expect(
      machineEligibility(
        baseInput({
          localProject: true,
          agent: { machineId: 'm-other', requiredCapabilities: null },
        }),
      ),
    ).toEqual({ kind: 'local-path' });
    expect(
      machineEligibility(
        baseInput({
          localProject: true,
          agent: { machineId: 'm-1', requiredCapabilities: null },
        }),
      ),
    ).toBe(null);
    expect(
      machineEligibility(
        baseInput({
          localProject: true,
          agent: { machineId: null, requiredCapabilities: null },
        }),
      ),
    ).toBe(null);

    expect(
      machineEligibility(
        baseInput({
          model: { provider: 'claude-code', modelId: 'claude-sonnet-4' },
          claudeRateBlocked: true,
        }),
      ),
    ).toEqual({ kind: 'claude-blocked' });
    expect(machineEligibility(baseInput({ claudeRateBlocked: true }))).toBe(null);

    expect(
      machineEligibility(
        baseInput({
          model: { provider: 'claude-code', modelId: 'claude-sonnet-4' },
          claudeSubscriptionMissing: true,
        }),
      ),
    ).toEqual({ kind: 'claude-login' });
    expect(machineEligibility(baseInput({ claudeSubscriptionMissing: true }))).toBe(null);

    expect(
      machineEligibility(
        baseInput({
          model: { provider: 'devin', modelId: 'devin-1' },
          devinSubscriptionMissing: true,
        }),
      ),
    ).toEqual({ kind: 'devin-subscription' });
    expect(machineEligibility(baseInput({ devinSubscriptionMissing: true }))).toBe(null);

    expect(
      machineEligibility(
        baseInput({
          model: { provider: 'antigravity', modelId: 'ag-1' },
          antigravitySubscriptionMissing: true,
        }),
      ),
    ).toEqual({ kind: 'antigravity-subscription' });
    expect(machineEligibility(baseInput({ antigravitySubscriptionMissing: true }))).toBe(null);

    expect(machineEligibility(baseInput({ githubPushMissing: true }))).toEqual({
      kind: 'github-push',
    });
  });
});
