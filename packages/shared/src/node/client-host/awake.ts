import { spawn } from 'node:child_process';

export const AWAKE_MODES = ['off', 'when_runner_active', 'always'] as const;
export type AwakeMode = (typeof AWAKE_MODES)[number];

export const CAFFEINATE_PROFILES = ['screen-on', 'lid-closed'] as const;
export type CaffeinateProfile = (typeof CAFFEINATE_PROFILES)[number];

export const DARWIN_CAFFEINATE_PATH = '/usr/bin/caffeinate';

export interface AwakeChildHandle {
  kill(): void;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface AwakeProcessSpawner {
  spawn(command: string, args: readonly string[]): AwakeChildHandle;
}

export interface NonDarwinAwakeAdapter {
  acquire(profile: CaffeinateProfile): void;
  release(): void;
}

export interface AwakeActionResult {
  ok: boolean;
  active: boolean;
  reason?: string;
}

export interface AwakeStateSnapshot {
  mode: AwakeMode;
  runnerActive: boolean;
  active: boolean;
}

export interface AwakeControllerOptions {
  platform?: NodeJS.Platform;
  pid?: number;
  profile?: CaffeinateProfile;
  spawner?: AwakeProcessSpawner;
  nonDarwinAdapter?: NonDarwinAwakeAdapter;
  registerExitHook?: (cb: () => void) => () => void;
}

export interface AwakeController {
  getState(): AwakeStateSnapshot;
  setMode(mode: AwakeMode): AwakeActionResult;
  setRunnerActive(active: boolean): AwakeActionResult;
  reconcile(): AwakeActionResult;
  dispose(): void;
}

export function parseAwakeMode(raw: string): AwakeMode | null {
  const trimmed = raw.trim();
  if (trimmed === 'off' || trimmed === 'when_runner_active' || trimmed === 'always') {
    return trimmed;
  }
  return null;
}

export function buildDarwinCaffeinateArgv(
  pid: number,
  profile: CaffeinateProfile = 'screen-on',
): string[] {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`Invalid PID for caffeinate: ${pid}`);
  }
  const flag = profile === 'lid-closed' ? '-s' : '-d';
  return [flag, '-i', '-w', String(pid)];
}

export function createDefaultAwakeSpawner(): AwakeProcessSpawner {
  return {
    spawn(command, args) {
      const child = spawn(command, [...args], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return {
        kill() {
          try {
            child.kill('SIGTERM');
          } catch (err) {
            console.warn('[awake] failed to kill caffeinate child', {
              err: err instanceof Error ? err.message : String(err),
            });
          }
        },
        onExit(cb) {
          child.once('exit', (code, signal) => cb(code, signal));
          child.once('error', () => cb(1, null));
        },
      };
    },
  };
}

function defaultRegisterExitHook(cb: () => void): () => void {
  const handler = () => cb();
  process.once('exit', handler);
  return () => {
    process.off('exit', handler);
  };
}

export function createAwakeController(options: AwakeControllerOptions = {}): AwakeController {
  const platform = options.platform ?? process.platform;
  const pid = options.pid ?? process.pid;
  const profile = options.profile ?? 'screen-on';
  const spawner = options.spawner ?? createDefaultAwakeSpawner();
  const nonDarwinAdapter = options.nonDarwinAdapter;
  const registerExitHook = options.registerExitHook ?? defaultRegisterExitHook;

  let mode: AwakeMode = 'off';
  let runnerActive = false;
  let child: AwakeChildHandle | null = null;
  let adapterHeld = false;
  let disposed = false;

  const isActive = (): boolean => child !== null || adapterHeld;

  const releaseHold = (): void => {
    if (child !== null) {
      const current = child;
      child = null;
      try {
        current.kill();
      } catch (err) {
        console.warn('[awake] failed to release caffeinate hold', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (adapterHeld) {
      adapterHeld = false;
      try {
        nonDarwinAdapter?.release();
      } catch (err) {
        console.warn(
          `[cairn-awake] failed to release non-darwin awake adapter: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const unregisterExit = registerExitHook(() => {
    releaseHold();
  });

  const shouldHold = (): boolean =>
    !disposed && (mode === 'always' || (mode === 'when_runner_active' && runnerActive));

  const reconcile = (): AwakeActionResult => {
    if (!shouldHold()) {
      releaseHold();
      return { ok: true, active: false };
    }
    if (isActive()) {
      return { ok: true, active: true };
    }
    if (platform === 'darwin') {
      try {
        const argv = buildDarwinCaffeinateArgv(pid, profile);
        const spawned = spawner.spawn(DARWIN_CAFFEINATE_PATH, argv);
        child = spawned;
        spawned.onExit(() => {
          if (child === spawned) child = null;
        });
        return { ok: true, active: true };
      } catch (error) {
        child = null;
        const reason = error instanceof Error ? error.message : String(error);
        return { ok: false, active: false, reason };
      }
    }
    if (nonDarwinAdapter !== undefined) {
      try {
        nonDarwinAdapter.acquire(profile);
        adapterHeld = true;
        return { ok: true, active: true };
      } catch (error) {
        adapterHeld = false;
        const reason = error instanceof Error ? error.message : String(error);
        return { ok: false, active: false, reason };
      }
    }
    return {
      ok: false,
      active: false,
      reason: 'Keep Awake via caffeinate is only supported on macOS.',
    };
  };

  return {
    getState: () => ({ mode, runnerActive, active: isActive() }),
    setMode(nextMode) {
      mode = nextMode;
      return reconcile();
    },
    setRunnerActive(nextActive) {
      runnerActive = nextActive;
      return reconcile();
    },
    reconcile,
    dispose() {
      if (disposed) return;
      disposed = true;
      mode = 'off';
      releaseHold();
      unregisterExit();
    },
  };
}
