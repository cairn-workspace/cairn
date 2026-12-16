import { MIN_SUPPORTED_RUNNER_PROTOCOL, type OarRuntimeInventoryEntry } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable, provider as providerTable, team } from '../src/db/schema.js';
import {
  fallbackMachineId,
  targetUnavailable,
  teamDefaultMachineId,
  type WorkerStepFacts,
  workerIneligibility,
} from '../src/services/machine-routing.js';
import { bootServer } from './helpers.js';

type MachineRow = typeof machineTable.$inferSelect;

function runtimeEntry(
  runtime: OarRuntimeInventoryEntry['runtime'],
  authState: OarRuntimeInventoryEntry['authState'],
): OarRuntimeInventoryEntry {
  return {
    runtime,
    installState: 'available',
    installable: true,
    authState,
    version: '1.0.0',
    models: [],
    probedAt: 0,
  };
}

function makeMachine(teamId: string, overrides: Partial<MachineRow> = {}): MachineRow {
  const now = Date.now();
  return {
    id: 'mach-1',
    teamId,
    name: 'runner-1',
    kind: 'runner',
    online: true,
    lastSeenAt: now,
    retiredAt: null,
    daemonVersion: '1.0.0',
    tokenHash: 'hash',
    tokenSalt: 'salt',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
      runtimes: [
        runtimeEntry('claude', 'logged_out'),
        runtimeEntry('devin', 'logged_out'),
        runtimeEntry('antigravity', 'logged_out'),
      ],
    },
    claudeCodeReport: {
      installed: true,
      hostname: 'runner-1',
      models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }],
    },
    claudeRateLimits: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as MachineRow;
}

function makeFacts(provider: string, modelId = 'default'): WorkerStepFacts {
  return {
    agentRow: { machineId: null, requiredCapabilities: {} },
    model: { provider, modelId },
    localProject: false,
    localMerge: false,
    githubPushRepo: null,
  };
}

