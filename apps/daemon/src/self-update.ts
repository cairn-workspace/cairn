import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  GITHUB_HTTP_TIMEOUT_MS,
  isServerVersionNewer,
  isValidSemverVersion,
  type RunnerAutoUpdateReason,
  type RunnerAutoUpdateReport,
  type RunnerAutoUpdateState,
  type RunnerUpdatePolicy,
  resolveUpdateFeedBase,
  runnerReleaseManifestSchema,
  runnerUpdateFrom,
} from '@cairn/shared';
import {
  downloadAndVerifyArchive,
  extractRunnerArchive,
  readSlotVerifiedMarker,
  smokeTestSlot,
} from './self-update/archive.js';
import {
  classifyRunnerInstall,
  pruneOldVersionSlots,
  readRunnerReleaseVersion,
  resolveSlotEntryPath,
  syncBaseBinaryOverride,
} from './self-update/install.js';
import {
  clearHealthyRecord,
  clearSettledFailures,
  isVersionSuppressed,
  RUNNER_PREBOOT_DEADLINE_MS,
  RUNNER_PROBATION_SUSTAINED_MS,
  RUNNER_SELF_UPDATE_BACKOFF_MS,
  type RunnerInstallClassification,
  readHealthyRecord,
  readSelfUpdateState,
  recordVersionFailure,
  SELF_UPDATE_EXIT_CODE,
  selfUpdatePaths,
  updateSelfUpdateState,
  writeHealthyRecord,
  writeJson0600,
} from './self-update/state.js';

export const RUNNER_SELF_UPDATE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const RUNNER_SELF_UPDATE_DRAIN_CAP_MS = 30 * 60_000;
export const RUNNER_SELF_UPDATE_FEED_RETRY_MS = 2 * 60_000;

export {
  classifyRunnerInstall,
  clearHealthyRecord,
  clearSettledFailures,
  pruneOldVersionSlots,
  RUNNER_PREBOOT_DEADLINE_MS,
  RUNNER_PROBATION_SUSTAINED_MS,
  readHealthyRecord,
  readRunnerReleaseVersion,
  readSelfUpdateState,
  recordVersionFailure,
  resolveSlotEntryPath,
  SELF_UPDATE_EXIT_CODE,
  selfUpdatePaths,
  syncBaseBinaryOverride,
  updateSelfUpdateState,
};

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

