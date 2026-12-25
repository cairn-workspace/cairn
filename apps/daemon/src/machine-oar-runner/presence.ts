import { randomUUID } from 'node:crypto';
import { installManagedRuntime } from '@cairn/oar-runtime';
import type { DesiredHarnessVersions, HarnessRuntime, MachineCapabilities } from '@cairn/shared';
import { collectLegacyHostKeys, probeHostIdentity } from '@cairn/shared/host-identity';
import {
  applyVerifiedHarnessMetadata,
  reconcileDesiredHarnesses,
  resolveManagedHarnessBinaryPath,
  type VerifiedHarnessRecord,
} from '../backend/harness-reconcile.js';
import { openAgentBrowserSessions } from '../browser/agent-browser-stream.js';
import type { DesktopController } from '../desktop/desktop-stream.js';
import { type LanDirectServer, startLanDirectServer } from '../desktop/lan-direct-server.js';
import type { DaemonLogger } from '../log.js';
import type { MachineClient } from '../machine-client.js';
import type { MachineToolService } from '../machine-tools/service.js';
import { createStdioMcpChecker, type StdioMcpChecker } from '../mcp-checks.js';
import { withRunnerProgram } from '../mcp-programs.js';
import {
  type OarPresenceCapabilities,
  withOarPresenceProbeGrace,
} from '../runtime/oar/presence-capabilities.js';
import {
  cleanBrokenSymlinks,
  computeLocalSkillsMcpFingerprint,
  convergeSkillsAndMcp,
  discoverLocalSkillsAndMcp,
} from '../skills-mcp-sync.js';
import type { StatePaths } from '../state.js';
import { DAEMON_VERSION } from '../version.js';
import { measureDiskCleanupGroups } from '../workspace/disk-cleanup.js';
import type { WorkspaceManager } from '../workspace.js';
import type { WorkspaceDiskGuard } from '../workspace-disk.js';
import {
  buildOarRunnerPresenceCapabilities,
  probeComputerName,
  probeOsDistribution,
  probeOsVersion,
} from './capabilities.js';
import { RuntimeInstallProgressTracker } from './install-progress.js';
import {
  type CachedAccountProber,
  type DispatcherRef,
  messageOf,
  type OarRunnerRelease,
  type OarRunnerSelfUpdateWiring,
  type PendingSyncHealth,
  type SyncHealthSummary,
} from './types.js';

const DEFAULT_PRESENCE_INTERVAL_MS = 30_000;
const DEFAULT_PRESENCE_TIMEOUT_MS = 20_000;

export interface PresenceController {
  readonly sendPresence: (connectionId: string) => Promise<void>;
  readonly triggerPresenceIfConnected: () => void;
  readonly stopPresenceTimer: () => void;
  readonly abortInFlightPresence: () => void;
  readonly handleHello: (connectionId: string) => void;
  readonly handleDisconnected: () => void;
  readonly handleShutdown: () => void;
  readonly handleRuntimeReconcile: (desired?: DesiredHarnessVersions) => void;
  readonly handleCleanBrokenSymlinks: () => Promise<void>;
  readonly recordRuntimeInstallProgress: (runtime: string, raw: unknown) => void;
  readonly getActiveConnectionId: () => string | undefined;
  readonly clearActiveConnectionId: () => string | undefined;
  readonly isServerShutdown: () => boolean;
  readonly setDispatcher: (dispatcher: DispatcherRef) => void;
  readonly getLanDirectServer: () => LanDirectServer | undefined;
  readonly closeLanDirect: () => Promise<void>;
}

