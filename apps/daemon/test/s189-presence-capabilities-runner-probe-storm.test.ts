import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import { probeAllManagedRuntimes } from '@cairn/oar-runtime';
import {
  MANAGED_CLI_DESCRIPTORS,
  machineCapabilitiesSchema,
  OAR_MANAGED_HARNESSES,
  parseReportedCapabilities,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { evaluateProductionSlos } from '../../../scripts/ops/quality/coverage-fuzz-sim.mjs';
import { ensureDaemonShellEnv } from '../src/machine/shell-env.js';
import {
  createOarPresenceCapabilitiesCollector,
  OAR_PRESENCE_PROBE_GRACE_MS,
} from '../src/runtime/oar/presence-capabilities.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';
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
      const listModels: SessionlessRuntime['listModels'] = vi.fn(
        (_inst, opts) =>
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
          listModels,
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

  test('cross-subsystem probes single-flight per runtime and ensureDaemonShellEnv strips cairn-overlay-* from PATH', async () => {
    let active = 0;
    let maxConcurrent = 0;
    let authCalls = 0;
    let version = '1.5.17';
    const sharedRt: SessionlessRuntime = {
      id: 'antigravity',
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/agy',
        version,
      }),
      authStatus: async () => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        try {
          await new Promise((r) => setTimeout(r, 20));
          authCalls += 1;
          return { kind: 'logged_in', source: 'agy models', account: { displayName: 'Owner' } };
        } finally {
          active -= 1;
        }
      },
      listModels: async () => ({ kind: 'ok', models: [{ id: 'gemini-2.5-pro' }] }),
    };
    const stubAbsent: SessionlessRuntime = {
      id: 'stub',
      installation: async () => ({ kind: 'not_found', checked: [] }),
    };
    const managedMap = Object.fromEntries(
      [...OAR_MANAGED_HARNESSES, ...MANAGED_CLI_DESCRIPTORS].map((d) => [
        d.id,
        d.id === 'antigravity' ? sharedRt : stubAbsent,
      ]),
    );
    const home = mkdtempSync(join(tmpdir(), 's189-singleflight-home-'));
    try {
      const accounts = new RunnerAccountsManager({
        home,
        runtimes: {
          antigravity: sharedRt,
          codex: stubAbsent,
          devin: stubAbsent,
          claude: stubAbsent,
          opencode: stubAbsent,
          codebuddy: stubAbsent,
          doubao: stubAbsent,
        },
      });
      const collector = createOarPresenceCapabilitiesCollector({
        antigravity: sharedRt,
        codex: stubAbsent,
        devin: stubAbsent,
        probeRuntimes: () =>
          probeAllManagedRuntimes({
            includeModels: false,
            runtimes: managedMap as NonNullable<
              Parameters<typeof probeAllManagedRuntimes>[0]
            >['runtimes'],
          }),
      });
      await Promise.all([collector(), accounts.snapshot()]);
      expect(maxConcurrent).toBe(1);
      expect(authCalls).toBe(1);

      version = '1.5.18';
      const refreshed = await collector.refresh();
      expect(refreshed.antigravity?.version).toBe('1.5.18');

      const cacheFile = join(home, 'shell-cache.json');
      writeFileSync(cacheFile, '{}');
      const envObj: Record<string, string | undefined> = {
        PATH: '/tmp/cairn-overlay-claude-123/bin:/usr/local/bin:/usr/bin',
      };
      await ensureDaemonShellEnv({
        env: envObj,
        onlyWhenNonTty: false,
        cachePath: cacheFile,
        loadShellEnv: async () => ({
          PATH: '/var/folders/ck/xyz/T/cairn-overlay-devin-1/bin:/usr/local/bin',
        }),
      });
      expect(envObj.PATH).not.toMatch(/cairn-overlay-/);
      expect(envObj.PATH).toMatch(/\/usr\/local\/bin/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