export function createRunnerSelfUpdater(opts: {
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
}): RunnerSelfUpdater {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const scriptPath = opts.scriptPath ?? process.argv[1] ?? '';
  const install =
    opts.install ?? classifyRunnerInstall({ cairnHome: opts.cairnHome, scriptPath, env });
  const drainCapMs = opts.drainCapMs ?? RUNNER_SELF_UPDATE_DRAIN_CAP_MS;
  const probationMs = opts.probationMs ?? RUNNER_PROBATION_SUSTAINED_MS;

  let state: RunnerAutoUpdateState = install.supported ? 'idle' : 'unsupported';
  let targetVersion: string | null = null;
  let reason: RunnerAutoUpdateReason | null = install.supported ? null : install.reason;
  let stagedVersion: string | null = null;
  let drainStartedAt: number | null = null;
  let drainTimer: ReturnType<typeof setInterval> | null = null;
  let stagingTask: Promise<void> | null = null;
  let stopped = false;
  let keepTerminals = false;
  let lastReportedActiveTasks: number | null = null;
  const backoffUntil = new Map<string, number>();

  const attemptId = opts.attemptId ?? env.CAIRN_SELF_UPDATE_ATTEMPT ?? null;
  const attemptTarget = env.CAIRN_SELF_UPDATE_TARGET ?? opts.currentVersion;
  let bootedAt: number | null = null;
  let healthySince: number | null = null;
  let probationConfirmed = false;

  async function stageVersion(version: string): Promise<void> {
    if (!isValidSemverVersion(version)) return;
    state = 'downloading';
    targetVersion = version;
    reason = null;
    opts.onStateChange?.();
    const { versionsDir } = selfUpdatePaths(opts.cairnHome);
    const { releasesBase, runnerManifestUrl, desktopRunnerManifestUrl } =
      resolveUpdateFeedBase(env);
    let stagingDirForCleanup: string | null = null;
    try {
      let manifestRes = await fetchFn(runnerManifestUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(GITHUB_HTTP_TIMEOUT_MS),
      });
      if (manifestRes.status === 404) {
        manifestRes = await fetchFn(desktopRunnerManifestUrl, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(GITHUB_HTTP_TIMEOUT_MS),
        });
      }
      if (!manifestRes.ok) {
        reason = 'offline';
        state = 'failed';
        backoffUntil.set(version, now() + RUNNER_SELF_UPDATE_BACKOFF_MS);
        return;
      }
      const parsedManifest = runnerReleaseManifestSchema.safeParse(await manifestRes.json());
      if (!parsedManifest.success) {
        reason = 'failed';
        state = 'failed';
        backoffUntil.set(version, now() + RUNNER_SELF_UPDATE_BACKOFF_MS);
        return;
      }
      const asset = runnerUpdateFrom(
        parsedManifest.data,
        opts.currentVersion,
        process.arch,
        process.platform,
        releasesBase,
      );
      if (asset === null && isServerVersionNewer(version, parsedManifest.data.version)) {
        state = 'idle';
        targetVersion = null;
        backoffUntil.set(version, now() + RUNNER_SELF_UPDATE_FEED_RETRY_MS);
        opts.log?.(
          `self-update waits for ${version}: the feed still lists ${parsedManifest.data.version}`,
        );
        return;
      }
      if (asset === null) {
        reason = 'no-asset';
        state = 'failed';
        backoffUntil.set(version, now() + RUNNER_SELF_UPDATE_BACKOFF_MS);
        return;
      }
      const resolvedVersion = asset.version;
      if (isVersionSuppressed(readSelfUpdateState(opts.cairnHome), resolvedVersion, now())) {
        state = 'idle';
        targetVersion = null;
        reason = null;
        backoffUntil.set(version, now() + RUNNER_SELF_UPDATE_BACKOFF_MS);
        opts.log?.(`self-update skipped ${resolvedVersion}: failed earlier and is not retried yet`);
        return;
      }
      const destDir = join(versionsDir, resolvedVersion);
      const stagingDir = join(versionsDir, `.staging-${resolvedVersion}-${now()}`);
      stagingDirForCleanup = stagingDir;
      const existingMarker = readSlotVerifiedMarker(destDir);
      if (
        existingMarker !== null &&
        existingMarker.version === resolvedVersion &&
        existingMarker.sha256 === asset.sha256 &&
        resolveSlotEntryPath(destDir) !== null
      ) {
        stagedVersion = resolvedVersion;
        targetVersion = resolvedVersion;
        enterDrain();
        return;
      }
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      const archivePath = join(stagingDir, asset.name);
      await downloadAndVerifyArchive({
        url: asset.url,
        size: asset.size,
        sha256: asset.sha256,
        destPath: archivePath,
        fetchImpl: fetchFn,
        signal: AbortSignal.timeout(RUNNER_SELF_UPDATE_DOWNLOAD_TIMEOUT_MS),
      });
      const extractDir = join(stagingDir, 'root');
      mkdirSync(extractDir, { recursive: true, mode: 0o700 });
      await extractRunnerArchive(archivePath, extractDir);
      const cliEntry = resolveSlotEntryPath(extractDir);
      if (cliEntry === null) {
        throw new Error('runner archive missing cli.mjs entry');
      }
      await smokeTestSlot(cliEntry);
      writeJson0600(join(extractDir, '.verified.json'), {
        version: resolvedVersion,
        sha256: asset.sha256,
        verifiedAt: now(),
      });
      rmSync(destDir, { recursive: true, force: true });
      renameSync(extractDir, destDir);
      rmSync(stagingDir, { recursive: true, force: true });
      stagedVersion = resolvedVersion;
      enterDrain();
    } catch (error) {
      if (stagingDirForCleanup !== null) {
        rmSync(stagingDirForCleanup, { recursive: true, force: true });
      }
      if (error instanceof Error && error.name === 'ChecksumMismatchError') {
        reason = 'checksum-mismatch';
      } else if (error instanceof Error && error.name === 'SmokeTestFailedError') {
        reason = 'smoke-failed';
      } else {
        reason = 'failed';
      }
      state = 'failed';
      targetVersion = version;
      backoffUntil.set(version, now() + RUNNER_SELF_UPDATE_BACKOFF_MS);
      opts.log?.(
        `self-update stage failed for ${version}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (state === 'failed') opts.onStateChange?.();
    }
  }

  function enterDrain(): void {
    if (stopped || stagedVersion === null) return;
    state = 'waiting-idle';
    targetVersion = stagedVersion;
    reason = null;
    drainStartedAt ??= now();
    lastReportedActiveTasks = opts.activeTaskCount
      ? Math.max(0, Math.floor(opts.activeTaskCount()))
      : null;
    opts.pauseClaims();
    opts.onStateChange?.();
    if (drainTimer === null) {
      drainTimer = setInterval(() => {
        void tickDrain();
      }, 500);
      drainTimer.unref?.();
    }
  }

  function deferStaged(why: string): void {
    if (drainTimer !== null) {
      clearInterval(drainTimer);
      drainTimer = null;
    }
    const deferredVersion = stagedVersion;
    stagedVersion = null;
    drainStartedAt = null;
    lastReportedActiveTasks = null;
    keepTerminals = false;
    state = 'idle';
    targetVersion = null;
    reason = null;
    if (deferredVersion !== null) {
      backoffUntil.set(deferredVersion, now() + RUNNER_SELF_UPDATE_BACKOFF_MS);
    }
    opts.resumeClaims();
    opts.onStateChange?.();
    opts.log?.(`runner self-update deferred ${deferredVersion}: ${why}`);
  }

  async function tickDrain(): Promise<void> {
    if (stopped || stagedVersion === null || state !== 'waiting-idle') return;
    const elapsed = drainStartedAt === null ? 0 : now() - drainStartedAt;
    if (!opts.isIdle()) {
      if (elapsed < drainCapMs) {
        if (opts.activeTaskCount !== undefined) {
          const currentTasks = Math.max(0, Math.floor(opts.activeTaskCount()));
          if (currentTasks !== lastReportedActiveTasks) {
            lastReportedActiveTasks = currentTasks;
            opts.onStateChange?.();
          }
        }
        return;
      }
      deferStaged('work remained active after drain cap');
      return;
    }
    const swapTo = stagedVersion;
    let suppressed = false;
    updateSelfUpdateState(opts.cairnHome, (current) => {
      suppressed = isVersionSuppressed(current, swapTo, now());
      return suppressed ? current : { ...current, pending: swapTo };
    });
    if (suppressed) {
      deferStaged('failed earlier and is not retried yet');
      return;
    }
    if (drainTimer !== null) {
      clearInterval(drainTimer);
      drainTimer = null;
    }
    state = 'swapping';
    opts.log?.(`runner self-update swapping to ${swapTo}`);
    opts.exitForSwap(SELF_UPDATE_EXIT_CODE);
  }

  return {
    report(): RunnerAutoUpdateReport {
      if (!install.supported || state === 'idle') {
        return idleRunnerAutoUpdateReport(opts.cairnHome, install, now());
      }
      const activeTasks =
        state === 'waiting-idle' && opts.activeTaskCount !== undefined
          ? Math.max(0, Math.floor(opts.activeTaskCount()))
          : undefined;
      return {
        supported: true,
        state,
        ...(targetVersion !== null ? { targetVersion } : {}),
        ...(reason !== null ? { reason } : {}),
        ...(activeTasks !== undefined ? { activeTaskCount: activeTasks } : {}),
        ...(keepTerminals ? { keepTerminals: true } : {}),
      };
    },
    shouldKeepTerminals(): boolean {
      return keepTerminals;
    },
    async notifyUpdateAvailable(
      nextVersion: string,
      notifyOpts?: RunnerUpdateNotifyOptions,
    ): Promise<void> {
      if (!install.supported || stopped) return;
      if (!isValidSemverVersion(nextVersion)) return;
      if (notifyOpts?.keepTerminals === true) keepTerminals = true;
      if (state === 'waiting-idle' || state === 'swapping') return;
      if (isVersionSuppressed(readSelfUpdateState(opts.cairnHome), nextVersion, now())) return;
      if (notifyOpts?.forceRetry === true || notifyOpts?.updatePolicy === 'drain') {
        backoffUntil.delete(nextVersion);
      }
      const backoff = backoffUntil.get(nextVersion);
      if (backoff !== undefined && now() < backoff) return;
      if (opts.currentVersion !== null && !isServerVersionNewer(nextVersion, opts.currentVersion)) {
        return;
      }
      if (stagingTask !== null) {
        await stagingTask;
        return;
      }
      stagingTask = stageVersion(nextVersion).finally(() => {
        stagingTask = null;
      });
      await stagingTask;
    },
    tickDrain,
    markBooted(): void {
      if (attemptId === null || attemptTarget === null || bootedAt !== null) return;
      bootedAt = now();
      writeHealthyRecord(opts.cairnHome, {
        attemptId,
        version: attemptTarget,
        status: 'booted',
        at: bootedAt,
      });
    },
    recordPresenceResult(ok: boolean): void {
      if (attemptId === null || attemptTarget === null || probationConfirmed) return;
      if (!ok) {
        healthySince = null;
        return;
      }
      const ts = now();
      if (bootedAt === null) {
        bootedAt = ts;
        writeHealthyRecord(opts.cairnHome, {
          attemptId,
          version: attemptTarget,
          status: 'booted',
          at: ts,
        });
      }
      healthySince ??= ts;
      if (ts - healthySince >= probationMs) {
        probationConfirmed = true;
        writeHealthyRecord(opts.cairnHome, {
          attemptId,
          version: attemptTarget,
          status: 'confirmed',
          at: ts,
        });
      }
    },
    stop(): void {
      stopped = true;
      if (drainTimer !== null) {
        clearInterval(drainTimer);
        drainTimer = null;
      }
      opts.resumeClaims();
    },
  };
}