export function createPresenceController(options: {
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly release: OarRunnerRelease;
  readonly selfUpdate?: OarRunnerSelfUpdateWiring;
  readonly probeCapabilities: () => Promise<OarPresenceCapabilities>;
  readonly machineTools: MachineToolService;
  readonly desktop: DesktopController;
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
  readonly presenceIntervalMs?: number | undefined;
  readonly presenceTimeoutMs?: number | undefined;
}): PresenceController {
  const host = probeHostIdentity(options.paths.home);
  const hostKey = host?.hostKey;
  const legacyHostKeys = collectLegacyHostKeys(hostKey, host?.legacyHostKeys ?? []);
  const presenceIntervalMs = options.presenceIntervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS;
  const presenceTimeoutMs = options.presenceTimeoutMs ?? DEFAULT_PRESENCE_TIMEOUT_MS;
  const bootId = randomUUID();
  const computerName = probeComputerName();
  const osDistribution = probeOsDistribution();
  const osVersion = probeOsVersion();
  const mcpChecker = options.mcpChecker ?? createStdioMcpChecker();

  let dispatcherRef: DispatcherRef | undefined;
  let lastSyncedRevision: string | null = null;
  let lastLocalFingerprint: string | null = null;
  let desiredMcpCount = 0;
  let lastSyncHealthSummary: SyncHealthSummary = {
    syncedSkillsCount: 0,
    syncedMcpCount: 0,
    globalInstructionsStatus: 'none',
    warnings: [],
  };
  let lastReportedSyncHealthKey: string | null = null;
  let pendingSyncHealth: PendingSyncHealth | undefined;
  let cachedCleanup: MachineCapabilities['cleanup'] | undefined;
  let cachedCleanupKey: string | undefined;
  let cleanupRefreshInFlight = false;
  let pendingSyncHealthKey: string | undefined;
  let activeConnectionId: string | undefined;
  let presenceTimer: ReturnType<typeof setInterval> | undefined;
  let presenceInFlight = false;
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

  const stopPresenceTimer = (): void => {
    if (presenceTimer === undefined) return;
    clearInterval(presenceTimer);
    presenceTimer = undefined;
  };

  const runtimeSignInChanged = (runtimes: OarPresenceCapabilities['runtimes']): boolean => {
    let changed = false;
    for (const entry of runtimes ?? []) {
      const previous = reportedRuntimeAuth.get(entry.runtime);
      if (previous !== undefined && previous !== entry.authState) changed = true;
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
  const triggerHarnessReconcile = (desired: DesiredHarnessVersions | undefined): void => {
    if (desired === undefined || Object.keys(desired).length === 0) return;
    lastDesiredHarnessVersions = desired;
    if (harnessReconcileInFlight) return;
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
        verifiedHarnesses = { ...verifiedHarnesses, ...res.verified };
        if (res.repaired.length > 0) options.accountProber.markDirty();
        if (res.repaired.length > 0 && activeConnectionId !== undefined) {
          void sendPresence(activeConnectionId);
        }
      })
      .catch((error: unknown) => {
        options.logger.machine(`harness reconcile failed: ${messageOf(error)}`);
      })
      .finally(() => {
        harnessReconcileInFlight = false;
      });
  };

  const sendPresence = async (connectionId: string): Promise<void> => {
    if (options.signal.aborted || serverShutdown || activeConnectionId !== connectionId) {
      return;
    }
    if (presenceInFlight) {
      presenceQueuedConnectionId = connectionId;
      return;
    }
    presenceInFlight = true;
    const attemptController = new AbortController();
    presenceAbortController = attemptController;
    try {
      const probeRuntimes = async (): Promise<OarPresenceCapabilities> => {
        try {
          const probe = options.probeCapabilities().catch((error: unknown) => {
            options.logger.machine(`runtime probe failed: ${messageOf(error)}`);
            return {};
          });
          return (await withOarPresenceProbeGrace(probe)) ?? {};
        } catch (error) {
          options.logger.machine(`runtime probe failed: ${messageOf(error)}`);
          return {};
        }
      };
      const probeAccounts = (): Promise<MachineCapabilities['accounts']> =>
        options.accountProber.probe(() => {
          if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
        });
      const refreshCleanupInBackground = (): void => {
        const workspaces = options.workspaces;
        if (workspaces === undefined || cleanupRefreshInFlight) return;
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
            cleanupRefreshInFlight = false;
          }
        })();
      };
      refreshCleanupInBackground();
      const cleanup = cachedCleanup;
      const [disk, runtimes, desktopState, reportedAccounts, openBrowsers] = await Promise.all([
        options.diskGuard.check(),
        probeRuntimes(),
        options.desktop.refresh(),
        probeAccounts(),
        openAgentBrowserSessions(),
      ]);
      if (runtimeSignInChanged(runtimes.runtimes)) {
        options.accountProber.markDirty();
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
          lastSyncHealthSummary = {
            syncedSkillsCount: converged.syncedSkillsCount,
            syncedMcpCount: desiredMcpCount,
            globalInstructionsStatus: converged.globalInstructionsStatus,
            warnings: converged.warnings,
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
        } catch (error: unknown) {
          options.logger.machine(`skills/mcp sync failed: ${messageOf(error)}`);
        }
      } else if (lastLocalFingerprint === null) {
        lastLocalFingerprint = localFingerprint;
      }
      const updater = options.selfUpdate?.updater;
      updater?.markBooted();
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
            options.logger.machine(
              `worker abort failed (${action.sessionId}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    } catch (error) {
      if (
        !options.signal.aborted &&
        !serverShutdown &&
        !attemptController.signal.aborted &&
        activeConnectionId === connectionId
      ) {
        options.selfUpdate?.updater.recordPresenceResult(false);
        options.logger.machine(`presence heartbeat failed: ${messageOf(error)}`);
      }
    } finally {
      if (presenceAbortController === attemptController) {
        presenceAbortController = undefined;
      }
      presenceInFlight = false;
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
    triggerHarnessReconcile(desired ?? lastDesiredHarnessVersions);
    triggerPresenceIfConnected();
  };

  const handleCleanBrokenSymlinks = async (): Promise<void> => {
    const fingerprintOpts =
      options.skillsSyncHomeDir !== undefined ? { homeDir: options.skillsSyncHomeDir } : {};
    try {
      const cleaned = cleanBrokenSymlinks(fingerprintOpts);
      options.logger.machine(
        `cleaned ${cleaned.removed.length} broken symlinks (remaining: ${cleaned.remaining.length})`,
      );
      const cleanedHealth: PendingSyncHealth = {
        syncedAt: Date.now(),
        syncedSkillsCount: lastSyncHealthSummary.syncedSkillsCount,
        syncedMcpCount: lastSyncHealthSummary.syncedMcpCount,
        globalInstructionsStatus: lastSyncHealthSummary.globalInstructionsStatus,
        warnings: lastSyncHealthSummary.warnings,
        brokenSymlinks: cleaned.remaining,
      };
      pendingSyncHealth = cleanedHealth;
      pendingSyncHealthKey = JSON.stringify([
        cleanedHealth.syncedSkillsCount,
        cleanedHealth.syncedMcpCount,
        cleanedHealth.globalInstructionsStatus,
        cleanedHealth.warnings,
        cleanedHealth.brokenSymlinks,
      ]);
      lastLocalFingerprint = null;
    } catch (error: unknown) {
      options.logger.machine(`clean broken symlinks failed: ${messageOf(error)}`);
    } finally {
      triggerPresenceIfConnected();
    }
  };

  return {
    sendPresence,
    triggerPresenceIfConnected,
    stopPresenceTimer,
    abortInFlightPresence,
    handleHello,
    handleDisconnected,
    handleShutdown,
    handleRuntimeReconcile,
    handleCleanBrokenSymlinks,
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
    getLanDirectServer: () => lanDirectServer,
    closeLanDirect: async () => {
      if (lanDirectServer !== undefined) await lanDirectServer.close().catch(() => {});
    },
  };
}
