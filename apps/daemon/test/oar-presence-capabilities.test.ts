import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, UtcInstant } from '@botiverse/oar';
import {
  antigravityReportSchema,
  devinReportSchema,
  machineCapabilitiesSchema,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  createOarPresenceCapabilitiesCollector,
  OAR_PRESENCE_PROBE_GRACE_MS,
} from '../src/engine/oar/presence-capabilities.js';
import { createProviderCatalogCache } from '../src/engine/oar/provider-catalog-cache.js';
import type { SessionlessRuntime } from '../src/engine/oar/sessionless.js';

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
            return calls <= 1 ? Promise.resolve(AGY_INSTALL) : new Promise<never>(() => {});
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
      expect(installation).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(installation).toHaveBeenCalledTimes(2);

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

  test('caches capabilities across explicit TTL and deduplicates concurrent calls', async () => {
    let clock = 1_000;
    const agyInstall = vi.fn(async () => AGY_INSTALL);
    const codexInstall = vi.fn(async () => CODEX_INSTALL);
    const devinInstall = vi.fn(async () => ({ kind: 'not_found' }) as const);

    const collector = createOarPresenceCapabilitiesCollector({
      now: () => clock,
      cacheTtlMs: 60_000,
      antigravity: makeRuntime({ installation: agyInstall }),
      codex: makeRuntime({
        installation: codexInstall,
        authStatus: async () => ({ kind: 'logged_in', source: 'codex' }),
      }),
      devin: makeRuntime({ installation: devinInstall }),
    });

    const [first, second] = await Promise.all([collector(), collector()]);
    expect(first).toEqual(second);
    expect(codexInstall).toHaveBeenCalledTimes(1);

    clock += 60_000 - 1;
    await collector();
    expect(codexInstall).toHaveBeenCalledTimes(1);

    clock += 1;
    await collector();
    expect(codexInstall).toHaveBeenCalledTimes(2);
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
    });
  });

  test('passes through a real account display name while omitting redacted markers', async () => {
    const realNameCollector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'agy auth status',
          account: { email: 'Alice Workspace' },
        }),
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const realName = await realNameCollector();
    expect(antigravityReportSchema.parse(realName.antigravity)).toMatchObject({
      installed: true,
      authenticated: true,
      accountName: 'Alice Workspace',
    });

    const redactedPathCollector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'agy auth status',
          account: { email: 'Alice /home/alice/profile' },
        }),
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const redactedPath = await redactedPathCollector();
    expect(redactedPath.antigravity).not.toHaveProperty('accountName');
  });

  test('skips redundant probes: codex never calls listModels and devin never calls authStatus', async () => {
    const codexListModels = vi.fn(async () => ({ kind: 'ok' as const, models: [] }));
    const devinAuthStatus = vi.fn(async () => ({ kind: 'logged_out' as const, source: 'devin' }));

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({ installation: async () => AGY_INSTALL }),
      codex: makeRuntime({
        installation: async () => CODEX_INSTALL,
        authStatus: async () => ({ kind: 'logged_in', source: 'codex' }),
        listModels: codexListModels,
      }),
      devin: makeRuntime({
        installation: async () => DEVIN_INSTALL,
        authStatus: devinAuthStatus,
        listModels: async () => ({ kind: 'ok', models: [] }),
      }),
    });

    await collector();
    expect(codexListModels).not.toHaveBeenCalled();
    expect(devinAuthStatus).not.toHaveBeenCalled();
  });

  test('aborting the collector signal stops scheduled refreshes and further probes while serving cache', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      const controller = new AbortController();
      const agyInstall = vi.fn(async () => AGY_INSTALL);

      const collector = createOarPresenceCapabilitiesCollector({
        now: () => clock,
        cacheTtlMs: 1_000,
        signal: controller.signal,
        antigravity: makeRuntime({ installation: agyInstall }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      const initial = await collector();
      expect(initial.antigravity).toMatchObject({ installed: true, version: '1.5.25' });
      expect(agyInstall).toHaveBeenCalledTimes(1);

      controller.abort();

      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(agyInstall).toHaveBeenCalledTimes(1);

      const afterAbort = await collector();
      expect(afterAbort).toEqual(initial);
      expect(agyInstall).toHaveBeenCalledTimes(1);

      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      const neverCalled = vi.fn(async () => AGY_INSTALL);
      const abortedCollector = createOarPresenceCapabilitiesCollector({
        signal: alreadyAborted.signal,
        antigravity: makeRuntime({ installation: neverCalled }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });
      expect(await abortedCollector()).toEqual({});
      expect(neverCalled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps the previous cached capabilities when a background refresh rejects', async () => {
    let clock = 1_000;
    let shouldFailRefresh = false;
    const devinListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: shouldFailRefresh
        ? [{ id: JSON.parse('{}').id }]
        : [{ id: 'devin-1', displayName: 'Devin 1' }],
    }));

    const collector = createOarPresenceCapabilitiesCollector({
      now: () => clock,
      cacheTtlMs: 1_000,
      antigravity: makeRuntime({ installation: async () => AGY_INSTALL }),
      codex: makeRuntime({
        installation: async () => CODEX_INSTALL,
        authStatus: async () => ({ kind: 'logged_in', source: 'codex' }),
      }),
      devin: makeRuntime({
        installation: async () => DEVIN_INSTALL,
        listModels: devinListModels,
      }),
    });

    const initial = await collector();
    expect(initial.antigravity).toMatchObject({ installed: true, version: '1.5.25' });
    expect(initial.devin).toMatchObject({
      installed: true,
      models: [{ id: 'devin-1', name: 'Devin 1' }],
    });
    expect(devinListModels).toHaveBeenCalledTimes(1);

    shouldFailRefresh = true;
    clock += 1_000;
    // Trigger refresh and let the rejecting refresh promise settle.
    expect(await collector()).toEqual(initial);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(devinListModels).toHaveBeenCalledTimes(2);

    // The stale cache must remain intact and its expiry extended instead of being replaced with {}.
    clock += 500;
    expect(await collector()).toEqual(initial);
    expect(devinListModels).toHaveBeenCalledTimes(2);
  });

  test('caps Devin models at 500 and deduplicates thinking levels in first-occurrence order', async () => {
    const sixHundredModels = Array.from({ length: 600 }, (_, index) => ({
      id: `devin-model-${index}`,
      displayName: `Devin Model ${index}`,
      ...(index === 0 ? { effortLevels: ['high', 'high', 'low'] } : {}),
    }));

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        listModels: async () => ({
          kind: 'ok',
          models: [
            {
              id: 'agy-1',
              displayName: 'AGY 1',
              effortLevels: ['high', 'high', 'low'],
            },
          ],
        }),
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({
        installation: async () => DEVIN_INSTALL,
        listModels: async () => ({ kind: 'ok', models: sixHundredModels }),
      }),
    });

    const result = await collector();
    expect(devinReportSchema.parse(result.devin).models).toHaveLength(500);
    expect(result.devin?.models?.[0]?.thinkingLevels).toEqual(['high', 'low']);
    expect(antigravityReportSchema.parse(result.antigravity).models?.[0]?.thinkingLevels).toEqual([
      'high',
      'low',
    ]);
  });

  test('normalizes ACP effort alias none to off in reported models', async () => {
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        listModels: async () => ({
          kind: 'ok',
          models: [
            { id: 'agy-1', displayName: 'AGY 1', effortLevels: ['none', 'high'] },
            { id: 'agy-2', displayName: 'AGY 2', effortLevels: ['none'] },
          ],
        }),
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const result = await collector();
    const models = antigravityReportSchema.parse(result.antigravity).models ?? [];
    expect(models.find((m) => m.id === 'agy-1')?.thinkingLevels).toEqual(['off', 'high']);
    expect(models.find((m) => m.id === 'agy-2')?.thinkingLevels).toEqual(['off']);
  });

  test('tells a model whose effort menu Antigravity could not confirm from one that has none', async () => {
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        listModels: async () => ({
          kind: 'ok',
          models: [
            { id: 'agy-none', displayName: 'AGY none' },
            {
              id: 'agy-unread',
              displayName: 'AGY unread',
              effortUnavailableReason:
                'Native model selection did not return a confirmed effort menu.',
            },
          ],
        }),
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const models = antigravityReportSchema.parse((await collector()).antigravity).models ?? [];
    expect(models.find((m) => m.id === 'agy-none')?.thinkingUnknown).toBeUndefined();
    expect(models.find((m) => m.id === 'agy-unread')?.thinkingUnknown).toBe(true);
  });

  test('surfaces probeRuntimes and runtime probe errors via log instead of swallowing silently', async () => {
    const logs: string[] = [];
    const collector = createOarPresenceCapabilitiesCollector({
      probeTimeoutMs: 200,
      log: (line) => logs.push(line),
      antigravity: makeRuntime({
        installation: async () => {
          throw new Error('agy probe EACCES');
        },
      }),
      codex: makeRuntime({
        installation: async () => ({ kind: 'not_found' }),
      }),
      devin: makeRuntime({
        installation: async () => ({ kind: 'not_found' }),
      }),
      probeRuntimes: async () => {
        throw new Error('runtimes boom: EACCES');
      },
    });

    await collector();
    expect(logs.some((line) => line.includes('runtimes boom: EACCES'))).toBe(true);
    expect(logs.some((line) => line.includes('agy probe EACCES'))).toBe(true);
  });

  test('normalizes missing Free label on -free model displayName during capability mapping', async () => {
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: makeRuntime({
        installation: async () => AGY_INSTALL,
        listModels: async () => ({
          kind: 'ok',
          models: [
            { id: 'hy4flash-free', displayName: 'Hy4 flash' },
            { id: 'hy4flash', displayName: 'Hy4 flash' },
          ],
        }),
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
    });

    const result = await collector();
    expect(result.antigravity?.models).toEqual([
      { id: 'hy4flash-free', name: 'Hy4 flash Free', free: true },
      { id: 'hy4flash', name: 'Hy4 flash' },
    ]);
  });

  test('preserves previous acp report on refresh timeout and clears it on resolved empty catalog', async () => {
    let mode: 'available' | 'hang' | 'empty' = 'available';
    const collector = createOarPresenceCapabilitiesCollector({
      probeTimeoutMs: 50,
      antigravity: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      acp: {
        async catalog() {
          if (mode === 'hang') {
            return await new Promise<never>(() => {});
          }
          if (mode === 'empty') {
            return { agents: [] };
          }
          return {
            agents: [
              {
                status: 'available',
                agentId: 'doubao',
                name: '豆包 (Doubao)',
                protocolVersion: 1,
                agentInfo: { name: 'doubao', version: '2.41.1' },
                authMethods: [],
                modes: null,
                configOptions: [],
                models: [{ id: '9', name: 'Auto' }],
                probedAt: Date.now(),
              },
            ],
          };
        },
      },
    });

    const first = await collector();
    expect(first.acp?.agents.map((a) => a.id)).toEqual(['doubao']);

    mode = 'hang';
    const afterTimeout = await collector.refresh();
    expect(afterTimeout.acp?.agents.map((a) => a.id)).toEqual(['doubao']);

    mode = 'empty';
    const afterEmpty = await collector.refresh();
    expect(afterEmpty.acp).toBeUndefined();
  });

  test('reuses cached antigravity models when binary fingerprint matches and re-probes on forceRefresh or fingerprint change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-cache-'));
    try {
      const binPath = join(dir, 'agy');
      writeFileSync(binPath, '#!/bin/sh\necho 1.5.25\n');
      const cachePath = join(dir, 'provider-catalog-cache.json');
      const catalogCache = createProviderCatalogCache({ filePath: cachePath });
      catalogCache.set('antigravity', binPath, {
        runtime: 'antigravity',
        installState: 'available',
        version: '1.5.25',
        installable: true,
        authState: 'logged_in',
        models: [
          {
            id: 'gemini-helium',
            name: 'Gemini Helium',
            thinkingLevels: ['low', 'medium', 'high'],
            thinkingDefault: 'high',
          },
        ],
        probedAt: Date.now(),
      });

      const listModels = vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          {
            id: 'gemini-neon',
            displayName: 'Gemini Neon',
            effortLevels: ['low', 'high'],
          },
        ],
      }));

      const collector = createOarPresenceCapabilitiesCollector({
        catalogCache,
        antigravity: makeRuntime({
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: binPath,
            version: '1.5.25',
          }),
          authStatus: async () => ({
            kind: 'logged_in',
            source: 'agy auth status',
          }),
          listModels,
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      // Cold start hits catalog cache and skips slow listModels spawn
      const cached = await collector();
      expect(listModels).not.toHaveBeenCalled();
      expect(cached.antigravity?.models).toEqual([
        {
          id: 'gemini-helium',
          name: 'Gemini Helium',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'high',
        },
      ]);

      // forceRefresh bypasses cache and runs listModels
      const forced = await collector.refresh();
      expect(listModels).toHaveBeenCalledTimes(1);
      expect(forced.antigravity?.models).toEqual([
        {
          id: 'gemini-neon',
          name: 'Gemini Neon',
          thinkingLevels: ['low', 'high'],
        },
      ]);

      // Changed binary fingerprint (new mtime/size) bypasses cache on a fresh collector
      writeFileSync(binPath, '#!/bin/sh\necho 1.5.26-new-binary\n');
      const nextTime = new Date(Date.now() + 10_000);
      utimesSync(binPath, nextTime, nextTime);
      const listModels2 = vi.fn(async () => ({
        kind: 'ok' as const,
        models: [{ id: 'gemini-carbon', displayName: 'Gemini Carbon' }],
      }));
      const collectorAfterUpgrade = createOarPresenceCapabilitiesCollector({
        catalogCache,
        antigravity: makeRuntime({
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: binPath,
            version: '1.5.25',
          }),
          authStatus: async () => ({ kind: 'logged_in', source: 'agy auth status' }),
          listModels: listModels2,
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });
      const upgraded = await collectorAfterUpgrade();
      expect(listModels2).toHaveBeenCalledTimes(1);
      expect(upgraded.antigravity?.models).toEqual([
        { id: 'gemini-carbon', name: 'Gemini Carbon' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('retains disk catalogCache antigravity models when cold-start forceRefresh listModels times out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-agy-timeout-cache-'));
    try {
      const binPath = join(dir, 'agy');
      writeFileSync(binPath, '#!/bin/sh\necho 1.5.25\n');
      const cachePath = join(dir, 'provider-catalog-cache.json');
      const catalogCache = createProviderCatalogCache({ filePath: cachePath });
      catalogCache.set('antigravity', binPath, {
        runtime: 'antigravity',
        installState: 'available',
        version: '1.5.25',
        installable: true,
        authState: 'logged_in',
        models: [
          {
            id: 'gemini-helium',
            name: 'Gemini Helium',
            thinkingLevels: ['low', 'high'],
            thinkingDefault: 'high',
          },
        ],
        probedAt: Date.now(),
      });

      const slowListModels = vi.fn(() => new Promise<never>(() => {}));

      const collector = createOarPresenceCapabilitiesCollector({
        catalogCache,
        probeTimeoutMs: 30,
        antigravity: makeRuntime({
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: binPath,
            version: '1.5.25',
          }),
          authStatus: async () => ({
            kind: 'logged_in',
            source: 'agy auth status',
          }),
          listModels: slowListModels,
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      const forced = await collector.refresh();
      expect(slowListModels).toHaveBeenCalledTimes(1);
      expect(forced.antigravity?.models).toEqual([
        {
          id: 'gemini-helium',
          name: 'Gemini Helium',
          thinkingLevels: ['low', 'high'],
          thinkingDefault: 'high',
        },
      ]);

      const loggedOutCollector = createOarPresenceCapabilitiesCollector({
        catalogCache,
        probeTimeoutMs: 30,
        antigravity: makeRuntime({
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: binPath,
            version: '1.5.25',
          }),
          authStatus: async () => ({
            kind: 'logged_out',
            source: 'agy auth status',
          }),
          listModels: slowListModels,
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      const loggedOut = await loggedOutCollector.refresh();
      expect(loggedOut.antigravity?.models).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preserves previous antigravity and devin models on listModels refresh timeout and clears on logout or empty list', async () => {
    let agyMode: 'ok' | 'hang' | 'logged_out' = 'ok';
    let devinMode: 'ok' | 'hang' | 'empty' = 'ok';

    const collector = createOarPresenceCapabilitiesCollector({
      probeTimeoutMs: 50,
      antigravity: makeRuntime({
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/usr/bin/agy',
          version: '1.0.0',
        }),
        authStatus: async () =>
          agyMode === 'logged_out'
            ? { kind: 'logged_out', source: 'cli' }
            : { kind: 'logged_in', source: 'cli', account: { email: 'alice@example.com' } },
        listModels: async () => {
          if (agyMode === 'hang' || agyMode === 'logged_out')
            return await new Promise<never>(() => {});
          return {
            kind: 'ok',
            models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }],
          };
        },
      }),
      codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      devin: makeRuntime({
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/usr/bin/devin',
          version: '2.0.0',
        }),
        listModels: async () => {
          if (devinMode === 'hang') return await new Promise<never>(() => {});
          if (devinMode === 'empty') return { kind: 'ok', models: [] };
          return {
            kind: 'ok',
            models: [{ id: 'devin-default', displayName: 'Devin Default' }],
          };
        },
      }),
    });

    const first = await collector();
    expect(first.antigravity?.models?.map((m) => m.id)).toEqual(['gemini-3-pro']);
    expect(first.devin?.models?.map((m) => m.id)).toEqual(['devin-default']);

    agyMode = 'hang';
    devinMode = 'hang';
    const afterTimeout = await collector.refresh();
    expect(afterTimeout.antigravity?.models?.map((m) => m.id)).toEqual(['gemini-3-pro']);
    expect(afterTimeout.devin?.models?.map((m) => m.id)).toEqual(['devin-default']);

    agyMode = 'logged_out';
    devinMode = 'empty';
    const afterCleared = await collector.refresh();
    expect(afterCleared.antigravity?.authenticated).toBe(false);
    expect(afterCleared.antigravity?.models).toBeUndefined();
    expect(afterCleared.devin?.models).toEqual([]);
  });
});
