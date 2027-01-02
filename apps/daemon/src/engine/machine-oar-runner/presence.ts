import { randomUUID } from 'node:crypto';
import { installManagedRuntime } from '@cairn/oar-runtime';
import type { DesiredHarnessVersions, HarnessRuntime, MachineCapabilities } from '@cairn/shared';
import { collectLegacyHostKeys, probeHostIdentity } from '@cairn/shared/host-identity';
import {
  applyVerifiedHarnessMetadata,
  HarnessReconcileTracker,
  reconcileDesiredHarnesses,
  resolveManagedHarnessBinaryPath,
  type VerifiedHarnessRecord,
} from '../../backend/harness-reconcile.js';
import { openAgentBrowserSessions } from '../../machine/browser/agent-browser-stream.js';
import type { OwnBrowserController } from '../../machine/browser/own-browser-mcp.js';
import { MachineApiError, type MachineClient } from '../../machine/client.js';
import type { DesktopController } from '../../machine/desktop/desktop-stream.js';
import {
  type LanDirectServer,
  startLanDirectServer,
} from '../../machine/desktop/lan-direct-server.js';
import type { DaemonLogger } from '../../machine/log.js';
import type { StatePaths } from '../../machine/state.js';
import type { MachineToolService } from '../../machine/tools/service.js';
import { DAEMON_VERSION } from '../../machine/version.js';
import {
  computeLocalSkillsMcpFingerprint,
  convergeSkillsAndMcp,
  discoverLocalSkillsAndMcp,
} from '../../sync/index.js';
import { createStdioMcpChecker, type StdioMcpChecker } from '../../sync/mcp-checks.js';
import { withRunnerProgram } from '../../sync/mcp-programs.js';
import type { WorkspaceDiskGuard } from '../../workspace/disk.js';
import { measureDiskCleanupGroups } from '../../workspace/disk-cleanup.js';
import type { WorkspaceManager } from '../../workspace/index.js';
import { WorktreeSizeCache } from '../../workspace/worktree-catalog.js';
import {
  type OarPresenceCapabilities,
  withOarPresenceProbeGrace,
} from '../oar/presence-capabilities.js';
import { isRunnerAccountVendor, type RunnerAccountVendor } from '../oar/runner-accounts.js';
import { createRunnerInventoryProbe } from '../oar/runner-inventory-probe.js';
import {
  buildOarRunnerPresenceCapabilities,
  probeComputerName,
  probeOsDistribution,
  probeOsVersion,
} from './capabilities.js';
import { RuntimeInstallProgressTracker } from './install-progress.js';
import { createStartupReadinessGate } from './startup-readiness.js';
import {
  type CachedAccountProber,
  type DispatcherRef,
  messageOf,
  type OarRunnerRelease,
  type OarRunnerSelfUpdateWiring,
  type PendingSyncHealth,
  type PresenceController,
} from './types.js';

export type { PresenceController } from './types.js';

const DEFAULT_PRESENCE_INTERVAL_MS = 30_000;
const DEFAULT_PRESENCE_TIMEOUT_MS = 20_000;
export const DEFAULT_CLEANUP_PROBE_TTL_MS = 10 * 60 * 1000;

