import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  readCachedShellEnv,
  runParallelDesktopBoot,
  SHELL_ENV_CACHE_FILE,
  writeCachedShellEnv,
} from '../src/boot-pipeline.js';
import {
  AWAY_FROM_CAIRN_MS,
  canApplyUpdateQuietly,
  canCheckForUpdate,
  canNudgeForUpdate,
  createIdleWatch,
  createUpdateCooldowns,
  evaluateQuietApply,
  QUIET_SYSTEM_IDLE_MS,
  UPDATE_CHECK_COOLDOWN_MS,
  UPDATE_NUDGE_COOLDOWN_MS,
  WINDOW_BLUR_AUTO_RESTART_BANNED,
} from '../src/idle-update.js';
import {
  DEFAULT_UPDATE_CHANNEL,
  normalizeUpdateChannel,
  resolveChannelManifestUrl,
} from '../src/update-core.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('P2-1 zero-disruption desktop auto-update', () => {
  test('bans window-blur auto-restart and enforces dual 12h check & nudge cooldowns', () => {
    expect(WINDOW_BLUR_AUTO_RESTART_BANNED).toBe(true);
    expect(UPDATE_CHECK_COOLDOWN_MS).toBe(12 * 60 * 60 * 1000);
    expect(UPDATE_NUDGE_COOLDOWN_MS).toBe(12 * 60 * 60 * 1000);

    const t0 = 1_700_000_000_000;
    expect(canCheckForUpdate(null, t0)).toBe(true);
    expect(canCheckForUpdate(t0, t0 + UPDATE_CHECK_COOLDOWN_MS - 1)).toBe(false);
    expect(canCheckForUpdate(t0, t0 + UPDATE_CHECK_COOLDOWN_MS)).toBe(true);

    expect(canNudgeForUpdate(null, t0)).toBe(true);
    expect(canNudgeForUpdate(t0, t0 + UPDATE_NUDGE_COOLDOWN_MS - 1)).toBe(false);
    expect(canNudgeForUpdate(t0, t0 + UPDATE_NUDGE_COOLDOWN_MS)).toBe(true);

    const cooldowns = createUpdateCooldowns();
    expect(cooldowns.canCheck(t0)).toBe(true);
    expect(cooldowns.canNudge(t0)).toBe(true);
    cooldowns.markChecked(t0);
    cooldowns.markNudged(t0);
    expect(cooldowns.canCheck(t0 + 60_000)).toBe(false);
    expect(cooldowns.canNudge(t0 + 60_000)).toBe(false);
    expect(cooldowns.canCheck(t0 + UPDATE_CHECK_COOLDOWN_MS)).toBe(true);
    expect(cooldowns.canNudge(t0 + UPDATE_NUDGE_COOLDOWN_MS)).toBe(true);
  });

  test('enforces 4-way activity census in canApplyUpdateQuietly and createIdleWatch', () => {
    expect(QUIET_SYSTEM_IDLE_MS).toBe(30 * 60_000);

    const quiet = {
      activeAgentTurns: 0,
      liveLocalPtys: 0,
      unsentDraftCount: 0,
      systemIdleTimeMs: QUIET_SYSTEM_IDLE_MS,
    };
    expect(canApplyUpdateQuietly(quiet)).toBe(true);
    expect(evaluateQuietApply(quiet)).toEqual({ allowed: true });

    expect(evaluateQuietApply({ ...quiet, activeAgentTurns: 1 })).toEqual({
      allowed: false,
      reason: 'active-agent-turns',
    });
    expect(evaluateQuietApply({ ...quiet, liveLocalPtys: 2 })).toEqual({
      allowed: false,
      reason: 'live-local-ptys',
    });
    expect(evaluateQuietApply({ ...quiet, unsentDraftCount: 1 })).toEqual({
      allowed: false,
      reason: 'unsent-drafts',
    });
    expect(evaluateQuietApply({ ...quiet, systemIdleTimeMs: QUIET_SYSTEM_IDLE_MS - 1 })).toEqual({
      allowed: false,
      reason: 'system-not-idle',
    });

    const watch = createIdleWatch();
    const baseSample = {
      now: 100_000,
      ready: true,
      guardSettled: true,
      locked: false,
      inputIdleMs: QUIET_SYSTEM_IDLE_MS,
      cairnFocused: false,
      turnInFlight: false,
      dialogOpen: false,
      stepsInFlight: 0,
    };

    // Window blur (cairnUsed) resets away timer and never triggers immediate restart
    watch.cairnUsed(baseSample.now);
    expect(
      watch.sample({
        ...baseSample,
        activityCensus: { ...quiet, liveLocalPtys: 1 },
      }),
    ).toEqual({ apply: false, hold: 'steps' });

    expect(
      watch.sample({
        ...baseSample,
        now: baseSample.now + AWAY_FROM_CAIRN_MS + 1,
        activityCensus: quiet,
      }),
    ).toEqual({ apply: true, trigger: 'no-input' });
  });

  test('supports stable and canary update channels', () => {
    expect(DEFAULT_UPDATE_CHANNEL).toBe('stable');
    expect(normalizeUpdateChannel(undefined)).toBe('stable');
    expect(normalizeUpdateChannel('stable')).toBe('stable');
    expect(normalizeUpdateChannel('canary')).toBe('canary');

    const stableUrl =
      'https://github.com/xiechimon/cairn/releases/latest/download/desktop-latest.json';
    expect(resolveChannelManifestUrl(stableUrl, 'stable')).toBe(stableUrl);
    expect(resolveChannelManifestUrl(stableUrl, 'canary')).toBe(
      'https://github.com/xiechimon/cairn/releases/latest/download/desktop-canary.json',
    );
  });
});

