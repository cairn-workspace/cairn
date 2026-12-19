import {
  type ClaudeCodeReport,
  type MachineCapabilities,
  OAR_MANAGED_HARNESSES,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, provider as providerTable } from '../src/db/schema.js';
import {
  antigravityUsable,
  availableRuntimes,
  claudeCodeUsable,
  devinUsable,
  harnessRuntimeForProvider,
  harnessRuntimeForTeamProvider,
  hasDevinStaticProvider,
  missingCapabilityItems,
  providerHasServerApiKey,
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

  test('evaluates ACP agent availability for runnerVendorSignedIn and missingCapabilityItems', () => {
    const withAvailable = {
      capabilities: {
        mcpServers: [],
        skills: [],
        acp: {
          agents: [
            {
              id: 'doubao',
              name: '豆包 (Doubao)',
              status: 'available' as const,
              models: [{ id: 'doubao-seed-2.0', name: 'Doubao Seed 2.0' }],
            },
          ],
        },
      },
      claudeCodeReport: null,
    };
    const withUnavailable = {
      capabilities: {
        mcpServers: [],
        skills: [],
        acp: {
          agents: [
            {
              id: 'doubao',
              name: '豆包 (Doubao)',
              status: 'unavailable' as const,
              error: 'not logged in',
              models: [{ id: 'doubao-seed-2.0', name: 'Doubao Seed 2.0' }],
            },
          ],
        },
      },
      claudeCodeReport: null,
    };
    expect(runnerVendorSignedIn(withAvailable, 'acp')).toBe(true);
    expect(runnerVendorSignedIn(withUnavailable, 'acp')).toBe(false);
    expect(runnerVendorSignedIn(withAvailable, 'devin')).toBe(false);
    expect(missingCapabilityItems(withAvailable, { models: ['doubao-seed-2.0'] })).toEqual({
      mcpServers: [],
      models: [],
    });
    expect(missingCapabilityItems(withUnavailable, { models: ['doubao-seed-2.0'] })).toEqual({
      mcpServers: [],
      models: ['doubao-seed-2.0'],
    });
  });
});
