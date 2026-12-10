import type { AvailableInstallation, UtcInstant } from '@botiverse/oar';
import {
  antigravityReportSchema,
  devinReportSchema,
  machineCapabilitiesSchema,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  createOarPresenceCapabilitiesCollector,
  DEFAULT_CAPABILITIES_CACHE_TTL_MS,
  OAR_PRESENCE_PROBE_GRACE_MS,
} from '../src/runtime/oar/presence-capabilities.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const AGY_INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/agy',
  version: '1.5.25',
};

const CODEX_INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/codex',
  version: '0.12.0',
};

const DEVIN_INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/devin',
  version: '2.1.0',
};

function makeRuntime(overrides: Partial<SessionlessRuntime> = {}): SessionlessRuntime {
  return {
    installation: async () => ({ kind: 'not_found' }),
    sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
    refusedSessionOptions: {},
    manualCompaction: { kind: 'unsupported', reason: 'not supported' },
    listModels: async () => ({ kind: 'ok', models: [] }),
    authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
    ...overrides,
  };
}

describe('OAR presence capabilities collector', () => {
  test('maps installed and logged-in OAR runtime snapshots into shared capability schemas', async () => {
    const nowMs = 1_700_000_000_000;
    const futureIso = new Date(nowMs + 3_600_000).toISOString();

    const collector = createOarPresenceCapabilitiesCollector({
      now: () => nowMs,
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'agy auth status',
          account: { email: 'alice@example.com' },
        }),
        listModels: async () => ({
          kind: 'ok',
          models: [
            {
              id: 'gemini-4-neon',
              displayName: 'Gemini 4 Neon',
              effortLevels: ['low', 'high', 'unknown-effort'],
            },
          ],
        }),
        accountUsage: async () => ({
          kind: 'available',
          rateLimited: false,
          windows: [],
        }),
        checkUpdate: async () => ({
          kind: 'ok',
          installed: '1.5.25',
          latest: '1.5.25',
          updateAvailable: false,
          source: 'agy update --check',
        }),
      }),
      codex: makeRuntime({
        installation: async () => CODEX_INSTALL,
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'codex auth status',
          account: { expiresAt: futureIso as UtcInstant },
        }),
      }),
      devin: makeRuntime({
        installation: async () => DEVIN_INSTALL,
        listModels: async () => ({
          kind: 'ok',
          models: [{ id: 'devin-1', displayName: 'Devin 1', effortLevels: ['medium'] }],
        }),
      }),
    });

    const result = await collector();

    expect(antigravityReportSchema.parse(result.antigravity)).toEqual({
      installed: true,
      version: '1.5.25',
      authenticated: true,
      source: 'local',
      accountName: '[REDACTED_EMAIL]',
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          thinkingLevels: ['low', 'high'],
        },
      ],
    });
    expect(machineCapabilitiesSchema.shape.codexLogin.parse(result.codexLogin)).toEqual({
      state: 'ok',
      expiresAt: nowMs + 3_600_000,
    });
    expect(devinReportSchema.parse(result.devin)).toEqual({
      installed: true,
      version: '2.1.0',
      models: [
        {
          id: 'devin-1',
          name: 'Devin 1',
          thinkingLevels: ['medium'],
        },
      ],
    });
    expect(
      machineCapabilitiesSchema.safeParse({
        mcpServers: [],
        skills: [],
        ...result,
      }).success,
    ).toBe(true);
  });

  test('maps uninstalled runtimes and expired or logged-out codex auth cleanly', async () => {
    const nowMs = 1_700_000_000_000;
    const pastIso = new Date(nowMs - 60_000).toISOString();

    const absentCollector = createOarPresenceCapabilitiesCollector({
      now: () => nowMs,
      antigravity: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const absent = await absentCollector();
    expect(antigravityReportSchema.parse(absent.antigravity)).toEqual({ installed: false });
    expect(machineCapabilitiesSchema.shape.codexLogin.parse(absent.codexLogin)).toEqual({
      state: 'absent',
    });
    expect(devinReportSchema.parse(absent.devin)).toEqual({ installed: false });

    const expiredCollector = createOarPresenceCapabilitiesCollector({
      now: () => nowMs,
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        authStatus: async () => ({ kind: 'logged_out', source: 'agy auth' }),
      }),
      codex: makeRuntime({
        installation: async () => CODEX_INSTALL,
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'codex auth',
          account: { expiresAt: pastIso as UtcInstant },
        }),
      }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const expired = await expiredCollector();
    expect(expired.antigravity).toEqual({
      installed: true,
      version: '1.5.25',
      authenticated: false,
      source: 'local',
      models: [],
    });
    expect(expired.codexLogin).toEqual({
      state: 'expired',
      expiresAt: nowMs - 60_000,
    });
  });

  test('returns without runtime keys after the first-probe grace, then caches the late probe result', async () => {
    vi.useFakeTimers();
    try {
      let settleInstallation!: (installation: AvailableInstallation) => void;
      const installation = new Promise<AvailableInstallation>((resolve) => {
        settleInstallation = resolve;
      });
      const installationProbe = vi.fn(() => installation);
      const collector = createOarPresenceCapabilitiesCollector({
        antigravity: makeRuntime({
          installation: installationProbe,
          authStatus: async () => ({ kind: 'logged_out', source: 'agy auth' }),
          listModels: async () => ({ kind: 'ok', models: [] }),
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      expect(installationProbe).toHaveBeenCalled();
      let first: Awaited<ReturnType<typeof collector>> | 'pending' = 'pending';
      void collector().then((value) => {
        first = value;
      });
      await vi.advanceTimersByTimeAsync(OAR_PRESENCE_PROBE_GRACE_MS - 1);
      expect(first).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(first).toEqual({});

      settleInstallation(AGY_INSTALL);
      await vi.advanceTimersByTimeAsync(0);
      const second = await collector();
      expect(second.antigravity).toMatchObject({
        installed: true,
        version: '1.5.25',
        authenticated: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('serves the stale cache immediately while the post-TTL background refresh is still running', async () => {
    vi.useFakeTimers();
    try {
      const installation = vi.fn(
        (() => {
          let calls = 0;
          return () => {
            calls += 1;
            return calls <= 3 ? Promise.resolve(AGY_INSTALL) : new Promise<never>(() => {});
          };
        })(),
      );
      const collector = createOarPresenceCapabilitiesCollector({
        cacheTtlMs: 1_000,
        antigravity: makeRuntime({
          installation,
          authStatus: async () => ({ kind: 'logged_out', source: 'agy auth' }),
          listModels: async () => ({ kind: 'ok', models: [] }),
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      const cached = await collector();
      expect(cached.antigravity).toMatchObject({ installed: true, version: '1.5.25' });
      expect(installation).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(installation).toHaveBeenCalledTimes(6);

      let stale: Awaited<ReturnType<typeof collector>> | 'pending' = 'pending';
      void collector().then((value) => {
        stale = value;
      });
      await Promise.resolve();
      expect(stale).toEqual(cached);
    } finally {
      vi.useRealTimers();
    }
  });

  test('caches capabilities for the 60s TTL and deduplicates concurrent calls', async () => {
    let clock = 1_000;
    const agyInstall = vi.fn(async () => AGY_INSTALL);
    const codexInstall = vi.fn(async () => CODEX_INSTALL);
    const devinInstall = vi.fn(async () => ({ kind: 'not_found' }) as const);

    const collector = createOarPresenceCapabilitiesCollector({
      now: () => clock,
      antigravity: makeRuntime({ installation: agyInstall }),
      codex: makeRuntime({
        installation: codexInstall,
        authStatus: async () => ({ kind: 'logged_in', source: 'codex' }),
      }),
      devin: makeRuntime({ installation: devinInstall }),
    });

    const [first, second] = await Promise.all([collector(), collector()]);
    expect(first).toEqual(second);
    expect(codexInstall).toHaveBeenCalledTimes(3); // installation + authStatus + listModels once

    clock += DEFAULT_CAPABILITIES_CACHE_TTL_MS - 1;
    await collector();
    expect(codexInstall).toHaveBeenCalledTimes(3);

    clock += 1;
    await collector();
    expect(codexInstall).toHaveBeenCalledTimes(6);
  });

  test('never throws when probes reject or exceed the per-probe timeout', async () => {
    const neverResolves = () => new Promise<never>(() => {});

    const collector = createOarPresenceCapabilitiesCollector({
      probeTimeoutMs: 20,
      antigravity: makeRuntime({
        installation: async () => {
          throw new Error('agy binary crashed');
        },
      }),
      codex: makeRuntime({
        installation: neverResolves,
        authStatus: neverResolves,
        listModels: neverResolves,
      }),
      devin: makeRuntime({
        installation: async () => {
          throw new Error('devin missing');
        },
      }),
    });

    const result = await collector();
    expect(antigravityReportSchema.parse(result.antigravity)).toEqual({ installed: false });
    expect(machineCapabilitiesSchema.shape.codexLogin.parse(result.codexLogin)).toEqual({
      state: 'unknown',
    });
    expect(devinReportSchema.parse(result.devin)).toEqual({ installed: false });
  });

  test('preserves antigravity installation and auth when listModels times out', async () => {
    const neverResolves = () => new Promise<never>(() => {});

    const collector = createOarPresenceCapabilitiesCollector({
      probeTimeoutMs: 20,
      antigravity: makeRuntime({
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: 'agy',
          version: '1.5.27',
        }),
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'antigravity',
          account: { email: 'user@example.com' },
        }),
        listModels: neverResolves,
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const result = await collector();
    expect(antigravityReportSchema.parse(result.antigravity)).toEqual({
      installed: true,
      version: '1.5.27',
      authenticated: true,
      source: 'local',
      accountName: '[REDACTED_EMAIL]',
    });
  });
});
