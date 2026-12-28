import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { createRequire as createTsxRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENV_VARS, sleep } from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { runnerLockHeldByOther } from '@cairn/shared/runner-lock';
import { createDaemonLogger } from './log.js';
import { ensurePrivateDir } from './private-fs.js';
import { launchdManager } from './runner-launch-agent.js';
import {
  realServiceHost,
  removeServiceEnv,
  type ServiceHost,
  type ServiceInstall,
  type ServiceManager,
  type ServiceRemoval,
  systemdManager,
  writeServiceEnv,
} from './runner-service.js';
import {
  CAIRN_RUNNER_PID_ENV,
  deferredSwapMarkerPath,
  detectSelfUpgradeEscape,
  type EscapeCheckOptions,
  writeDeferredSwapRequest,
} from './self-update/escape-guard.js';
import { clearDaemonJson, loadDaemonJson, statePaths, writeDaemonJson } from './state.js';

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const HEALTHY_RUN_RESET_MS = 30_000;

export function nextBackoffMs(
  currentMs: number,
  runDurationMs = 0,
  healthyRunResetMs = HEALTHY_RUN_RESET_MS,
): number {
  if (runDurationMs >= healthyRunResetMs) return INITIAL_BACKOFF_MS;
  return Math.min(currentMs * 2, MAX_BACKOFF_MS);
}

function interruptibleSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveTsxLoaderArgs(resolvedCli: string): string[] {
  try {
    return ['--import', pathToFileURL(createTsxRequire(resolvedCli).resolve('tsx')).href];
  } catch {
    return ['--import', 'tsx'];
  }
}

function nodeCliArgv(cliPath: string, rest: string[]): string[] {
  const resolvedCli = resolve(cliPath);
  return resolvedCli.endsWith('.ts')
    ? [...resolveTsxLoaderArgs(resolvedCli), resolvedCli, ...rest]
    : [resolvedCli, ...rest];
}

export interface SupervisorOpts {
  home: string;
  runnerArgv: string[];
  cliPath?: string;
}

export const DAEMON_LOG_REDIRECTED_ENV = 'CAIRN_DAEMON_LOG_REDIRECTED';

export type RunnerStart =
  | {
      kind: 'service';
      noun: string;
      returns: string;
      service: Extract<ServiceInstall, { kind: 'installed' }>;
      legacyPid: number | null;
      user: string;
    }
  | { kind: 'failed'; noun: string; logsHint: string; unit: string; detail: string }
  | { kind: 'detached'; pid: number; serviceFailure: string | null }
  | {
      kind: 'deferred-swap';
      matchedRunnerPid: number;
      via: 'env' | 'ancestor';
      markerPath: string;
      message: string;
    };

const ARGV_TOKEN_PATTERN = /^cairn_[A-Za-z0-9_-]{8,}$/;

export function assertNoTokenInArgv(argv: readonly string[]): void {
  for (const arg of argv) {
    if (
      arg === '--api-key' ||
      arg.startsWith('--api-key=') ||
      arg === '--token' ||
      arg.startsWith('--token=') ||
      ARGV_TOKEN_PATTERN.test(arg)
    ) {
      throw new Error(
        'Refusing token or --api-key in CLI argv; set CAIRN_API_KEY in the environment or state file instead.',
      );
    }
  }
}

export function serviceManagerFor(platform: NodeJS.Platform): ServiceManager | null {
  if (platform === 'linux') return systemdManager;
  if (platform === 'darwin') return launchdManager;
  return null;
}

