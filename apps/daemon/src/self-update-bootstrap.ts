import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { ENV_VARS } from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import {
  CAIRN_RUNNER_PID_ENV,
  clearHealthyRecord,
  clearSettledFailures,
  pruneOldVersionSlots,
  RUNNER_PREBOOT_DEADLINE_MS,
  RUNNER_PROBATION_SUSTAINED_MS,
  readHealthyRecord,
  readSelfUpdateState,
  recordVersionFailure,
  resolveSlotEntryPath,
  SELF_UPDATE_EXIT_CODE,
  selfUpdatePaths,
  syncBaseBinaryOverride,
  updateSelfUpdateState,
} from './self-update.js';
import {
  BOOTSTRAP_ENV,
  BOOTSTRAP_HANDOFF_EXIT_CODE,
  bootstrapSlotsToKeep,
  chooseBootstrap,
  WATCH_INTERVAL_MS,
  WATCH_STALL_MS,
} from './self-update-shim.js';

const SPAWN_RETRY_BASE_MS = 1_000;
const SPAWN_RETRY_MAX_MS = 30_000;

function nodeSpawnArgv(entryPath: string, argv: readonly string[]): string[] {
  return entryPath.endsWith('.ts') ? ['--import', 'tsx', entryPath, ...argv] : [entryPath, ...argv];
}

function withoutBootstrapEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of Object.values(BOOTSTRAP_ENV)) delete next[key];
  return next;
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOutPreBoot: boolean;
  spawnError: boolean;
}