describe('machine-routing', () => {
  test('workerIneligibility distinguishes pi, claude-code, devin static key, and antigravity auth', async () => {
    const s = await bootServer();
    try {
      const now = Date.now();
      const signedOutMachine = makeMachine(s.team.id);

      expect(
        workerIneligibility(s.db, signedOutMachine, makeFacts('openai', 'gpt-5'), [], now),
      ).toBe(null);

      const claudeMissing = workerIneligibility(
        s.db,
        signedOutMachine,
        makeFacts('claude-code', 'claude-sonnet'),
        [],
        now,
      );
      expect(claudeMissing?.kind).toBe('claude-login');

      const devinMissing = workerIneligibility(
        s.db,
        signedOutMachine,
        makeFacts('devin', 'swe-2'),
        [],
        now,
      );
      expect(devinMissing?.kind).toBe('devin-subscription');

      const agyMissing = workerIneligibility(
        s.db,
        signedOutMachine,
        makeFacts('antigravity', 'gemini-3'),
        [],
        now,
      );
      expect(agyMissing?.kind).toBe('antigravity-subscription');

      s.db
        .insert(providerTable)
        .values({
          id: 'prov-mr-devin',
          teamId: s.team.id,
          providerId: 'devin',
          label: 'Devin',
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

      expect(
        workerIneligibility(s.db, signedOutMachine, makeFacts('devin', 'swe-2'), [], now),
      ).toBe(null);

      const signedInMachine = makeMachine(s.team.id, {
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
          runtimes: [
            runtimeEntry('claude', 'logged_in'),
            runtimeEntry('devin', 'logged_in'),
            runtimeEntry('antigravity', 'logged_in'),
          ],
        },
        claudeCodeReport: {
          installed: true,
          hostname: 'runner-1',
          models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }],
        },
      });
      expect(
        workerIneligibility(
          s.db,
          signedInMachine,
          makeFacts('claude-code', 'claude-sonnet'),
          [],
          now,
        ),
      ).toBe(null);
      expect(
        workerIneligibility(s.db, signedInMachine, makeFacts('antigravity', 'gemini-3'), [], now),
      ).toBe(null);

      s.db.insert(machineTable).values(signedInMachine).run();
      const macSandboxMachine = makeMachine(s.team.id, {
        id: 'mach-mac-sandbox',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
          osPlatform: 'darwin',
          confinement: { state: 'ready', invocation: 'sandbox-exec', generation: 1, revision: 1 },
          runtimes: [runtimeEntry('antigravity', 'logged_in')],
        },
      });
      expect(
        workerIneligibility(s.db, macSandboxMachine, makeFacts('antigravity', 'gemini-3'), [], now),
      ).toBe(null);

      const pushFacts: WorkerStepFacts = {
        ...makeFacts('openai', 'gpt-5'),
        githubPushRepo: 'org/repo',
      };
      expect(workerIneligibility(s.db, signedInMachine, pushFacts, [], now)).toBe(null);
      const noPushMachine = makeMachine(s.team.id, {
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
          githubPush: { checkedAt: now, login: 'unauthenticated', repos: [] },
          runtimes: [],
        },
      });
      expect(workerIneligibility(s.db, noPushMachine, pushFacts, [], now)).toEqual({
        kind: 'github-push',
      });
    } finally {
      s.dispose();
    }
  });

  test('targetUnavailable checks presence, team ownership, online status, and worker eligibility', async () => {
    const s = await bootServer();
    try {
      const now = Date.now();
      const piFacts = makeFacts('openai', 'gpt-5');
      const onlineMachine = makeMachine(s.team.id);

      expect(targetUnavailable(s.db, undefined, s.team.id, piFacts, [], now)).toBe(true);
      expect(targetUnavailable(s.db, onlineMachine, 'other-team', piFacts, [], now)).toBe(true);
      expect(
        targetUnavailable(s.db, { ...onlineMachine, online: false }, s.team.id, piFacts, [], now),
      ).toBe(true);
      expect(
        targetUnavailable(
          s.db,
          onlineMachine,
          s.team.id,
          makeFacts('claude-code', 'claude-sonnet'),
          [],
          now,
        ),
      ).toBe(true);
      expect(targetUnavailable(s.db, onlineMachine, s.team.id, piFacts, [], now)).toBe(false);
    } finally {
      s.dispose();
    }
  });

  test('teamDefaultMachineId reads the configured default machine from the team row', async () => {
    const s = await bootServer();
    try {
      expect(teamDefaultMachineId(s.db, s.team.id)).toBe(null);
      s.db
        .update(team)
        .set({ defaultMachineId: 'mach-preferred' })
        .where(eq(team.id, s.team.id))
        .run();
      expect(teamDefaultMachineId(s.db, s.team.id)).toBe('mach-preferred');
    } finally {
      s.dispose();
    }
  });

  test('fallbackMachineId prefers active default, then sole online, then sole registered machine', () => {
    const now = Date.now();
    const m1 = {
      id: 'm1',
      online: true,
      kind: 'runner' as const,
      lastSeenAt: now,
      retiredAt: null,
    };
    const m2 = {
      id: 'm2',
      online: false,
      kind: 'runner' as const,
      lastSeenAt: now,
      retiredAt: null,
    };
    const retired = {
      id: 'm3',
      online: true,
      kind: 'runner' as const,
      lastSeenAt: now,
      retiredAt: now,
    };

    expect(fallbackMachineId([m1, m2, retired], 'm2')).toBe('m2');
    expect(fallbackMachineId([m1, m2, retired], 'm3')).toBe('m1');
    expect(fallbackMachineId([m1, m2], null)).toBe('m1');
    expect(fallbackMachineId([m2], null)).toBe('m2');
    expect(fallbackMachineId([m2, { ...m2, id: 'm4' }], null)).toBe(null);
  });
});