export async function startRunner(
  opts: SupervisorOpts &
    EscapeCheckOptions & {
      restart: boolean;
      rewrite?: boolean;
      apiKey?: string;
      host?: ServiceHost;
      targetVersion?: string | null;
    },
): Promise<RunnerStart> {
  assertNoTokenInArgv(opts.runnerArgv);
  const paths = statePaths(opts.home);
  const host = opts.host ?? realServiceHost();
  ensurePrivateDir(paths.home);
  const envChanged = writeServiceEnv(opts.home, host.env, opts.apiKey);
  const cliPath = opts.cliPath ?? process.argv[1] ?? '';
  const command = [nodeExecPath(), ...nodeCliArgv(cliPath, ['supervise', ...opts.runnerArgv])];
  const daemon = loadDaemonJson(paths);
  const runningPid = daemon && isAlive(daemon.pid) ? daemon.pid : null;
  const manager = serviceManagerFor(host.platform);
  if (opts.restart) {
    const servicePid = manager !== null ? manager.pid(host, opts.home) : null;
    const escapeCheck = detectSelfUpgradeEscape({
      targetPids: [runningPid, servicePid, runnerLockHeldByOther(opts.home)],
      callerPid: opts.callerPid,
      env: opts.env ?? host.env,
      readParentPid: opts.readParentPid,
    });
    if (escapeCheck.insideRunner) {
      const markerPath = deferredSwapMarkerPath(opts.home);
      const message = `Refusing immediate in-place restart from inside managed Runner (pid ${escapeCheck.matchedPid}, detected via ${escapeCheck.via}); swap deferred until active turn drains to idle.`;
      writeDeferredSwapRequest(opts.home, {
        requestedAt: Date.now(),
        reason: message,
        targetVersion: opts.targetVersion ?? null,
        callerPid: opts.callerPid ?? process.pid,
        matchedRunnerPid: escapeCheck.matchedPid,
        via: escapeCheck.via,
      });
      return {
        kind: 'deferred-swap',
        matchedRunnerPid: escapeCheck.matchedPid,
        via: escapeCheck.via,
        markerPath,
        message,
      };
    }
  }
  let serviceFailure: string | null = null;
  if (manager !== null) {
    const legacyPid =
      runningPid !== null && runningPid !== manager.pid(host, opts.home) ? runningPid : null;
    if (opts.restart && legacyPid !== null) await stopSupervisor(opts.home);
    const installed = manager.install(host, {
      home: opts.home,
      command,
      workingDir: dirname(cliPath),
      activation: opts.restart ? 'restart' : legacyPid !== null ? 'next-boot' : 'now',
      envChanged,
      rewrite: opts.rewrite !== false,
    });
    if (installed.kind === 'installed') {
      return {
        kind: 'service',
        noun: manager.noun,
        returns: manager.returns,
        service: installed,
        legacyPid: opts.restart ? null : legacyPid,
        user: host.user,
      };
    }
    if (installed.kind === 'failed') {
      return { ...installed, noun: manager.noun, logsHint: manager.logsHint(installed.unit) };
    }
    serviceFailure = installed.reason;
  }
  if (runningPid !== null) {
    if (!opts.restart) throw new Error(`daemon already running (pid ${runningPid})`);
    await stopSupervisor(opts.home);
  }
  const logFd = openSync(paths.daemonLog, 'a');
  const child = spawn(command[0] ?? nodeExecPath(), command.slice(1), {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, [DAEMON_LOG_REDIRECTED_ENV]: '1' },
  });
  child.unref();
  if (child.pid === undefined) throw new Error('failed to spawn supervisor');
  return { kind: 'detached', pid: child.pid, serviceFailure };
}