export function createPresenceController(options: {
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly release: OarRunnerRelease;
  readonly selfUpdate?: OarRunnerSelfUpdateWiring;
  readonly probeCapabilities: () => Promise<OarPresenceCapabilities>;
  readonly machineTools: MachineToolService;
  readonly desktop: DesktopController;
  readonly ownBrowser?: OwnBrowserController;
  readonly accountProber: CachedAccountProber;
  readonly client: MachineClient;
  readonly machineId: string;
  readonly diskGuard: WorkspaceDiskGuard;
  readonly reclaimOnHeartbeat: () => Promise<number>;
  readonly listCachedProjectIds: () => string[];
  readonly getTranscribeCapability?: () => MachineCapabilities['transcribe'];
  readonly workspaces?: WorkspaceManager;
  readonly activeSessionIds?: ReadonlySet<string>;
  readonly skillsSyncHomeDir?: string | undefined;
  readonly mcpChecker?: StdioMcpChecker | undefined;
  readonly mcpReadinessGraceMs?: number | undefined;
  readonly presenceIntervalMs?: number | undefined;
  readonly presenceTimeoutMs?: number | undefined;
  readonly cleanupProbeTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}): PresenceController {
  const host = probeHostIdentity(options.paths.home);
  const hostKey = host?.hostKey;
  const legacyHostKeys = collectLegacyHostKeys(hostKey, host?.legacyHostKeys ?? []);
  const presenceIntervalMs = options.presenceIntervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS;
  const presenceTimeoutMs = options.presenceTimeoutMs ?? DEFAULT_PRESENCE_TIMEOUT_MS;
  const cleanupProbeTtlMs = options.cleanupProbeTtlMs ?? DEFAULT_CLEANUP_PROBE_TTL_MS;
  const now = options.now ?? Date.now;
  const bootId = randomUUID();
  const computerName = probeComputerName();
  const osDistribution = probeOsDistribution();
  const osVersion = probeOsVersion();
  const mcpChecker = options.mcpChecker ?? createStdioMcpChecker();
  const startupReadiness = createStartupReadinessGate({
    initiallyReady: options.client.syncSkillsAndMcp === undefined,
    ...(options.mcpReadinessGraceMs !== undefined ? { graceMs: options.mcpReadinessGraceMs } : {}),
  });

  let dispatcherRef: DispatcherRef | undefined;
  let lastSyncedRevision: string | null = null;
  let lastLocalFingerprint: string | null = null;
  let desiredMcpCount = 0;
  let lastReportedSyncHealthKey: string | null = null;
  let pendingSyncHealth: PendingSyncHealth | undefined;
  let cachedCleanup: MachineCapabilities['cleanup'] | undefined;
  let cachedCleanupKey: string | undefined;
  let cleanupRefreshInFlight = false;
  let cleanupRefreshGeneration = 0;
  let lastCleanupRefreshAt: number | undefined;
  const cleanupSizeCache = new WorktreeSizeCache(cleanupProbeTtlMs);
  let pendingSyncHealthKey: string | undefined;
  let activeConnectionId: string | undefined;
  let presenceTimer: ReturnType<typeof setInterval> | undefined;
  let inFlightPresence: Promise<void> | undefined;
  let presenceAbortController: AbortController | undefined;
  let presenceQueuedConnectionId: string | undefined;
  let serverShutdown = false;
  let lanDirectServer: LanDirectServer | undefined;
  let lanDirectInit: Promise<LanDirectServer | undefined> | undefined;
  let harnessReconcileInFlight = false;
  let lastDesiredHarnessVersions: DesiredHarnessVersions | undefined;
  let verifiedHarnesses: Partial<Record<HarnessRuntime, VerifiedHarnessRecord>> = {};
  const reportedRuntimeAuth = new Map<string, string>();

  const abortInFlightPresence = (): void => {
    const controller = presenceAbortController;
    presenceAbortController = undefined;
    controller?.abort();
  };

  const presenceRequestSignal = (attemptSignal: AbortSignal): AbortSignal =>
    AbortSignal.any([options.signal, attemptSignal, AbortSignal.timeout(presenceTimeoutMs)]);

  const isAttemptCancelled = (connectionId: string, attemptSignal: AbortSignal): boolean =>
    options.signal.aborted ||
    serverShutdown ||
    attemptSignal.aborted ||
    activeConnectionId !== connectionId;

  const stopPresenceTimer = (): void => {
    if (presenceTimer === undefined) return;
    clearInterval(presenceTimer);
    presenceTimer = undefined;
  };

  const changedRuntimeAuthVendors = (
    runtimes: OarPresenceCapabilities['runtimes'],
  ): RunnerAccountVendor[] => {
    const changed: RunnerAccountVendor[] = [];
    for (const entry of runtimes ?? []) {
      if (!isRunnerAccountVendor(entry.runtime)) continue;
      const previous = reportedRuntimeAuth.get(entry.runtime);
      if (entry.authState === 'unknown') {
        if (previous === undefined) reportedRuntimeAuth.set(entry.runtime, 'unknown');
        continue;
      }
      if (previous !== undefined && previous !== entry.authState) {
        changed.push(entry.runtime);
      }
      reportedRuntimeAuth.set(entry.runtime, entry.authState);
    }
    return changed;
  };

  const ensureLanDirect = async (): Promise<LanDirectServer | undefined> => {
    if (process.env.CAIRN_DISABLE_LAN_DIRECT === '1') return undefined;
    if (lanDirectServer !== undefined) return lanDirectServer;
    lanDirectInit ??= startLanDirectServer({
      onTlsUpdated: () => {
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      },
    })
      .then((srv) => {
        lanDirectServer = srv;
        const adv = srv.advertised();
        if (adv !== undefined) {
          options.logger.machine(
            `lan-direct server ready (${adv.protocol}://${adv.hosts[0]}:${adv.port})`,
          );
        }
        return srv;
      })
      .catch((error: unknown) => {
        options.logger.machine(`lan-direct server unavailable: ${messageOf(error)}`);
        return undefined;
      });
    return await lanDirectInit;
  };

  const installProgress = new RuntimeInstallProgressTracker({
    onChange: () => triggerPresenceIfConnected(),
  });
  const recordRuntimeInstallProgress = (runtime: string, raw: unknown): void =>
    installProgress.recordRaw(runtime, raw);
  const harnessReconcileTracker = new HarnessReconcileTracker();
  const triggerHarnessReconcile = (
    desired: DesiredHarnessVersions | undefined,
    opts?: { readonly force?: boolean },
  ): void => {
    if (desired === undefined || Object.keys(desired).length === 0) return;
    lastDesiredHarnessVersions = desired;
    if (harnessReconcileInFlight) return;
    if (!harnessReconcileTracker.shouldRun(desired, { force: opts?.force === true })) return;
    harnessReconcileInFlight = true;
    void reconcileDesiredHarnesses(desired, {
      resolveBinaryPath: (runtime) => resolveManagedHarnessBinaryPath(options.paths.home, runtime),
      installRuntime: async (runtime) => {
        const outcome = await installManagedRuntime(runtime, {
          installOptions: { onProgress: (p) => recordRuntimeInstallProgress(runtime, p) },
        });
        installProgress.recordOutcome(runtime, outcome.ok, outcome.error);
        return { ok: outcome.ok, ...(outcome.error !== undefined ? { error: outcome.error } : {}) };
      },
      log: (msg) => options.logger.machine(msg),
    })
      .then((res) => {
        harnessReconcileTracker.recordResult(desired, res.failed.length > 0);
        verifiedHarnesses = { ...verifiedHarnesses, ...res.verified };
        const repairedVendors: RunnerAccountVendor[] = [];
        for (const runtime of res.repaired) {
          if (isRunnerAccountVendor(runtime)) repairedVendors.push(runtime);
        }
        if (repairedVendors.length > 0) {
          options.accountProber.markDirty({ vendors: repairedVendors });
        }
        if (res.repaired.length > 0 && activeConnectionId !== undefined) {
          void sendPresence(activeConnectionId);
        }
      })
      .catch((error: unknown) => {
        harnessReconcileTracker.recordResult(desired, true);
        options.logger.machine(`harness reconcile failed: ${messageOf(error)}`);
      })
      .finally(() => {
        harnessReconcileInFlight = false;
      });
  };

  const sendPresence = (connectionId: string): Promise<void> => {
    if (options.signal.aborted || serverShutdown || activeConnectionId !== connectionId) {
      return Promise.resolve();
    }
    if (inFlightPresence !== undefined) {
      presenceQueuedConnectionId = connectionId;
      return Promise.resolve();
    }
    const attemptController = new AbortController();
    presenceAbortController = attemptController;
    const run = runSendPresence(connectionId, attemptController);
    inFlightPresence = run;
    return run;
  };

  const runSendPresence = async (
    connectionId: string,
    attemptController: AbortController,
  ): Promise<void> => {
    try {
      const inventoryProbe = createRunnerInventoryProbe({
        collectCapabilities: async () => {
          const probe = options.probeCapabilities().catch((error: unknown) => {
            options.logger.machine(`runtime probe failed: ${messageOf(error)}`);
            return {};
          });
          return (await withOarPresenceProbeGrace(probe)) ?? {};
        },
        collectAccounts: () =>
          options.accountProber.probe(() => {
            if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
          }),
        onError: (source, error) => {
          options.logger.machine(`${source} probe failed: ${messageOf(error)}`);
        },
      });
      const refreshCleanupInBackground = (): void => {
        const workspaces = options.workspaces;
        if (workspaces === undefined || cleanupRefreshInFlight) return;
        const startedAt = now();
        if (
          lastCleanupRefreshAt !== undefined &&
          startedAt - lastCleanupRefreshAt < cleanupProbeTtlMs
        ) {
          return;
        }
        const generation = cleanupRefreshGeneration;
        cleanupRefreshInFlight = true;
        void (async () => {
          try {
            const localIds = workspaces.listConversationWorkspaces(options.paths.workspacesDir);
            let reclaimableConversationIds: string[] = [];
            if (localIds.length > 0) {
              const res = await options.client.reclaimableWorkspaces(
                options.machineId,
                localIds,
                options.signal,
              );
              reclaimableConversationIds = res.conversationIds;
            }
            const next = await measureDiskCleanupGroups({
              paths: options.paths,
              reclaimableConversationIds,
              activeSessionIds: options.activeSessionIds ?? new Set<string>(),
              sizeCache: cleanupSizeCache,
              now: startedAt,
              signal: options.signal,
            });
            const nextKey = JSON.stringify(next);
            cachedCleanup = next;
            if (nextKey !== cachedCleanupKey) {
              cachedCleanupKey = nextKey;
              if (activeConnectionId !== undefined && !options.signal.aborted && !serverShutdown) {
                void sendPresence(activeConnectionId);
              }
            }
          } catch (error) {
            options.logger.machine(`disk cleanup probe failed: ${messageOf(error)}`);
          } finally {
            if (generation === cleanupRefreshGeneration) {
              lastCleanupRefreshAt = now();
            }
            cleanupRefreshInFlight = false;
          }
        })();
      };
      refreshCleanupInBackground();
      const cleanup = cachedCleanup;
      const [disk, inventory, desktopState, openBrowsers, ownBrowserStatus] = await Promise.all([
        options.diskGuard.check(),
        inventoryProbe.collect(),
        options.desktop.refresh(),
        openAgentBrowserSessions(),
        options.ownBrowser
          ? options.ownBrowser
              .refresh({ authoritative: false, signal: attemptController.signal })
              .catch((error: unknown) => {
                options.logger.machine(`own-browser probe failed: ${messageOf(error)}`);
                return undefined;
              })
          : Promise.resolve(undefined),
      ]);
      const runtimes = inventory.capabilities;
      const reportedAccounts = inventory.accounts;
      const changedAuthVendors = changedRuntimeAuthVendors(runtimes.runtimes);
      if (changedAuthVendors.length > 0) {
        options.accountProber.markDirty({ vendors: changedAuthVendors });
        presenceQueuedConnectionId = connectionId;
      }
      if (desktopState.ready && lanDirectServer === undefined) {
        await ensureLanDirect();
      }
      await dispatcherRef?.flushPendingTerminals?.().catch((error: unknown) => {
        options.logger.machine(`pending terminal status retry failed: ${messageOf(error)}`);
      });
      if (options.signal.aborted || serverShutdown || activeConnectionId !== connectionId) {
        return;
      }
      const held = dispatcherRef?.heldSessions?.() ?? [];
      const baseRuntimes =
        runtimes.runtimes !== undefined
          ? applyVerifiedHarnessMetadata(runtimes.runtimes, verifiedHarnesses)
          : undefined;
      const mergedRuntimes = installProgress.mergeIntoRuntimes(baseRuntimes);
      const enrichedRuntimes: OarPresenceCapabilities =
        mergedRuntimes.length > 0 || runtimes.runtimes !== undefined
          ? { ...runtimes, runtimes: mergedRuntimes }
          : runtimes;
      const presence = await options.client.presence(
        {
          connectionId,
          cliVersion: DAEMON_VERSION,
          capabilities: buildOarRunnerPresenceCapabilities({
            computerName,
            osDistribution,
            osVersion,
            disk,
            ...(cleanup !== undefined ? { cleanup } : {}),
            runtimes: enrichedRuntimes,
            release: options.release,
            machineTools: options.machineTools.list(),
            desktop: (() => {
              const advertised = desktopState.ready ? lanDirectServer?.advertised() : undefined;
              return advertised !== undefined
                ? { ...desktopState, lanDirect: advertised }
                : desktopState;
            })(),
            ...(ownBrowserStatus?.state === 'connected' ? { ownBrowser: true as const } : {}),
            ...(ownBrowserStatus !== undefined ? { ownBrowserStatus } : {}),
            openBrowsers,
            ...(reportedAccounts !== undefined ? { accounts: reportedAccounts } : {}),
            cachedProjectIds: options.listCachedProjectIds(),
            ...(() => {
              const transcribe = options.getTranscribeCapability?.();
              return transcribe !== undefined ? { transcribe } : {};
            })(),
          }),
          ...(hostKey !== undefined ? { hostKey } : {}),
          ...(legacyHostKeys.length > 0 ? { legacyHostKeys } : {}),
          bootId,
          ...(held.length > 0 ? { held } : {}),
          ...(pendingSyncHealth !== undefined ? { syncHealth: pendingSyncHealth } : {}),
        },
        presenceRequestSignal(attemptController.signal),
      );
      if (pendingSyncHealth !== undefined && pendingSyncHealthKey !== undefined) {
        lastReportedSyncHealthKey = pendingSyncHealthKey;
        pendingSyncHealth = undefined;
        pendingSyncHealthKey = undefined;
      }
      const fingerprintOpts =
        options.skillsSyncHomeDir !== undefined ? { homeDir: options.skillsSyncHomeDir } : {};
      const localFingerprint = computeLocalSkillsMcpFingerprint(fingerprintOpts);
      const localChanged =
        lastLocalFingerprint !== null && localFingerprint !== lastLocalFingerprint;
      if (isAttemptCancelled(connectionId, attemptController.signal)) {
        return;
      }
      const mcpReports = mcpChecker.unreported();
      if (
        options.client.syncSkillsAndMcp &&
        (lastSyncedRevision === null ||
          localChanged ||
          mcpReports.length > 0 ||
          (presence.syncRevision !== undefined && presence.syncRevision !== lastSyncedRevision))
      ) {
        try {
          const discovered = await discoverLocalSkillsAndMcp(fingerprintOpts);
          const bundle = await options.client.syncSkillsAndMcp(
            {
              machineId: options.machineId,
              discoveredSkills: discovered.skills,
              discoveredMcpServers: discovered.mcpServers,
              ...(mcpReports.length > 0 ? { availability: mcpReports } : {}),
              globalInstructions: discovered.globalInstructions,
            },
            presenceRequestSignal(attemptController.signal),
          );
          mcpChecker.markReported(mcpReports);
          mcpChecker.update(
            bundle.mcpServers.map((spec) => withRunnerProgram(spec, options.paths.home)),
          );
          desiredMcpCount = bundle.mcpServers.length;
          const converged = await convergeSkillsAndMcp({
            ...fingerprintOpts,
            cairnHomeDir: options.paths.home,
            machineId: options.machineId,
            skills: bundle.skills,
            globalInstructions: bundle.globalInstructions,
          });
          if (converged.warnings.length > 0) {
            options.logger.machine(`skills/mcp sync warnings: ${converged.warnings.join('; ')}`);
          }
          lastSyncedRevision = bundle.syncRevision;
          const nextHealthKey = JSON.stringify([
            converged.syncedSkillsCount,
            desiredMcpCount,
            converged.globalInstructionsStatus,
            converged.warnings,
            converged.brokenSymlinks,
          ]);
          const nextSyncHealth: PendingSyncHealth = {
            syncedAt: Date.now(),
            syncedSkillsCount: converged.syncedSkillsCount,
            syncedMcpCount: desiredMcpCount,
            globalInstructionsStatus: converged.globalInstructionsStatus,
            warnings: converged.warnings,
            brokenSymlinks: converged.brokenSymlinks,
          };
          const needsImmediateFollowup = bundle.globalInstructions?.forceApply === true;
          if (needsImmediateFollowup) {
            const postConverge =
              converged.globalInstructionsStatus === 'synced'
                ? (await discoverLocalSkillsAndMcp(fingerprintOpts)).globalInstructions
                : undefined;
            const followBundle = await options.client.syncSkillsAndMcp(
              {
                machineId: options.machineId,
                ...(postConverge ? { globalInstructions: postConverge } : {}),
                syncHealth: nextSyncHealth,
              },
              presenceRequestSignal(attemptController.signal),
            );
            lastSyncedRevision = followBundle.syncRevision;
            lastReportedSyncHealthKey = nextHealthKey;
            pendingSyncHealth = undefined;
            pendingSyncHealthKey = undefined;
          } else if (lastReportedSyncHealthKey !== nextHealthKey) {
            pendingSyncHealth = nextSyncHealth;
            pendingSyncHealthKey = nextHealthKey;
          }
          lastLocalFingerprint = computeLocalSkillsMcpFingerprint(fingerprintOpts);
          if (!startupReadiness.isReady()) {
            const graceOk = await startupReadiness.waitForGrace(
              mcpChecker.idle(),
              attemptController.signal,
            );
            if (!graceOk || isAttemptCancelled(connectionId, attemptController.signal)) return;
            startupReadiness.markReady();
          }
        } catch (error: unknown) {
          if (isAttemptCancelled(connectionId, attemptController.signal)) {
            return;
          }
          options.logger.machine(`skills/mcp sync failed: ${messageOf(error)}`);
          const syncUnsupported =
            presence.syncRevision === undefined ||
            (error instanceof MachineApiError &&
              (error.status === 404 || error.status === 405 || error.status === 501));
          if (syncUnsupported && !startupReadiness.isReady()) {
            startupReadiness.markReady();
          }
        }
      } else if (lastLocalFingerprint === null) {
        lastLocalFingerprint = localFingerprint;
      }
      if (isAttemptCancelled(connectionId, attemptController.signal)) {
        return;
      }
      const updater = options.selfUpdate?.updater;
      if (startupReadiness.isReady()) updater?.markBooted();
      updater?.recordPresenceResult(true);
      if (presence.update?.targetVersion !== undefined && updater !== undefined) {
        void updater
          .notifyUpdateAvailable(presence.update.targetVersion, {
            ...(presence.update.updatePolicy !== undefined
              ? { updatePolicy: presence.update.updatePolicy }
              : {}),
          })
          .catch((error: unknown) => {
            options.logger.machine(`self-update offer failed: ${messageOf(error)}`);
          });
      }
      if (presence.desiredHarnessVersions !== undefined) {
        triggerHarnessReconcile(presence.desiredHarnessVersions);
      }
      for (const action of presence.actions ?? []) {
        if (action.type === 'close' || action.type === 'accept_terminal') {
          try {
            dispatcherRef?.abort({
              type: 'oar.worker.abort',
              sessionId: action.sessionId,
              runEpoch: action.runEpoch,
            });
          } catch (err) {
            options.logger.machine(`worker abort failed (${action.sessionId}): ${messageOf(err)}`);
          }
        }
      }
    } catch (error) {
      if (!isAttemptCancelled(connectionId, attemptController.signal)) {
        options.selfUpdate?.updater.recordPresenceResult(false);
        options.logger.machine(`presence heartbeat failed: ${messageOf(error)}`);
      }
    } finally {
      if (presenceAbortController === attemptController) {
        presenceAbortController = undefined;
      }
      inFlightPresence = undefined;
      const queuedConnectionId = presenceQueuedConnectionId;
      presenceQueuedConnectionId = undefined;
      if (
        queuedConnectionId !== undefined &&
        !options.signal.aborted &&
        !serverShutdown &&
        activeConnectionId === queuedConnectionId
      ) {
        void sendPresence(queuedConnectionId);
      }
    }
  };

  const triggerPresenceIfConnected = (): void => {
    if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
  };

  const invalidateCleanupCache = (): void => {
    cleanupRefreshGeneration += 1;
    lastCleanupRefreshAt = undefined;
    cleanupSizeCache.prune(new Set());
  };

  const flushPresence = async (): Promise<void> => {
    while (!options.signal.aborted && !serverShutdown && activeConnectionId !== undefined) {
      if (inFlightPresence !== undefined) {
        await inFlightPresence.catch(() => {});
        continue;
      }
      await sendPresence(activeConnectionId).catch(() => {});
      if (inFlightPresence === undefined) break;
    }
  };

  const handleHello = (connectionId: string): void => {
    activeConnectionId = connectionId;
    abortInFlightPresence();
    stopPresenceTimer();
    void sendPresence(connectionId);
    presenceTimer = setInterval(() => {
      void sendPresence(connectionId);
      void options.reclaimOnHeartbeat();
    }, presenceIntervalMs);
    presenceTimer.unref?.();
  };

  const handleDisconnected = (): void => {
    stopPresenceTimer();
  };

  const handleShutdown = (): void => {
    serverShutdown = true;
    activeConnectionId = undefined;
    stopPresenceTimer();
    options.logger.machine(
      'the server told this Runner to stop: it was removed, revoked or enrolled again, or another process connected with the same credentials',
    );
  };

  const handleRuntimeReconcile = (desired?: DesiredHarnessVersions): void => {
    triggerHarnessReconcile(desired ?? lastDesiredHarnessVersions, { force: true });
    triggerPresenceIfConnected();
  };

  return {
    sendPresence,
    triggerPresenceIfConnected,
    invalidateCleanupCache,
    flushPresence,
    stopPresenceTimer,
    abortInFlightPresence,
    handleHello,
    handleDisconnected,
    handleShutdown,
    handleRuntimeReconcile,
    recordRuntimeInstallProgress,
    getActiveConnectionId: () => activeConnectionId,
    clearActiveConnectionId: () => {
      const prev = serverShutdown ? undefined : activeConnectionId;
      activeConnectionId = undefined;
      return prev;
    },
    isServerShutdown: () => serverShutdown,
    setDispatcher: (dispatcher) => {
      dispatcherRef = dispatcher;
    },
    isReadyForDispatch: startupReadiness.isReady,
    waitUntilReady: startupReadiness.waitUntilReady,
    getLanDirectServer: () => lanDirectServer,
    closeLanDirect: async () => {
      if (lanDirectServer !== undefined) await lanDirectServer.close().catch(() => {});
    },
  };
}
