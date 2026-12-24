import type { RunnerAutoUpdateReport, RunnerUpdatePolicy } from '@cairn/shared';
import type { RunnerInstallClassification } from './state.js';
import { isVersionSuppressed, readSelfUpdateState } from './state.js';

export interface RunnerUpdateNotifyOptions {
  readonly updatePolicy?: RunnerUpdatePolicy;
  readonly forceRetry?: boolean;
  readonly keepTerminals?: boolean;
}

export interface RunnerSelfUpdater {
  report(): RunnerAutoUpdateReport;
  notifyUpdateAvailable(targetVersion: string, options?: RunnerUpdateNotifyOptions): Promise<void>;
  tickDrain(): Promise<void>;
  shouldKeepTerminals(): boolean;
  markBooted(): void;
  recordPresenceResult(ok: boolean): void;
  stop(): void;
}

/**
 * What a runner reports while no update is in flight: whether this install can update
 * itself, and the rollback notice the bootstrap left on disk after a failed swap.
 */
export function idleRunnerAutoUpdateReport(
  cairnHome: string,
  install: RunnerInstallClassification,
  at: number = Date.now(),
): RunnerAutoUpdateReport {
  if (!install.supported) {
    return { supported: false, state: 'unsupported', reason: install.reason };
  }
  const disk = readSelfUpdateState(cairnHome);
  const { notice } = disk;
  if (notice !== null && isVersionSuppressed(disk, notice.failedVersion, at)) {
    return {
      supported: true,
      state: 'rolled-back',
      reason: 'blocked',
      failedVersion: notice.failedVersion,
      restoredVersion: notice.restoredVersion,
    };
  }
  return { supported: true, state: 'idle' };
}

export type CreateRunnerSelfUpdaterOptions = {
  cairnHome: string;
  currentVersion: string | null;
  scriptPath?: string;
  install?: RunnerInstallClassification;
  attemptId?: string | null;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  isIdle: () => boolean;
  activeTaskCount?: () => number;
  pauseClaims: () => void;
  resumeClaims: () => void;
  exitForSwap: (code: number) => void;
  drainCapMs?: number;
  probationMs?: number;
  onStateChange?: () => void;
  log?: (line: string) => void;
};