export async function stopRunner(
  home: string,
  host: ServiceHost = realServiceHost(),
  escapeOpts?: EscapeCheckOptions,
): Promise<{
  stopped: boolean;
  noun: string;
  service: ServiceRemoval | null;
  deferred?: boolean;
  matchedRunnerPid?: number;
  via?: 'env' | 'ancestor';
  markerPath?: string;
  message?: string;
}> {
  const manager = serviceManagerFor(host.platform);
  const daemon = loadDaemonJson(statePaths(home));
  const runningPid = daemon && isAlive(daemon.pid) ? daemon.pid : null;
  const servicePid = manager !== null ? manager.pid(host, home) : null;
  const escapeCheck = detectSelfUpgradeEscape({
    targetPids: [runningPid, servicePid, runnerLockHeldByOther(home)],
    callerPid: escapeOpts?.callerPid,
    env: escapeOpts?.env ?? host.env,
    readParentPid: escapeOpts?.readParentPid,
  });
  if (escapeCheck.insideRunner) {
    const markerPath = deferredSwapMarkerPath(home);
    const message = `Refusing immediate stop from inside managed Runner (pid ${escapeCheck.matchedPid}, detected via ${escapeCheck.via}); swap deferred until active turn drains to idle.`;
    writeDeferredSwapRequest(home, {
      requestedAt: Date.now(),
      reason: message,
      targetVersion: null,
      callerPid: escapeOpts?.callerPid ?? process.pid,
      matchedRunnerPid: escapeCheck.matchedPid,
      via: escapeCheck.via,
    });
    return {
      stopped: false,
      deferred: true,
      matchedRunnerPid: escapeCheck.matchedPid,
      via: escapeCheck.via,
      markerPath,
      message,
      noun: manager?.noun ?? 'service',
      service: null,
    };
  }
  const service = manager === null ? null : manager.remove(host, home);
  const legacyStopped = await stopSupervisor(home);
  removeServiceEnv(home);
  const serviceStopped = service?.kind === 'removed' && service.wasActive;
  return { stopped: legacyStopped || serviceStopped, noun: manager?.noun ?? 'service', service };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForOtherRunnerToExit(
  home: string,
  isStopping: () => boolean,
  pollMs = 1_000,
  signal?: AbortSignal,
): Promise<void> {
  while (!isStopping() && !signal?.aborted && runnerLockHeldByOther(home) !== null) {
    await interruptibleSleep(pollMs, signal);
  }
}

export async function runSupervisor(opts: SupervisorOpts): Promise<void> {
  assertNoTokenInArgv(opts.runnerArgv);
  const paths = statePaths(opts.home);
  const logger = createDaemonLogger({ logFile: paths.daemonLog });
  const cliPath = opts.cliPath ?? process.argv[1] ?? '';
  let stopping = false;
  let runner: ReturnType<typeof spawn> | null = null;
  const stopController = new AbortController();

  writeDaemonJson(paths, { pid: process.pid, startedAt: Date.now(), runner: 'cli' });

  let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
  const clearKillEscalation = () => {
    if (killEscalationTimer !== undefined) {
      clearTimeout(killEscalationTimer);
      killEscalationTimer = undefined;
    }
  };
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    stopController.abort();
    const active = runner;
    if (active !== null) {
      active.kill('SIGTERM');
      clearKillEscalation();
      killEscalationTimer = setTimeout(() => {
        if (runner === active) active.kill('SIGKILL');
      }, 5_000);
      killEscalationTimer.unref?.();
    }
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  let backoff = INITIAL_BACKOFF_MS;
  try {
    while (!stopping) {
      const startedAt = Date.now();
      const exitCode = await new Promise<number | null>((resolve) => {
        const child = spawn(nodeExecPath(), nodeCliArgv(cliPath, opts.runnerArgv), {
          stdio: 'inherit',
          env: {
            ...process.env,
            [CAIRN_RUNNER_PID_ENV]: String(process.pid),
            [ENV_VARS.parentPid]: String(process.pid),
          },
        });
        runner = child;
        child.on('exit', (code) => {
          if (runner === child) runner = null;
          clearKillEscalation();
          resolve(code);
        });
        child.on('error', () => {
          if (runner === child) runner = null;
          resolve(null);
        });
      });
      if (stopping) break;
      const runDurationMs = Date.now() - startedAt;
      const servingPid = runnerLockHeldByOther(opts.home);
      if (servingPid !== null) {
        logger.supervisor(
          `another runner (pid ${servingPid}) serves this computer — waiting for it to exit`,
        );
        await waitForOtherRunnerToExit(opts.home, () => stopping, 1_000, stopController.signal);
        backoff = INITIAL_BACKOFF_MS;
        continue;
      }
      if (runDurationMs >= HEALTHY_RUN_RESET_MS) backoff = INITIAL_BACKOFF_MS;
      logger.supervisor(
        `runner exited (code ${exitCode ?? 'signal'}) — restarting in ${backoff}ms`,
      );
      await interruptibleSleep(backoff, stopController.signal);
      if (stopping) break;
      backoff = nextBackoffMs(backoff);
    }
  } finally {
    clearKillEscalation();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    clearDaemonJson(paths);
    logger.supervisor('stopped');
  }
}

export async function stopSupervisor(home: string, timeoutMs = 8_000): Promise<boolean> {
  const paths = statePaths(home);
  const daemon = loadDaemonJson(paths);
  if (!daemon || !isAlive(daemon.pid)) {
    clearDaemonJson(paths);
    return false;
  }
  process.kill(daemon.pid, 'SIGTERM');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(daemon.pid)) return true;
    await sleep(100);
  }
  return !isAlive(daemon.pid);
}
