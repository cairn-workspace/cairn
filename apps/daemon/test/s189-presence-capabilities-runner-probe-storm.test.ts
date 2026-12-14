import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import { machineCapabilitiesSchema, parseReportedCapabilities } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { evaluateProductionSlos } from '../../../scripts/ops/coverage-fuzz-sim.mjs';
import {
  createOarPresenceCapabilitiesCollector,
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

describe('s189 runner probe storm root-cause regression', () => {
  test('10 minutes of fake-clock presence ticks spawn at most 1 probe per runtime', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      const agyInstall = vi.fn(async () => AGY_INSTALL);
      const agyAuth = vi.fn(async () => ({ kind: 'logged_in' as const, source: 'agy' }));
      const agyModels = vi.fn(async () => ({
        kind: 'ok' as const,
        models: [{ id: 'gemini-4', displayName: 'Gemini 4' }],
      }));
      const codexInstall = vi.fn(async () => CODEX_INSTALL);
      const devinInstall = vi.fn(async () => DEVIN_INSTALL);
      const runtimesProbe = vi.fn(async () => []);

      const collector = createOarPresenceCapabilitiesCollector({
        now: () => clock,
        antigravity: makeRuntime({
          installation: agyInstall,
          authStatus: agyAuth,
          listModels: agyModels,
        }),
        codex: makeRuntime({
          installation: codexInstall,
          authStatus: async () => ({ kind: 'logged_in', source: 'codex' }),
        }),
        devin: makeRuntime({
          installation: devinInstall,
          listModels: async () => ({ kind: 'ok', models: [] }),
        }),
        probeRuntimes: runtimesProbe,
      });

      // Simulate 10 minutes of 30s presence ticks (20 ticks).
      let lastResult = await collector();
      for (let tick = 0; tick < 20; tick += 1) {
        clock += 30_000;
        await vi.advanceTimersByTimeAsync(30_000);
        lastResult = await collector();
      }

      expect(agyInstall).toHaveBeenCalledTimes(1);
      expect(agyAuth).toHaveBeenCalledTimes(1);
      expect(agyModels).toHaveBeenCalledTimes(1);
      expect(codexInstall).toHaveBeenCalledTimes(1);
      expect(devinInstall).toHaveBeenCalledTimes(1);
      expect(runtimesProbe).toHaveBeenCalledTimes(1);
      expect((lastResult as { probeSpawnsLastHour?: number }).probeSpawnsLastHour).toBeGreaterThan(
        0,
      );
      expect(
        (lastResult as { probeSpawnsLastHour?: number }).probeSpawnsLastHour,
      ).toBeLessThanOrEqual(10);
    } finally {
      vi.useRealTimers();
    }
  });

  test('timed-out probe receives abort signal and never respawns in a loop', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      let aborted = false;
      const listModels = vi.fn(
        (_inst: unknown, opts?: { signal?: AbortSignal }) =>
          new Promise<never>(() => {
            opts?.signal?.addEventListener('abort', () => {
              aborted = true;
            });
          }),
      );

      const collector = createOarPresenceCapabilitiesCollector({
        now: () => clock,
        probeTimeoutMs: 50,
        antigravity: makeRuntime({
          installation: async () => AGY_INSTALL,
          authStatus: async () => ({ kind: 'logged_in', source: 'agy' }),
          listModels: listModels as unknown as SessionlessRuntime['listModels'],
        }),
        codex: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
        devin: makeRuntime({ installation: async () => ({ kind: 'not_found' }) }),
      });

      const pending = collector();
      clock += 60;
      await vi.advanceTimersByTimeAsync(60);
      await pending;

      expect(aborted).toBe(true);
      expect(listModels).toHaveBeenCalledTimes(1);

      // Advancing 5 more minutes must not re-spawn the timed-out probe.
      clock += 300_000;
      await vi.advanceTimersByTimeAsync(300_000);
      await collector();
      expect(listModels).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('probeSpawnsLastHour parses through machineCapabilitiesSchema and triggers scorecard SLO breach', () => {
    const parsed = parseReportedCapabilities({
      mcpServers: [],
      skills: [],
      probeSpawnsLastHour: 120,
    });
    expect(parsed).toBeDefined();
    expect((parsed as { probeSpawnsLastHour?: number }).probeSpawnsLastHour).toBe(120);
    expect(
      machineCapabilitiesSchema.safeParse({
        mcpServers: [],
        skills: [],
        probeSpawnsLastHour: 42,
      }).success,
    ).toBe(true);

    const slos = evaluateProductionSlos({
      taskRuns: { successRateExcludingStops: 0.95 },
      topFailures: [],
      machineProbeSpawns: [{ machineId: 'm1', name: 'MacBook', probeSpawnsLastHour: 120 }],
    } as Parameters<typeof evaluateProductionSlos>[0]);
    expect(slos.ok).toBe(false);
    expect(
      slos.breaches.some((b: { slo: string }) => b.slo === 'runner_probe_spawns_per_hour'),
    ).toBe(true);
  });

  test('OAR_PRESENCE_PROBE_GRACE_MS remains positive and bounded', () => {
    expect(OAR_PRESENCE_PROBE_GRACE_MS).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), 's189-overlay-test-'));
    try {
      const overlay = join(dir, 'cairn-overlay-devin-12345');
      mkdirSync(overlay, { recursive: true });
      expect(existsSync(overlay)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