export async function runSelfUpdateBootstrap(opts: {
  cairnHome: string;
  baseEntryPath: string;
  baseReleaseVersion: string | null;
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
  preBootTimeoutMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
  sleep?: (ms: number) => Promise<void>;
  supervisor?: { id: string; confirm: () => void };
}): Promise<number> {
  const confirmSupervisor = opts.supervisor?.confirm ?? (() => {});
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  const preBootTimeoutMs = opts.preBootTimeoutMs ?? RUNNER_PREBOOT_DEADLINE_MS;
  const { versionsDir } = selfUpdatePaths(opts.cairnHome);
  syncBaseBinaryOverride(opts.cairnHome, opts.baseReleaseVersion);

  let stopping = false;
  let activeChild: ReturnType<typeof spawn> | null = null;
  let wakeSleep: (() => void) | null = null;
  const forwardStop = (signal: NodeJS.Signals) => {
    stopping = true;
    activeChild?.kill(signal);
    wakeSleep?.();
  };
  const onTerm = () => forwardStop('SIGTERM');
  const onInt = () => forwardStop('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);

  const pause = (ms: number): Promise<void> => {
    if (opts.sleep !== undefined) return opts.sleep(ms);
    return new Promise<void>((resolvePause) => {
      const timer = setTimeout(resolvePause, ms);
      wakeSleep = () => {
        clearTimeout(timer);
        resolvePause();
      };
    }).finally(() => {
      wakeSleep = null;
    });
  };

  let spawnFailures = 0;
  try {
    while (!stopping) {
      let state = readSelfUpdateState(opts.cairnHome);
      const candidateVersion = state.pending ?? state.activeVersion;
      let entryPath = opts.baseEntryPath;
      let launchedVersion = opts.baseReleaseVersion ?? 'base';
      let isProbation = false;
      let attemptId: string | null = null;

      if (candidateVersion !== null) {
        const slotEntry = resolveSlotEntryPath(`${versionsDir}/${candidateVersion}`);
        if (slotEntry !== null) {
          entryPath = slotEntry;
          launchedVersion = candidateVersion;
          if (state.pending === candidateVersion) {
            isProbation = true;
            attemptId = randomUUID();
            clearHealthyRecord(opts.cairnHome);
          }
        } else if (
          state.pending === candidateVersion &&
          !existsSync(`${versionsDir}/${candidateVersion}`)
        ) {
          updateSelfUpdateState(opts.cairnHome, (latest) => ({ ...latest, pending: null }));
          continue;
        } else if (state.pending === candidateVersion) {
          updateSelfUpdateState(opts.cairnHome, (latest) =>
            recordVersionFailure(latest, {
              version: candidateVersion,
              restoredVersion: latest.activeVersion ?? opts.baseReleaseVersion ?? 'base',
              reason: 'missing runner binary in slot',
              at: now(),
            }),
          );
          continue;
        } else {
          state = updateSelfUpdateState(opts.cairnHome, (latest) => ({
            ...latest,
            activeVersion: null,
            previousVersion: null,
          }));
        }
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...withoutBootstrapEnv(env),
        [ENV_VARS.home]: opts.cairnHome,
        [ENV_VARS.parentPid]: String(process.pid),
        [CAIRN_RUNNER_PID_ENV]: String(process.pid),
        CAIRN_SELF_UPDATE_CHILD: '1',
        ...(attemptId !== null ? { CAIRN_SELF_UPDATE_ATTEMPT: attemptId } : {}),
        ...(launchedVersion !== 'base' ? { CAIRN_SELF_UPDATE_TARGET: launchedVersion } : {}),
      };

      const result = await new Promise<ChildResult>((resolveExit) => {
        let settled = false;
        let timedOutPreBoot = false;
        let supervisorConfirmed = opts.supervisor === undefined;
        let observedMs = 0;
        let lastTickAt = monotonicNow();
        const finish = (outcome: Omit<ChildResult, 'timedOutPreBoot'>) => {
          if (settled) return;
          settled = true;
          clearInterval(watchTimer);
          resolveExit({ ...outcome, timedOutPreBoot });
        };
        const child = spawn(nodeExecPath(), nodeSpawnArgv(entryPath, opts.argv), {
          stdio: 'inherit',
          env: childEnv,
        });
        activeChild = child;
        const promoteIfConfirmed = (prefetched?: ReturnType<typeof readHealthyRecord>) => {
          if (!isProbation || attemptId === null) return;
          const healthy = prefetched !== undefined ? prefetched : readHealthyRecord(opts.cairnHome);
          if (
            healthy === null ||
            healthy.attemptId !== attemptId ||
            healthy.status !== 'confirmed'
          ) {
            return;
          }
          let promoted = false;
          const updated = updateSelfUpdateState(opts.cairnHome, (latest) => {
            if (latest.pending !== launchedVersion) return latest;
            promoted = true;
            return clearSettledFailures(
              {
                ...latest,
                previousVersion: latest.activeVersion,
                activeVersion: launchedVersion,
                pending: null,
                notice: null,
              },
              launchedVersion,
            );
          });
          if (!promoted) return;
          confirmSupervisor();
          supervisorConfirmed = true;
          const keep = new Set<string>([launchedVersion, ...bootstrapSlotsToKeep(opts.cairnHome)]);
          if (updated.previousVersion !== null) keep.add(updated.previousVersion);
          pruneOldVersionSlots(opts.cairnHome, {
            keepVersions: keep,
            stagedAfterVersion: launchedVersion,
            blocked: updated.blocked,
            now: now(),
          });
          clearHealthyRecord(opts.cairnHome);
          isProbation = false;
        };
        const watchTimer = setInterval(() => {
          const tickAt = monotonicNow();
          const gap = tickAt - lastTickAt;
          lastTickAt = tickAt;
          if (gap <= WATCH_STALL_MS) observedMs += gap;
          if (!supervisorConfirmed && observedMs >= RUNNER_PROBATION_SUSTAINED_MS) {
            confirmSupervisor();
            supervisorConfirmed = true;
          }
          if (!isProbation) {
            if (supervisorConfirmed) clearInterval(watchTimer);
            return;
          }
          const healthy = readHealthyRecord(opts.cairnHome);
          promoteIfConfirmed(healthy);
          if (!isProbation) {
            if (supervisorConfirmed) clearInterval(watchTimer);
            return;
          }
          const booted = healthy !== null && healthy.attemptId === attemptId;
          if (!booted && observedMs >= preBootTimeoutMs) {
            timedOutPreBoot = true;
            clearInterval(watchTimer);
            child.kill('SIGTERM');
          }
        }, WATCH_INTERVAL_MS);
        watchTimer.unref?.();
        child.on('exit', (code, signal) => {
          promoteIfConfirmed();
          finish({ code, signal, spawnError: false });
        });
        child.on('error', () => finish({ code: null, signal: null, spawnError: true }));
      });
      activeChild = null;

      if (stopping) return 0;
      confirmSupervisor();
      if (result.spawnError) {
        spawnFailures += 1;
        await pause(Math.min(SPAWN_RETRY_BASE_MS * 2 ** (spawnFailures - 1), SPAWN_RETRY_MAX_MS));
        continue;
      }
      spawnFailures = 0;
      if (result.code === SELF_UPDATE_EXIT_CODE) {
        if (
          opts.supervisor !== undefined &&
          chooseBootstrap(opts.cairnHome).id !== opts.supervisor.id
        ) {
          return BOOTSTRAP_HANDOFF_EXIT_CODE;
        }
        continue;
      }

      if (isProbation) {
        const reason = result.timedOutPreBoot
          ? 'timed out before startup check passed'
          : result.signal !== null
            ? `killed by ${result.signal} before confirmation`
            : `exited with code ${result.code} before confirmation`;
        updateSelfUpdateState(opts.cairnHome, (latest) =>
          recordVersionFailure(latest, {
            version: launchedVersion,
            restoredVersion: latest.activeVersion ?? opts.baseReleaseVersion ?? 'base',
            reason,
            at: now(),
          }),
        );
        clearHealthyRecord(opts.cairnHome);
        continue;
      }

      if (result.code === 0) return 0;
      return result.code ?? 1;
    }
    return 0;
  } finally {
    (activeChild as ReturnType<typeof spawn> | null)?.kill('SIGTERM');
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  }
}
