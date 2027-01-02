import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { MachineClient } from '../../machine/client.js';
import type { DaemonLogger } from '../../machine/log.js';
import type { ScriptWatches } from '../../machine/script-watches.js';
import type { StatePaths } from '../../machine/state.js';
import type { TaskApps } from '../../machine/task-apps.js';
import { clearBaseBranchGuard } from '../../workspace/base-branch-guard.js';
import {
  WorkspaceDiskGuard,
  type WorkspaceDiskReading,
  workspaceDiskReading,
} from '../../workspace/disk.js';
import { DEFAULT_ORPHAN_SWEEP_TTL_MS, type WorkspaceManager } from '../../workspace/index.js';
import type { WorkspacePortAllocator } from '../../workspace/port-allocator.js';
import { cleanupPiAgentDir } from '../oar-runtime-env.js';
import { messageOf } from './types.js';

const ORPHAN_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export interface WorkspaceReclaimer {
  readonly reclaimFinishedWorkspaces: (opts?: {
    includeOrphans?: boolean;
    forceOrphanSweep?: boolean;
  }) => Promise<number>;
  readonly diskGuard: WorkspaceDiskGuard;
}

export function scriptWatchProtectedConversationIds(
  workspacesRoot: string,
  cwds: readonly string[],
): Set<string> {
  const root = resolve(workspacesRoot);
  const protectedIds = new Set<string>();
  for (const cwd of cwds) {
    if (cwd === '') continue;
    const rel = relative(root, resolve(cwd));
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    const top = rel.split(sep)[0];
    if (top !== undefined && top !== '') protectedIds.add(top);
  }
  return protectedIds;
}

export function createWorkspaceReclaimer(options: {
  readonly workspaces: WorkspaceManager;
  readonly paths: StatePaths;
  readonly client: MachineClient;
  readonly machineId: string;
  readonly signal: AbortSignal;
  readonly logger: DaemonLogger;
  readonly activeSessionIds: ReadonlySet<string>;
  readonly portAllocator: WorkspacePortAllocator;
  readonly taskApps: Pick<TaskApps, 'stopForWorkspaces' | 'liveSessionIds'>;
  readonly scriptWatches?: Pick<ScriptWatches, 'activeCwds'>;
  readonly isServerShutdown: () => boolean;
  readonly measureDisk?: () => WorkspaceDiskReading | null;
  readonly diskFloorMb?: number;
}): WorkspaceReclaimer {
  let lastOrphanSweepAt = 0;

  const currentProtectedIds = (): Set<string> => {
    const protectedScriptIds = scriptWatchProtectedConversationIds(
      options.paths.workspacesDir,
      options.scriptWatches?.activeCwds() ?? [],
    );
    return new Set<string>([...options.activeSessionIds, ...protectedScriptIds]);
  };

  const reclaimFinishedWorkspaces = async (opts?: {
    includeOrphans?: boolean;
    forceOrphanSweep?: boolean;
  }): Promise<number> => {
    let totalRemoved = 0;
    const localIds = options.workspaces.listConversationWorkspaces(options.paths.workspacesDir);
    const cachedProjectIds = options.workspaces.listCachedProjectIds(options.paths.workspacesDir);
    if (localIds.length > 0 || cachedProjectIds.length > 0) {
      try {
        const { conversationIds, archivedProjectIds } = await options.client.reclaimableWorkspaces(
          options.machineId,
          localIds,
          options.signal,
          cachedProjectIds,
        );
        diskGuard.recordSweep(true);
        const postRpcProtected = currentProtectedIds();
        const eligibleConversationIds = conversationIds.filter((id) => !postRpcProtected.has(id));
        if (eligibleConversationIds.length > 0) {
          await options.taskApps.stopForWorkspaces(eligibleConversationIds);
          const postStopProtected = currentProtectedIds();
          const stillEligible = eligibleConversationIds.filter((id) => !postStopProtected.has(id));
          if (stillEligible.length > 0) {
            for (const id of stillEligible) {
              cleanupPiAgentDir(options.paths.home, id);
              clearBaseBranchGuard(options.paths.home, id);
            }
            const removed = await options.workspaces.reclaimFinished({
              workspacesRoot: options.paths.workspacesDir,
              conversationIds: stillEligible,
              activeConversationIds: [...postStopProtected],
            });
            for (const id of removed) options.portAllocator.release(id);
            totalRemoved += removed.length;
          }
        }
        if (archivedProjectIds !== undefined && archivedProjectIds.length > 0) {
          const reclaimedProjects = await options.workspaces.reclaimArchivedProjectRepos({
            workspacesRoot: options.paths.workspacesDir,
            archivedProjectIds,
            activeConversationIds: [...currentProtectedIds()],
          });
          totalRemoved += reclaimedProjects.length;
        }
      } catch (error) {
        if (!options.signal.aborted && !options.isServerShutdown()) {
          diskGuard.recordSweep(false);
          options.logger.machine(`workspace reclaim sweep failed: ${messageOf(error)}`);
        }
      }
    }
    const now = Date.now();
    const shouldSweepOrphans =
      opts?.forceOrphanSweep === true ||
      (opts?.includeOrphans === true && now - lastOrphanSweepAt >= ORPHAN_SWEEP_INTERVAL_MS);
    if (shouldSweepOrphans) {
      lastOrphanSweepAt = now;
      try {
        const orphans = await options.workspaces.cleanupOrphans({
          workspacesRoot: options.paths.workspacesDir,
          ttlMs: DEFAULT_ORPHAN_SWEEP_TTL_MS,
          now,
          activeConversationIds: [...currentProtectedIds(), ...options.taskApps.liveSessionIds()],
          reclaimUnpushedAfterGrace: true,
        });
        const postOrphanProtected = currentProtectedIds();
        for (const id of orphans) {
          options.portAllocator.release(id);
          if (!postOrphanProtected.has(id)) {
            cleanupPiAgentDir(options.paths.home, id);
            clearBaseBranchGuard(options.paths.home, id);
          }
        }
        totalRemoved += orphans.length;
      } catch (error) {
        if (!options.signal.aborted && !options.isServerShutdown()) {
          options.logger.machine(`workspace orphan sweep failed: ${messageOf(error)}`);
        }
      }
    }
    return totalRemoved;
  };

  const diskGuard = new WorkspaceDiskGuard({
    measure: options.measureDisk ?? (() => workspaceDiskReading(options.paths.workspacesDir)),
    reclaim: () => reclaimFinishedWorkspaces({ forceOrphanSweep: true }),
    ...(options.diskFloorMb !== undefined ? { floorMb: options.diskFloorMb } : {}),
  });

  return { reclaimFinishedWorkspaces, diskGuard };
}