describe('P2-2 3-stage parallel desktop boot()', () => {
  test('runs T0 + T1 in parallel, never blocks first paint on background env refresh or T2 probes', async () => {
    const events: string[] = [];
    let resolveBgRefresh!: () => void;
    let resolvePendingProbe!: () => void;
    let revealed = 0;

    const result = await runParallelDesktopBoot({
      prepareWindowShell: () => {
        events.push('t0:shell');
        return {
          backgroundColor: '#292c2f',
          reveal: () => {
            revealed += 1;
            events.push('t0:reveal');
          },
        };
      },
      seedCachedShellEnv: () => {
        events.push('t1:seed-cache');
        return { PATH: '/usr/local/bin:/usr/bin' };
      },
      refreshShellEnvInBackground: () => {
        events.push('t1:bg-refresh-start');
        return new Promise<void>((resolve) => {
          resolveBgRefresh = () => {
            events.push('t1:bg-refresh-done');
            resolve();
          };
        });
      },
      startEmbeddedServer: async (env) => {
        events.push(`t1:server:${env.PATH}`);
        return { origin: 'http://127.0.0.1:8978' };
      },
      paintReadyWindow: (_shell, server) => {
        events.push(`paint:${server.origin}`);
      },
      postPaintProbes: [
        () =>
          new Promise<string>((resolve) => {
            events.push('t2:probe1-start');
            resolvePendingProbe = () => resolve('ok');
          }),
        async () => {
          events.push('t2:probe2-fail');
          throw new Error('offline');
        },
      ],
    });

    expect(result.shell.backgroundColor).toBe('#292c2f');
    expect(result.revealFallbackFired).toBe(false);
    expect(revealed).toBe(1);
    expect(events).toContain('t0:shell');
    expect(events).toContain('t1:seed-cache');
    expect(events).toContain('t1:bg-refresh-start');
    expect(events).toContain('t1:server:/usr/local/bin:/usr/bin');
    expect(events).toContain('paint:http://127.0.0.1:8978');
    // Background refresh and T2 probes did not block boot() return
    expect(events).not.toContain('t1:bg-refresh-done');

    resolveBgRefresh();
    resolvePendingProbe();
    const settled = await result.postPaintSettled;
    expect(settled).toHaveLength(2);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: 'ok' });
    expect(settled[1]?.status).toBe('rejected');
  });

  test('fires revealFallbackTimer when T1 server startup exceeds revealFallbackMs', async () => {
    vi.useFakeTimers();
    let revealCount = 0;
    let finishServer!: () => void;

    const bootPromise = runParallelDesktopBoot({
      revealFallbackMs: 500,
      prepareWindowShell: () => ({
        backgroundColor: '#f4f4f4',
        reveal: () => {
          revealCount += 1;
        },
      }),
      seedCachedShellEnv: () => ({}),
      refreshShellEnvInBackground: async () => {},
      startEmbeddedServer: () =>
        new Promise<string>((resolve) => {
          finishServer = () => resolve('http://127.0.0.1:8978');
        }),
      paintReadyWindow: () => {},
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(revealCount).toBe(1);

    finishServer();
    const result = await bootPromise;
    expect(result.revealFallbackFired).toBe(true);
    expect(revealCount).toBe(2);
  });

  test('reads and writes cached shell-env.json safely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-boot-env-'));
    tempDirs.push(dir);
    const cachePath = join(dir, SHELL_ENV_CACHE_FILE);

    expect(readCachedShellEnv(cachePath)).toEqual({});
    writeCachedShellEnv(cachePath, { PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/test' });
    expect(readCachedShellEnv(cachePath)).toEqual({
      PATH: '/opt/homebrew/bin:/usr/bin',
      HOME: '/Users/test',
    });
  });
});
