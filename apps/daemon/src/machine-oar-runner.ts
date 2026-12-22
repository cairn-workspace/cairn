import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cpus, hostname, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import type { FailureClass } from '@botiverse/oar';
import {
  installManagedRuntime,
  loadRepoInstructionBackfillPrompt,
  type OarStreamRecordPart,
} from '@cairn/oar-runtime';
import { acpConfigPath, removeAcpAgent, upsertAcpAgent } from '@cairn/oar-runtime/acp';
import {
  archOf,
  type BoundGitCredentials,
  type DesiredHarnessVersions,
  DOUBAO_ACP_AGENT_ID,
  gitReceiptStreamPayload,
  type HarnessRuntime,
  type MachineCapabilities,
  type MachineModelCheckResult,
  type MachineWorkspaceDisk,
  machineCapabilitiesSchema,
  normalizeManagedUpdateRuntime,
  type OarWorkerShipSpec,
  osPlatformOf,
  RUNNER_PROTOCOL_VERSION,
  type RunnerAccountChangeResult,
  type RunnerAutoUpdateReport,
  sleep,
} from '@cairn/shared';
import { agentBrowserScopeOfScreen } from '@cairn/shared/agent-browser-session';
import { collectLegacyHostKeys, probeHostIdentity } from '@cairn/shared/host-identity';
import { ensureDeviceKey } from '@cairn/shared/runner-credential';
import { WebSocket } from 'undici';
import { createAgentBrowserManaged, createChromeManaged } from './backend/agent-browser-managed.js';
import {
  applyVerifiedHarnessMetadata,
  reconcileDesiredHarnesses,
  resolveManagedHarnessBinaryPath,
  type VerifiedHarnessRecord,
} from './backend/harness-reconcile.js';
import {
  baseBranchGuardEnv,
  baseGuardGitProblem,
  clearBaseBranchGuard,
  grantShipTurn,
  installBaseBranchGuardHooks,
  protectBaseBranch,
  revokeShipTurn,
} from './base-branch-guard.js';
import { type AgentBrowserInstall, runAgentBrowserAction } from './browser/agent-browser.js';
import {
  connectAgentBrowserScreen,
  openAgentBrowserSessions,
} from './browser/agent-browser-stream.js';
import type { DaemonConfig } from './config.js';
import {
  createDesktopController,
  type DesktopController,
  writeSystemClipboard,
} from './desktop/desktop-stream.js';
import { type LanDirectServer, startLanDirectServer } from './desktop/lan-direct-server.js';
import { parseOsRelease } from './desktop/linux-desktop-install.js';
import { commitEnv, runGit } from './git.js';
import type { DaemonLogger } from './log.js';
import { MachineApiError, MachineClient } from './machine-client.js';
import { RunnerCredential } from './machine-credential.js';
import { enrollThroughBrowser, RetryableEnrollmentError } from './machine-enroll.js';
import type { MachineToolService } from './machine-tools/service.js';
import { createStdioMcpChecker, type StdioMcpChecker } from './mcp-checks.js';
import { withRunnerProgram } from './mcp-programs.js';
import { probeAvailableMemoryMb } from './memory-probe.js';
import {
  formatOarGithubPrepareError,
  type OarSessionGitCredential,
  openOarSessionGitCredential,
} from './oar-git-credential.js';
import {
  type ActiveWorkspaceShipContext,
  appendAtNextOarSeq,
  isWorktreeClean,
  LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
  listRemoteHeadRefs,
  repoMissingGitReceipt,
  workspaceGitReceipt,
} from './oar-git-receipt.js';
import { cleanupPiAgentDir, type FetchOarWorkerCredential } from './oar-runtime-env.js';
import { PtySessionManager } from './pty/pty-session-manager.js';
import { createAccountSyncAgent } from './runtime/oar/account-sync-agent.js';
import { startClaudeSetupToken } from './runtime/oar/claude-setup-token.js';
import { checkModelOnce } from './runtime/oar/model-check.js';
import {
  type OarPresenceCapabilities,
  withOarPresenceProbeGrace,
} from './runtime/oar/presence-capabilities.js';
import {
  AccountStillSignedInError,
  isRunnerAccountVendor,
  RunnerAccountsManager,
  type RunnerAccountVendor,
} from './runtime/oar/runner-accounts.js';
import type { createAgySessionlessOperations } from './runtime/oar/sessionless.js';
import {
  type OarWorkerAdapterOptions,
  type OarWorkerRunInput,
  runOarWorkerSession,
} from './runtime/oar/worker-adapter.js';
import {
  type OarWorkerMachineStreamHandle,
  type OarWorkerMachineStreamOptions,
  startOarWorkerMachineStream,
} from './runtime/oar/worker-stream.js';
import type { RunnerSelfUpdater } from './self-update.js';
import {
  cleanBrokenSymlinks,
  computeLocalSkillsMcpFingerprint,
  convergeSkillsAndMcp,
  discoverLocalSkillsAndMcp,
} from './skills-mcp-sync.js';
import { loadMachineJson, type StatePaths, saveMachineJson } from './state.js';
import { createTaskSleepPrevention } from './task-sleep-prevention.js';
import {
  type OutsideUsageReportsOptions,
  startOutsideUsageReports,
} from './usage/outside-usage-reports.js';
import { DAEMON_VERSION } from './version.js';
import { DEFAULT_ORPHAN_SWEEP_TTL_MS, WorkspaceManager } from './workspace.js';
import {
  WorkspaceDiskGuard,
  type WorkspaceDiskReading,
  workspaceDiskReading,
} from './workspace-disk.js';
import { createWorkspaceFileService, type WorkspaceFileService } from './workspace-file-read.js';
import { WorkspacePortAllocator, worktreePortEnv } from './workspace-port-allocator.js';
import { testMergeWorkspace } from './workspace-test-merge.js';

const ENROLL_BACKOFF_CAP_MS = 60_000;
const ENROLL_BACKOFF_BASE_MS = 1_000;
const DEFAULT_PRESENCE_INTERVAL_MS = 30_000;
const DEFAULT_PRESENCE_TIMEOUT_MS = 20_000;
const OFFLINE_REPORT_TIMEOUT_MS = 2_000;

export const MERGE_STEP_NOTE =
  'Merging into the base branch happens only in the merge step the owner starts (合并/交付). In this turn, commit and push only your task branch; Cairn refuses any update to the base branch. When your work is done, say the change is ready to merge.';

export const SCRATCH_NO_REPO_WORKER_NOTE =
  'This workspace is a scratch folder with no attached project git repository (.cairn-scratch-session); no usable repository is attached to this workspace by default.';

type MachineJson = NonNullable<ReturnType<typeof loadMachineJson>>;

/** What this runner build says about itself on every presence. */
export interface OarRunnerRelease {
  /** The stamped release version; development builds have none and omit it. */
  readonly version: string | null;
  /** Read on every presence, so self-update progress reaches the server. */
  readonly autoUpdate: () => RunnerAutoUpdateReport;
}

export interface OarRunnerSelfUpdateControls {
  readonly isIdle: () => boolean;
  readonly pauseClaims: () => void;
  readonly resumeClaims: () => void;
  readonly exitForSwap: (code: number) => void;
  readonly onStateChange: () => void;
}

export interface OarRunnerSelfUpdateWiring {
  readonly updater: RunnerSelfUpdater;
  wireControls(control: OarRunnerSelfUpdateControls): void;
}

export interface OarMachineRunnerOptions {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly release: OarRunnerRelease;
  /** Foreground self-update wiring; absence keeps presence/reporting custom for tests. */
  readonly selfUpdate?: OarRunnerSelfUpdateWiring;
  /** Installed agent runtimes (antigravity, codex, devin) and their logins. */
  readonly probeCapabilities: () => Promise<OarPresenceCapabilities>;
  readonly machineTools: MachineToolService;
  readonly desktop?: DesktopController;
  readonly bindDesktopStateChange?: (onChange: () => void) => void;
  readonly accounts?: RunnerAccountsManager;
  readonly fetchCredential?: FetchOarWorkerCredential;
  readonly fetchImpl?: typeof fetch;
  readonly presenceIntervalMs?: number;
  readonly presenceTimeoutMs?: number;
  readonly skillsSyncHomeDir?: string;
  readonly scanOutsideUsage?: OutsideUsageReportsOptions['scan'];
  readonly mcpChecker?: StdioMcpChecker;
  readonly diskFloorMb?: number;
  readonly measureDisk?: () => WorkspaceDiskReading | null;
  readonly portAllocator?: WorkspacePortAllocator;
  readonly agyOps?: ReturnType<typeof createAgySessionlessOperations>;
  readonly worker?: Pick<
    OarWorkerMachineStreamOptions,
    'runSession' | 'adapter' | 'sleep' | 'initialBackoffMs' | 'maxBackoffMs'
  >;
  readonly keepAwake?: {
    readonly platform?: NodeJS.Platform;
    readonly pid?: number;
    readonly spawn?: import('./task-sleep-prevention.js').CaffeinateSpawn;
  };
}

export interface OarMachineRunnerHandle {
  readonly machineId: string;
  readonly stream: OarWorkerMachineStreamHandle;
  readonly done: Promise<void>;
  /** Set when the self-updater initiated this shutdown; null for every other stop. */
  readonly selfUpdateExitCode: number | null;
  dispose(): Promise<void>;
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : String(error);
}

export interface CachedAccountProber {
  readonly probe: (onLateResolve?: () => void) => Promise<MachineCapabilities['accounts']>;
  readonly markDirty: () => void;
}

const ACCOUNT_REFRESH_MS = 10 * 60_000;
const ACCOUNT_RESET_SETTLE_MS = 30_000;

export function nextAccountRefreshAt(
  accounts: MachineCapabilities['accounts'] | undefined,
  now: number,
  refreshMs: number = ACCOUNT_REFRESH_MS,
): number {
  let next = now + refreshMs;
  const consider = (at: number | undefined): void => {
    if (typeof at === 'number' && at > now) next = Math.min(next, at + ACCOUNT_RESET_SETTLE_MS);
  };
  for (const vendor of Object.values(accounts ?? {})) {
    for (const entry of vendor?.accounts ?? []) {
      consider(entry.limitedUntil);
      consider(entry.cooldownUntil);
      for (const hold of Object.values(entry.groupHolds ?? {})) {
        consider(hold?.limitedUntil);
        consider(hold?.cooldownUntil);
      }
      for (const window of entry.usage?.windows ?? []) {
        if (window.usedPercent >= 100 && window.resetsAt !== undefined) {
          consider(Date.parse(window.resetsAt));
        }
      }
    }
  }
  return next;
}

export function createCachedAccountProber(options: {
  readonly snapshot: () => Promise<MachineCapabilities['accounts']>;
  readonly onError?: (error: unknown) => void;
  readonly withGrace?: <T>(promise: Promise<T>) => Promise<T | undefined>;
  readonly now?: () => number;
  readonly refreshMs?: number;
}): CachedAccountProber {
  const withGrace = options.withGrace ?? withOarPresenceProbeGrace;
  const now = options.now ?? Date.now;
  let cachedAccounts: MachineCapabilities['accounts'] | undefined;
  let accountsProbeInFlight: Promise<MachineCapabilities['accounts']> | undefined;
  let accountsSnapshotCompleted = false;
  let accountsDirty = true;
  let refreshDueAt = Number.POSITIVE_INFINITY;
  let changes = 0;
  let cachedAtChange = -1;
  const unchangedSinceCached = () => (cachedAtChange === changes ? cachedAccounts : undefined);

  return {
    markDirty() {
      accountsDirty = true;
      changes += 1;
    },
    async probe(onLateResolve?: () => void): Promise<MachineCapabilities['accounts']> {
      if (now() >= refreshDueAt) accountsDirty = true;
      if (accountsSnapshotCompleted && !accountsDirty && accountsProbeInFlight === undefined) {
        return unchangedSinceCached();
      }
      if (accountsProbeInFlight === undefined) {
        accountsDirty = false;
        const changeAtStart = changes;
        let timedOut = false;
        const started = options.snapshot().then(
          (snap) => {
            accountsProbeInFlight = undefined;
            cachedAccounts = snap;
            cachedAtChange = changeAtStart;
            accountsSnapshotCompleted = true;
            refreshDueAt = nextAccountRefreshAt(snap, now(), options.refreshMs);
            if (timedOut || changeAtStart !== changes) onLateResolve?.();
            return unchangedSinceCached();
          },
          (error: unknown) => {
            accountsProbeInFlight = undefined;
            options.onError?.(error);
            accountsSnapshotCompleted = true;
            refreshDueAt = now() + (options.refreshMs ?? ACCOUNT_REFRESH_MS);
            return unchangedSinceCached();
          },
        );
        accountsProbeInFlight = started;
        const withinGrace = await withGrace(started);
        if (withinGrace !== undefined) return withinGrace;
        timedOut = true;
        return unchangedSinceCached();
      }
      return (await withGrace(accountsProbeInFlight)) ?? unchangedSinceCached();
    },
  };
}

export function probeComputerName(
  platform: string = process.platform,
  readComputerName: () => string = () =>
    execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2_000 }),
): string | undefined {
  if (platform !== 'darwin') return undefined;
  try {
    return machineCapabilitiesSchema.shape.computerName.safeParse(readComputerName()).data;
  } catch {
    return undefined;
  }
}

const OS_DISTRIBUTION_PATTERN = /^[a-z0-9._-]+$/;

export function probeOsDistribution(
  platform: string = process.platform,
  readRelease: () => string = () => readFileSync('/etc/os-release', 'utf8'),
): string | undefined {
  if (platform !== 'linux') return undefined;
  try {
    const id = parseOsRelease(readRelease()).id.trim().toLowerCase();
    return id.length >= 1 && id.length <= 64 && OS_DISTRIBUTION_PATTERN.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export function buildOarRunnerPresenceCapabilities(
  input: {
    readonly computerName?: string | undefined;
    readonly osDistribution?: string | undefined;
    readonly disk: MachineWorkspaceDisk;
    readonly runtimes: OarPresenceCapabilities;
    readonly release: OarRunnerRelease;
    readonly machineTools: MachineCapabilities['machineTools'];
    readonly desktop: MachineCapabilities['desktop'];
    readonly openBrowsers?: MachineCapabilities['openBrowsers'];
    readonly accounts?: MachineCapabilities['accounts'];
    readonly cachedProjectIds?: MachineCapabilities['cachedProjectIds'];
  },
  env: {
    readonly platform?: string;
    readonly arch?: string;
    readonly host?: string;
    readonly cpuCores?: number;
    readonly memoryTotalMb?: number;
    readonly memoryAvailableMb?: number;
    readonly loadAvg1?: number;
  } = {},
): MachineCapabilities {
  const osPlatform = osPlatformOf(env.platform ?? process.platform);
  return {
    mcpServers: [],
    osPlatform,
    ...(input.osDistribution !== undefined ? { osDistribution: input.osDistribution } : {}),
    arch: archOf(env.arch ?? process.arch),
    hostname: env.host ?? hostname(),
    ...(input.computerName !== undefined ? { computerName: input.computerName } : {}),
    hardware: {
      cpuCores: Math.max(1, env.cpuCores ?? cpus().length),
      memoryTotalMb: Math.max(0, env.memoryTotalMb ?? Math.round(totalmem() / (1024 * 1024))),
      memoryAvailableMb: Math.max(0, env.memoryAvailableMb ?? probeAvailableMemoryMb()),
      loadAvg1: Math.max(0, env.loadAvg1 ?? loadavg()[0] ?? 0),
      diskFreeMb: input.disk.freeMb,
    },
    ...input.runtimes,
    skills: input.runtimes.skills ?? [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    ...(input.release.version !== null ? { runnerReleaseVersion: input.release.version } : {}),
    runnerAutoUpdate: input.release.autoUpdate(),
    workspaceDisk: input.disk,
    ...(input.machineTools !== undefined ? { machineTools: input.machineTools } : {}),
    ...(input.desktop !== undefined ? { desktop: input.desktop } : {}),
    ...(input.openBrowsers !== undefined ? { openBrowsers: input.openBrowsers } : {}),
    ...(input.accounts !== undefined ? { accounts: input.accounts } : {}),
    ...(input.cachedProjectIds !== undefined ? { cachedProjectIds: input.cachedProjectIds } : {}),
  };
}

async function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await Promise.race([
    sleep(ms),
    new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    }),
  ]);
}

function retryableEnrollmentFailure(error: unknown): { signature: string; message: string } | null {
  if (error instanceof RetryableEnrollmentError) {
    return { signature: `local:${error.message}`, message: error.message };
  }
  if (error instanceof MachineApiError) {
    if (![401, 403, 409, 429].includes(error.status) && error.status < 500) return null;
    return {
      signature: `api:${error.status}:${error.body}`,
      message: `enrollment refused or unavailable (${error.status})`,
    };
  }
  if (error instanceof TypeError && error.message === 'fetch failed') {
    return {
      signature: 'network:fetch failed',
      message: 'enrollment unreachable: fetch failed',
    };
  }
  return null;
}

async function retryEnrollment<T>(
  enroll: () => Promise<T>,
  options: {
    readonly log: (line: string) => void;
    readonly signal: AbortSignal;
  },
): Promise<T> {
  let backoff = ENROLL_BACKOFF_BASE_MS;
  let lastSignature: string | undefined;
  for (;;) {
    try {
      return await enroll();
    } catch (error) {
      if (options.signal.aborted) throw new Error('runner stopped during enrollment');
      const failure = retryableEnrollmentFailure(error);
      if (failure === null) throw error;
      if (failure.signature !== lastSignature) {
        options.log(`${failure.message}; retrying until it is accepted`);
        lastSignature = failure.signature;
      }
      await interruptibleSleep(backoff, options.signal);
      backoff = Math.min(backoff * 2, ENROLL_BACKOFF_CAP_MS);
    }
  }
}

async function enrollMachineIfNeeded(options: {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly client: MachineClient;
}): Promise<MachineJson> {
  const existing = loadMachineJson(options.paths);
  if (existing !== null) return existing;
  const host = probeHostIdentity(options.paths.home);
  const hostKey = host?.hostKey;
  const legacyHostKeys = collectLegacyHostKeys(hostKey, host?.legacyHostKeys ?? []);
  const retry = {
    log: (line: string) => options.logger.machine(line),
    signal: options.signal,
  };
  if (options.config.apiKey !== undefined && options.config.teamId !== undefined) {
    const apiKey = options.config.apiKey;
    const teamId = options.config.teamId;
    const enrolled = await retryEnrollment(async () => {
      const proof = await options.client.deviceProof?.(ensureDeviceKey(options.paths.home));
      return options.client.enroll({
        apiKey,
        teamId,
        name: options.config.name,
        cliVersion: DAEMON_VERSION,
        ...(proof ?? {}),
        ...(hostKey !== undefined ? { hostKey } : {}),
        ...(legacyHostKeys.length > 0 ? { legacyHostKeys } : {}),
      });
    }, retry);
    const machineJson: MachineJson = {
      machineId: enrolled.machineId,
      token: enrolled.token,
      teamId: enrolled.teamId,
      serverUrl: enrolled.serverUrl,
      ...(hostKey !== undefined ? { hostKey } : {}),
    };
    saveMachineJson(options.paths, machineJson);
    options.logger.raw(`Enrolled in team ${machineJson.teamId} (machine ${machineJson.machineId})`);
    return machineJson;
  }
  if (options.config.apiKey !== undefined) {
    options.logger.machine(
      'the API key is not used without --team <id>; approve this computer in the browser instead',
    );
  }
  const enrolled = await retryEnrollment(
    () =>
      enrollThroughBrowser(
        options.client,
        options.paths,
        options.config.serverUrl,
        options.config.name,
        {
          now: () => Date.now(),
          sleep: (ms) => interruptibleSleep(ms, options.signal),
          log: (line) => options.logger.raw(line),
          stop: options.signal,
        },
        hostKey,
        legacyHostKeys,
      ),
    retry,
  );
  const machineJson: MachineJson = {
    machineId: enrolled.machineId,
    token: enrolled.token,
    teamId: enrolled.teamId,
    serverUrl: enrolled.serverUrl,
    ...(hostKey !== undefined ? { hostKey } : {}),
  };
  options.logger.raw(`Enrolled in team ${machineJson.teamId} (machine ${machineJson.machineId})`);
  return machineJson;
}

async function authenticatedMachineClient(options: {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly machineId: string;
  readonly serverUrl: string;
  readonly authHeader: () => string;
  readonly client: MachineClient;
  readonly stop: () => void;
}> {
  const credential = new RunnerCredential({
    paths: options.paths,
    fetchImpl: options.fetchImpl ?? fetch,
    log: (line) => options.logger.machine(line),
  });
  const client = new MachineClient({
    serverUrl: options.config.serverUrl,
    getToken: () => credential.bearer(),
    fetchImpl: credential.fetch,
    onUnauthorized: () => credential.refresh(),
  });
  const machineJson = await credential.start(await enrollMachineIfNeeded({ ...options, client }));
  return {
    machineId: machineJson.machineId,
    serverUrl: machineJson.serverUrl,
    authHeader: () => credential.authorization(),
    client,
    stop: () => credential.stop(),
  };
}

export async function connectOarMachineRunner(
  options: OarMachineRunnerOptions,
): Promise<OarMachineRunnerHandle> {
  const authenticated = await authenticatedMachineClient(options);
  const host = probeHostIdentity(options.paths.home);
  const hostKey = host?.hostKey;
  const legacyHostKeys = collectLegacyHostKeys(hostKey, host?.legacyHostKeys ?? []);
  const presenceIntervalMs = options.presenceIntervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS;
  const presenceTimeoutMs = options.presenceTimeoutMs ?? DEFAULT_PRESENCE_TIMEOUT_MS;
  const bootId = randomUUID();
  const computerName = probeComputerName();
  const osDistribution = probeOsDistribution();
  type DispatcherRef = {
    abort: (ev: { type: 'oar.worker.abort'; sessionId: string; runEpoch: number }) => void;
    heldSessions?: () => Array<{
      sessionId: string;
      runEpoch: number;
      phase: string;
      terminal?: boolean;
    }>;
    flushPendingTerminals?: () => Promise<void>;
  };
  const streamHandleRef: { dispatcher?: DispatcherRef } = {};
  let dispatcherRef: DispatcherRef | undefined;
  let lastSyncedRevision: string | null = null;
  let lastLocalFingerprint: string | null = null;
  const mcpChecker = options.mcpChecker ?? createStdioMcpChecker();
  let desiredMcpCount = 0;
  let lastSyncHealthSummary: {
    syncedSkillsCount: number;
    syncedMcpCount: number;
    globalInstructionsStatus: 'synced' | 'conflict' | 'none';
    warnings: string[];
  } = {
    syncedSkillsCount: 0,
    syncedMcpCount: 0,
    globalInstructionsStatus: 'none',
    warnings: [],
  };
  let lastReportedSyncHealthKey: string | null = null;
  let pendingSyncHealth:
    | {
        syncedAt: number;
        syncedSkillsCount: number;
        syncedMcpCount: number;
        globalInstructionsStatus: 'synced' | 'conflict' | 'none';
        warnings: string[];
        brokenSymlinks: string[];
      }
    | undefined;
  let pendingSyncHealthKey: string | undefined;
  let activeConnectionId: string | undefined;
  let presenceTimer: ReturnType<typeof setInterval> | undefined;
  let presenceInFlight = false;
  let presenceAbortController: AbortController | undefined;
  let presenceQueuedConnectionId: string | undefined;
  const abortInFlightPresence = (): void => {
    const controller = presenceAbortController;
    presenceAbortController = undefined;
    controller?.abort();
  };
  const presenceRequestSignal = (attemptSignal: AbortSignal): AbortSignal =>
    AbortSignal.any([options.signal, attemptSignal, AbortSignal.timeout(presenceTimeoutMs)]);
  let serverShutdown = false;
  const workspaces = new WorkspaceManager({ logger: options.logger });
  const activeSessionIds = new Set<string>();
  const keepAwake = createTaskSleepPrevention({
    enabled: true,
    platform: options.keepAwake?.platform ?? process.platform,
    pid: options.keepAwake?.pid ?? process.pid,
    hasPending: () => activeSessionIds.size > 0,
    spawn:
      options.keepAwake?.spawn ??
      ((command, args, spawnOptions) =>
        spawnChild(command, args, spawnOptions) as unknown as ReturnType<
          import('./task-sleep-prevention.js').CaffeinateSpawn
        >),
  });
  const portAllocator = options.portAllocator ?? new WorkspacePortAllocator();
  const ORPHAN_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
  let lastOrphanSweepAt = 0;
  const reclaimFinishedWorkspaces = async (opts?: {
    includeOrphans?: boolean;
    forceOrphanSweep?: boolean;
  }): Promise<number> => {
    let totalRemoved = 0;
    const localIds = workspaces.listConversationWorkspaces(options.paths.workspacesDir);
    const cachedProjectIds = workspaces.listCachedProjectIds(options.paths.workspacesDir);
    if (localIds.length > 0 || cachedProjectIds.length > 0) {
      try {
        const { conversationIds, archivedProjectIds } =
          await authenticated.client.reclaimableWorkspaces(
            authenticated.machineId,
            localIds,
            options.signal,
            cachedProjectIds,
          );
        diskGuard.recordSweep(true);
        if (conversationIds.length > 0) {
          for (const id of conversationIds) {
            if (!activeSessionIds.has(id)) {
              cleanupPiAgentDir(options.paths.home, id);
              clearBaseBranchGuard(options.paths.home, id);
            }
          }
          const removed = await workspaces.reclaimFinished({
            workspacesRoot: options.paths.workspacesDir,
            conversationIds,
            activeConversationIds: [...activeSessionIds],
          });
          for (const id of removed) portAllocator.release(id);
          totalRemoved += removed.length;
        }
        if (archivedProjectIds !== undefined && archivedProjectIds.length > 0) {
          const reclaimedProjects = await workspaces.reclaimArchivedProjectRepos({
            workspacesRoot: options.paths.workspacesDir,
            archivedProjectIds,
            activeConversationIds: [...activeSessionIds],
          });
          totalRemoved += reclaimedProjects.length;
        }
      } catch (error) {
        if (!options.signal.aborted && !serverShutdown) {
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
        const orphans = await workspaces.cleanupOrphans({
          workspacesRoot: options.paths.workspacesDir,
          ttlMs: DEFAULT_ORPHAN_SWEEP_TTL_MS,
          now,
          activeConversationIds: [...activeSessionIds],
          reclaimUnpushedAfterGrace: true,
        });
        for (const id of orphans) {
          portAllocator.release(id);
          if (!activeSessionIds.has(id)) cleanupPiAgentDir(options.paths.home, id);
        }
        totalRemoved += orphans.length;
      } catch (error) {
        if (!options.signal.aborted && !serverShutdown) {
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
  const ptySessions = new PtySessionManager({
    defaultWorkspacesDir: options.paths.workspacesDir,
    log: (line) => options.logger.machine(line),
  });
  let activePtyRelays = 0;
  let lanDirectServer: LanDirectServer | undefined;
  let lanDirectInit: Promise<LanDirectServer | undefined> | undefined;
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
  const desktop =
    options.desktop ??
    createDesktopController({
      cairnHome: options.paths.home,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      log: (line) => options.logger.machine(line),
      onStateChange: () => {
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      },
    });
  options.bindDesktopStateChange?.(() => {
    if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
  });
  const accounts =
    options.accounts ??
    new RunnerAccountsManager({
      home: options.paths.home,
      ...(options.skillsSyncHomeDir !== undefined ? { hostHome: options.skillsSyncHomeDir } : {}),
      disableHostProbes: true,
      log: (line) => options.logger.machine(line),
    });
  const reprobeAcpCatalog = async (): Promise<void> => {
    await (options.probeCapabilities as { refresh?: () => Promise<unknown> })
      .refresh?.()
      .catch(() => {});
  };
  const accountProber = createCachedAccountProber({
    snapshot: () => accounts.snapshot(),
    onError: (error) => options.logger.machine(`account probe failed: ${messageOf(error)}`),
  });
  const reportedRuntimeAuth = new Map<string, string>();
  const runtimeSignInChanged = (runtimes: OarPresenceCapabilities['runtimes']): boolean => {
    let changed = false;
    for (const entry of runtimes ?? []) {
      const previous = reportedRuntimeAuth.get(entry.runtime);
      if (previous !== undefined && previous !== entry.authState) changed = true;
      reportedRuntimeAuth.set(entry.runtime, entry.authState);
    }
    return changed;
  };
  const presentFreshAccounts = (): void => {
    accountProber.markDirty();
    if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
  };
  const unwatchAccounts = accounts.watch(presentFreshAccounts);
  const applyAccountChange = async (
    event: { readonly vendor: string; readonly requestId?: string | undefined },
    label: string,
    apply: (vendor: RunnerAccountVendor) => boolean | undefined | Promise<void>,
  ): Promise<void> => {
    let result: RunnerAccountChangeResult;
    try {
      if (!isRunnerAccountVendor(event.vendor)) {
        throw new Error(`${event.vendor} accounts are not kept on runners`);
      }
      result =
        (await apply(event.vendor)) === false
          ? { status: 'refused', refusal: 'not-applied', detail: 'No such account on this runner.' }
          : { status: 'done' };
    } catch (error) {
      options.logger.machine(`account ${label} failed: ${messageOf(error)}`);
      result = {
        status: 'refused',
        refusal: error instanceof AccountStillSignedInError ? 'still-signed-in' : 'not-applied',
        detail: messageOf(error).slice(0, 500),
      };
    }
    const connectionId = activeConnectionId;
    if (connectionId === undefined) return;
    void sendPresence(connectionId);
    if (event.requestId === undefined) return;
    await authenticated.client
      .accountChangeReply(event.requestId, { connectionId, result }, options.signal)
      .catch((error: unknown) => {
        options.logger.machine(`account ${label} confirmation failed: ${messageOf(error)}`);
      });
  };
  const accountSync = createAccountSyncAgent({
    machineId: authenticated.machineId,
    accounts,
    report: (body) => authenticated.client.reportAccountSyncEvent(body, options.signal),
    startSetupToken: async (events) => {
      const command = await accounts.installedCommand('claude');
      if (command === null) throw new Error('claude is not installed on this runner');
      return startClaudeSetupToken(
        command,
        accounts.vendorEnvFor('claude'),
        join(options.paths.home, 'accounts', 'claude'),
        events,
      );
    },
  });

  const stopPresenceTimer = (): void => {
    if (presenceTimer === undefined) return;
    clearInterval(presenceTimer);
    presenceTimer = undefined;
  };

  let harnessReconcileInFlight = false;
  let lastDesiredHarnessVersions: DesiredHarnessVersions | undefined;
  let verifiedHarnesses: Partial<Record<HarnessRuntime, VerifiedHarnessRecord>> = {};

  const triggerHarnessReconcile = (desired: DesiredHarnessVersions | undefined): void => {
    if (desired === undefined || Object.keys(desired).length === 0) return;
    lastDesiredHarnessVersions = desired;
    if (harnessReconcileInFlight) return;
    harnessReconcileInFlight = true;
    void reconcileDesiredHarnesses(desired, {
      resolveBinaryPath: (runtime) => resolveManagedHarnessBinaryPath(options.paths.home, runtime),
      installRuntime: async (runtime) => {
        const outcome = await installManagedRuntime(runtime);
        return { ok: outcome.ok, ...(outcome.error !== undefined ? { error: outcome.error } : {}) };
      },
      log: (msg) => options.logger.machine(msg),
    })
      .then((res) => {
        verifiedHarnesses = { ...verifiedHarnesses, ...res.verified };
        if (res.repaired.length > 0) accountProber.markDirty();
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
        accountProber.probe(() => {
          if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
        });
      const [disk, runtimes, desktopState, reportedAccounts, openBrowsers] = await Promise.all([
        diskGuard.check(),
        probeRuntimes(),
        desktop.refresh(),
        probeAccounts(),
        openAgentBrowserSessions(),
      ]);
      if (runtimeSignInChanged(runtimes.runtimes)) {
        accountProber.markDirty();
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
      const enrichedRuntimes: OarPresenceCapabilities =
        runtimes.runtimes !== undefined
          ? {
              ...runtimes,
              runtimes: applyVerifiedHarnessMetadata(runtimes.runtimes, verifiedHarnesses),
            }
          : runtimes;
      const presence = await authenticated.client.presence(
        {
          connectionId,
          cliVersion: DAEMON_VERSION,
          capabilities: buildOarRunnerPresenceCapabilities({
            computerName,
            osDistribution,
            disk,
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
            cachedProjectIds: workspaces.listCachedProjectIds(options.paths.workspacesDir),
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
        authenticated.client.syncSkillsAndMcp &&
        (lastSyncedRevision === null ||
          localChanged ||
          mcpReports.length > 0 ||
          (presence.syncRevision !== undefined && presence.syncRevision !== lastSyncedRevision))
      ) {
        try {
          const discovered = await discoverLocalSkillsAndMcp(fingerprintOpts);
          const bundle = await authenticated.client.syncSkillsAndMcp(
            {
              machineId: authenticated.machineId,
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
            machineId: authenticated.machineId,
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
          const nextSyncHealth = {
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
            const followBundle = await authenticated.client.syncSkillsAndMcp(
              {
                machineId: authenticated.machineId,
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
          .notifyUpdateAvailable(presence.update.targetVersion)
          .catch((error: unknown) => {
            options.logger.machine(`self-update offer failed: ${messageOf(error)}`);
          });
      }
      if (presence.desiredHarnessVersions !== undefined) {
        triggerHarnessReconcile(presence.desiredHarnessVersions);
      }
      for (const action of presence.actions ?? []) {
        if (action.type === 'close' || action.type === 'accept_terminal') {
          // Server says this held epoch should not be running locally.
          try {
            dispatcherRef?.abort({
              type: 'oar.worker.abort',
              sessionId: action.sessionId,
              runEpoch: action.runEpoch,
            });
          } catch {}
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

  let runnerDisposeStarted = false;
  const activeShipsBySession = new Map<string, ActiveWorkspaceShipContext>();
  const registerActiveShip = async (
    sessionId: string,
    cwd: string,
    spec: OarWorkerShipSpec,
    credentials?: BoundGitCredentials | null,
    refreshCredentials?: () => Promise<BoundGitCredentials>,
  ): Promise<void> => {
    const beforeRefs = await listRemoteHeadRefs(cwd, credentials, refreshCredentials).catch(
      () => new Map<string, string>(),
    );
    activeShipsBySession.set(sessionId, { spec, beforeRefs, startedAt: Date.now() });
  };
  const disposedWorkerResult = {
    status: 'failed' as const,
    runtimeSessionId: null,
    unackedRecords: [],
    error: 'the runner is shutting down',
  };
  const innerRunSession = options.worker?.runSession ?? runOarWorkerSession;
  const reportWorkerRefusal = async (
    event: OarWorkerRunInput,
    ctx: OarWorkerAdapterOptions,
    reason: string,
    failureClass: FailureClass = 'invalid_request',
    structured?: { code?: string; detail?: string },
  ) => {
    try {
      await appendAtNextOarSeq(ctx.append, {
        sessionId: event.sessionId,
        runEpoch: event.runEpoch,
        record: {
          at: Date.now(),
          kind: 'error',
          payload: {
            code: structured?.code ?? failureClass,
            message: reason,
            ...(structured?.detail ? { detail: structured.detail } : {}),
            event: 'runner_refused',
            outcome: 'failed',
            failure: failureClass,
            reason,
            ...(event.model ? { model: event.model } : {}),
          },
        },
      });
    } catch (error) {
      options.logger.machine(
        `OAR worker ${event.sessionId} refusal stream append failed: ${messageOf(error)}`,
      );
    }
    await ctx.reportStatus({
      sessionId: event.sessionId,
      runEpoch: event.runEpoch,
      status: 'failed',
    });
    return { status: 'failed' as const, runtimeSessionId: null, unackedRecords: [], error: reason };
  };
  const workspaceFiles: WorkspaceFileService = createWorkspaceFileService({
    keyPath: join(options.paths.home, 'workspace-file.key'),
    log: (line) => options.logger.machine(line),
  });
  const guardedRunSession: NonNullable<OarWorkerMachineStreamOptions['runSession']> = async (
    event,
    ctx,
  ) => {
    if (runnerDisposeStarted) {
      return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
    }
    let boundWorkspace: string | undefined;
    let sessionGitCred: OarSessionGitCredential | null = null;

    let repoLanding: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly projectId: string;
      readonly localPath?: string | undefined;
      readonly landingMode: 'branch' | 'main';
      readonly prompt: string;
      readonly taskTitle?: string | undefined;
      readonly commitIdentity: OarWorkerRunInput['commitIdentity'];
    } | null = null;
    const gitReceiptPart = async (): Promise<OarStreamRecordPart> => {
      const landing = repoLanding;
      if (landing === null) {
        throw new Error('git receipt requires a repo workspace');
      }
      const activeShip = activeShipsBySession.get(event.sessionId);
      activeShipsBySession.delete(event.sessionId);
      const activeCred = sessionGitCred;
      const receipt = await workspaceGitReceipt({
        cwd: landing.cwd,
        branch: landing.branch,
        baseBranch: landing.baseBranch,
        projectId: landing.projectId,
        ...(landing.localPath !== undefined ? { localPath: landing.localPath } : {}),
        landingMode: landing.landingMode,
        sessionId: event.sessionId,
        prompt: landing.prompt,
        ...(landing.taskTitle !== undefined ? { taskTitle: landing.taskTitle } : {}),
        commitIdentity: landing.commitIdentity,
        workspaces,
        ...(activeCred !== null
          ? {
              credentials: activeCred.current(),
              refreshCredentials: () => activeCred.refresh(),
            }
          : {}),
        ...(activeShip !== undefined ? { ship: activeShip } : {}),
      });
      return {
        at: Date.now(),
        kind: 'tool' as const,
        payload: gitReceiptStreamPayload(receipt),
      };
    };

    // The adapter owns the epoch-local stream pump: it enqueues this receipt with the same
    // sequence discipline as runtime output and flushes it before the terminal status.
    const observedCtx: typeof ctx = {
      ...ctx,
      reportStatus: (body) =>
        ctx.reportStatus({
          ...body,
          ...(boundWorkspace !== undefined ? { workspace: boundWorkspace } : {}),
        }),
      terminalStreamRecords: async () => {
        if (repoLanding === null) return [];
        return [await gitReceiptPart()];
      },
    };
    const disk = await diskGuard.check();
    if (runnerDisposeStarted) {
      return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
    }
    if (disk.blocked) {
      const reason = `workspace disk ${disk.freeMb} MB is below floor ${disk.floorMb} MB`;
      options.logger.machine(`refusing OAR worker ${event.sessionId}: ${reason}`);
      if (activeConnectionId !== undefined) {
        void sendPresence(activeConnectionId);
      }
      return reportWorkerRefusal(event, ctx, reason, 'limit_reached', {
        code: 'workspace_disk_low',
        detail: `freeMb=${disk.freeMb}, floorMb=${disk.floorMb}`,
      });
    }
    activeSessionIds.add(event.sessionId);
    keepAwake.claim();
    try {
      const { workspace, ...eventWithoutWorkspace } = event;
      let resolvedEvent: OarWorkerRunInput;
      if (workspace !== undefined) {
        try {
          const isLocal = workspace.repoKind === 'local';
          const fetchSessionCredential: FetchOarWorkerCredential =
            options.fetchCredential ??
            ((req) => authenticated.client.fetchOarWorkerCredential(req, options.signal));
          const openedGitCred = await openOarSessionGitCredential({
            home: options.paths.home,
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            fetchCredential: fetchSessionCredential,
            log: (line) => options.logger.machine(line),
          });
          sessionGitCred = openedGitCred;
          const refreshGitCred = openedGitCred !== null ? () => openedGitCred.refresh() : undefined;
          const prepared = await workspaces.prepare({
            projectId: workspace.projectId,
            conversationId: event.sessionId,
            cloneUrl: isLocal ? workspace.localPath : workspace.cloneUrl,
            repoKind: workspace.repoKind,
            workspacesRoot: options.paths.workspacesDir,
            credentials: openedGitCred?.current() ?? null,
            ...(refreshGitCred !== undefined ? { refresh: refreshGitCred } : {}),
            ...(isLocal ? {} : { machineCredentialFallback: openedGitCred === null }),
            baseBranch: workspace.baseBranch ?? null,
            branch: `cairn/task-${event.sessionId}`,
          });
          if (runnerDisposeStarted) {
            return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
          }
          repoLanding = {
            cwd: prepared.cwd,
            branch: prepared.branch,
            baseBranch: prepared.defaultBranch,
            projectId: workspace.projectId,
            ...(isLocal ? { localPath: workspace.localPath } : {}),
            landingMode: isLocal ? (workspace.landingMode ?? 'branch') : 'branch',
            prompt: event.prompt,
            ...(event.taskTitle !== undefined ? { taskTitle: event.taskTitle } : {}),
            commitIdentity: event.commitIdentity,
          };
          if (
            isLocal &&
            event.ship?.customInstruction === true &&
            !(await isWorktreeClean(workspace.localPath))
          ) {
            options.logger.machine(
              `refusing OAR worker ${event.sessionId} custom ship: ${LOCAL_OWNER_DIRTY_SHIP_REFUSAL}`,
            );
            return reportWorkerRefusal(event, ctx, LOCAL_OWNER_DIRTY_SHIP_REFUSAL);
          }
          installBaseBranchGuardHooks(options.paths.home);
          const guardRepoDirs =
            workspace.repoKind === 'local' ? [prepared.cwd, workspace.localPath] : [prepared.cwd];
          const protectedRepos = await protectBaseBranch({
            home: options.paths.home,
            sessionId: event.sessionId,
            repoDirs: guardRepoDirs,
            baseBranch: prepared.defaultBranch,
          });
          if (protectedRepos < guardRepoDirs.length) {
            const version = (await runGit(['--version'])).stdout;
            options.logger.machine(
              `base-branch guard NOT enforced for OAR worker ${event.sessionId}: ${baseGuardGitProblem(version) ?? 'git rev-parse --git-common-dir failed in a guarded repository'}`,
            );
          }
          revokeShipTurn(options.paths.home, event.sessionId);
          if (event.ship !== undefined) {
            grantShipTurn(options.paths.home, event.sessionId);
            await registerActiveShip(
              event.sessionId,
              prepared.cwd,
              event.ship,
              sessionGitCred?.current() ?? null,
              refreshGitCred,
            );
            if (runnerDisposeStarted) {
              return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
            }
          }
          const portAllocation = await portAllocator.allocate(event.sessionId);
          if (runnerDisposeStarted) {
            return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
          }
          const portEnv = worktreePortEnv(portAllocation);
          const workspaceNote = [
            `[Workspace] Your task worktree is at ${prepared.cwd} (branch ${prepared.branch}).`,
            `Allocated local ports: ${portAllocation.base}-${portAllocation.end} (PORT=${portEnv.PORT}, VITE_PORT=${portEnv.VITE_PORT}, CAIRN_PORT_BASE=${portEnv.CAIRN_PORT_BASE}).`,
            'Before finishing or committing, silently delete any untracked temporary test artifacts you generated (such as summary.json, .pytest_cache, or temp reports) so the worktree stays clean.',
            ...(event.ship === undefined ? [MERGE_STEP_NOTE] : []),
          ].join(' ');
          const repoInstructionBackfill = loadRepoInstructionBackfillPrompt(
            event.runtime ?? 'acp',
            prepared.cwd,
          );
          const appendSections = [
            eventWithoutWorkspace.appendSystemPrompt?.trim() || null,
            repoInstructionBackfill.prompt,
            workspaceNote,
          ].filter((section): section is string => section !== null && section !== '');
          const nextAppendSystemPrompt = appendSections.join('\n\n');
          boundWorkspace = workspaceFiles.bind(prepared.cwd) ?? undefined;
          const baseParentEnv = { ...process.env, ...eventWithoutWorkspace.env };
          const guardEnv = baseBranchGuardEnv({
            home: options.paths.home,
            sessionId: event.sessionId,
            parentEnv: baseParentEnv,
          });
          const gitEnv =
            sessionGitCred !== null ? sessionGitCred.env({ ...baseParentEnv, ...guardEnv }) : {};
          resolvedEvent = {
            ...eventWithoutWorkspace,
            cwd: prepared.cwd,
            prompt: eventWithoutWorkspace.prompt,
            appendSystemPrompt: nextAppendSystemPrompt,
            env: {
              PORT: portEnv.PORT,
              VITE_PORT: portEnv.VITE_PORT,
              ...eventWithoutWorkspace.env,
              CAIRN_PORT_BASE: portEnv.CAIRN_PORT_BASE,
              CAIRN_PORT_END: portEnv.CAIRN_PORT_END,
              CAIRN_PORT_RANGE: portEnv.CAIRN_PORT_RANGE,
              ...(event.commitIdentity !== undefined ? commitEnv(event.commitIdentity) : {}),
              ...(event.taskTitle !== undefined ? { CAIRN_TASK_TITLE: event.taskTitle } : {}),
              ...guardEnv,
              ...gitEnv,
            },
          };
        } catch (error) {
          const detail = formatOarGithubPrepareError(
            workspace.repoKind,
            workspace.repoKind === 'local' ? workspace.localPath : workspace.cloneUrl,
            sessionGitCred?.current() ?? null,
            messageOf(error),
          );
          const reason = `workspace prepare failed: ${detail}`;
          options.logger.machine(`refusing OAR worker ${event.sessionId}: ${reason}`);
          // No runtime ever started, but a re-delivered epoch may already hold records: the receipt
          // goes at the epoch's next free oarSeq, ahead of the terminal status.
          await appendAtNextOarSeq(ctx.append, {
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            record: {
              at: Date.now(),
              kind: 'tool',
              payload: gitReceiptStreamPayload(
                repoMissingGitReceipt({
                  branch: `cairn/task-${event.sessionId}`,
                  detail,
                }),
              ),
            },
          });
          return reportWorkerRefusal(event, ctx, reason, 'invalid_request', {
            code: 'workspace_prepare_failed',
            detail,
          });
        }
      } else {
        const sessionDir = workspaces.prepareScratch(options.paths.workspacesDir, event.sessionId);
        boundWorkspace = workspaceFiles.bind(sessionDir) ?? undefined;
        const appendSystemPrompt =
          eventWithoutWorkspace.appendSystemPrompt === undefined
            ? SCRATCH_NO_REPO_WORKER_NOTE
            : `${eventWithoutWorkspace.appendSystemPrompt}\n\n${SCRATCH_NO_REPO_WORKER_NOTE}`;
        resolvedEvent = {
          ...eventWithoutWorkspace,
          cwd: sessionDir,
          appendSystemPrompt,
        };
      }
      return await innerRunSession(resolvedEvent, observedCtx);
    } finally {
      portAllocator.release(event.sessionId);
      sessionGitCred?.dispose();
      activeSessionIds.delete(event.sessionId);
      activeShipsBySession.delete(event.sessionId);
      revokeShipTurn(options.paths.home, event.sessionId);
      keepAwake.sync();
      await reclaimFinishedWorkspaces();
    }
  };

  let activeScreenRelays = 0;
  let activeControlRelays = 0;
  let activeBrowserActions = 0;
  let activeMachineTools = 0;
  const provisionAbort = new AbortController();
  const provisionSignal = AbortSignal.any([options.signal, provisionAbort.signal]);
  options.machineTools.setOwnerControlProbe(() => activeControlRelays > 0);
  options.machineTools.startProvisioning?.({
    signal: provisionSignal,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    log: (line) => options.logger.machine(line),
    onChange: () => {
      if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
    },
  });
  const { scanOutsideUsage } = options;
  const { client } = authenticated;
  if (scanOutsideUsage !== undefined && client.outsideUsage !== undefined) {
    startOutsideUsageReports({
      scan: scanOutsideUsage,
      report: (rows, signal) => client.outsideUsage?.(rows, signal) ?? Promise.resolve(),
      signal: provisionSignal,
      log: (line) => options.logger.machine(line),
    });
  }
  const stream = startOarWorkerMachineStream({
    client: authenticated.client,
    signal: options.signal,
    log: (line) => options.logger.wake(line),
    onHello: (connectionId) => {
      activeConnectionId = connectionId;
      abortInFlightPresence();
      stopPresenceTimer();
      void sendPresence(connectionId);
      presenceTimer = setInterval(() => {
        void sendPresence(connectionId);
        void reclaimFinishedWorkspaces({ includeOrphans: true });
      }, presenceIntervalMs);
      presenceTimer.unref?.();
    },
    onDisconnected: () => {
      stopPresenceTimer();
    },
    onComputerScreen: async (channel) => {
      activeScreenRelays += 1;
      if (channel.kind === 'control') activeControlRelays += 1;
      let relayFinished = false;
      const finishRelay = () => {
        if (relayFinished) return;
        relayFinished = true;
        activeScreenRelays -= 1;
        if (channel.kind === 'control') activeControlRelays -= 1;
      };
      let conn: Awaited<ReturnType<typeof connectAgentBrowserScreen>> | undefined;
      let directClaimed = false;
      try {
        const wsOrigin = authenticated.serverUrl.replace(/^http/i, 'ws').replace(/\/$/, '');
        const wsUrl = `${wsOrigin}/api/machine/computer-screen/${channel.id}`;
        if (
          channel.surface === 'desktop' &&
          channel.directToken !== undefined &&
          lanDirectServer !== undefined
        ) {
          lanDirectServer.registerChannel({
            id: channel.id,
            token: channel.directToken,
            expiresAt: channel.expiresAt,
            openStream: () => desktop.connectScreen({ kind: channel.kind, signal: options.signal }),
            onConnected: () => {
              directClaimed = true;
              if (conn !== undefined) void conn.close();
            },
          });
        }
        conn =
          channel.surface === 'desktop'
            ? await desktop.connectScreen({ kind: channel.kind, signal: options.signal })
            : await connectAgentBrowserScreen({
                scopeKey: channel.scopeKey,
                kind: channel.kind,
                signal: options.signal,
              });
        const liveConn = conn;
        const ws = new WebSocket(wsUrl, {
          protocols: ['binary'],
          headers: { Authorization: authenticated.authHeader() },
        });
        ws.binaryType = 'arraybuffer';
        const closeWebSocket = () => {
          try {
            ws.close();
          } catch {}
          finishRelay();
        };
        liveConn.stream.once('end', closeWebSocket);
        liveConn.stream.once('close', closeWebSocket);
        liveConn.stream.once('error', closeWebSocket);
        ws.addEventListener('open', () => {
          liveConn.stream.on('data', (chunk: Buffer | string) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
            }
          });
        });
        ws.addEventListener('message', (ev) => {
          const data = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer);
          liveConn.stream.write(data);
        });
        ws.addEventListener('close', () => {
          void liveConn.close();
          finishRelay();
        });
        ws.addEventListener('error', () => {
          void liveConn.close();
          finishRelay();
        });
      } catch (error) {
        if (!directClaimed && conn !== undefined) void conn.close();
        finishRelay();
        options.logger.machine(
          `computer-screen failed (${channel.surface}/${channel.kind}): ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    },
    onBrowserAction: async (event) => {
      activeBrowserActions += 1;
      try {
        const browserManaged = createAgentBrowserManaged({ cairnHome: options.paths.home });
        const chromeManaged = createChromeManaged({ cairnHome: options.paths.home });
        const envBin = process.env.AGENT_BROWSER_BINARY?.trim();
        const bin =
          (envBin !== undefined && envBin !== '' ? envBin : undefined) ??
          browserManaged.current()?.binPath ??
          'agent-browser';
        const envChrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
        const chrome =
          (envChrome !== undefined && envChrome !== '' ? envChrome : undefined) ??
          chromeManaged.current()?.binPath ??
          (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : '');
        const install: AgentBrowserInstall = {
          binary: bin,
          chrome,
          profilesRoot: join(options.paths.home, 'browser-profiles'),
        };
        await runAgentBrowserAction(event.action, {
          session: agentBrowserScopeOfScreen(event.scopeKey),
          install,
          cairnOrigins: [authenticated.serverUrl],
          signal: options.signal,
        });
      } finally {
        activeBrowserActions -= 1;
      }
    },
    onComputerClipboard: async (event) => {
      await writeSystemClipboard(event.text);
    },
    onMachineTool: async (event) => {
      activeMachineTools += 1;
      try {
        const result = await options.machineTools.call(event.tool, event.args, {
          scopeKey: event.scopeKey,
          signal: options.signal,
        });
        const connectionId = activeConnectionId;
        if (connectionId !== undefined) {
          await authenticated.client.machineToolResult(
            event.requestId,
            { connectionId, result },
            options.signal,
          );
        }
      } finally {
        activeMachineTools -= 1;
      }
    },
    onWorkspaceFileRead: async (event) => {
      const connectionId = activeConnectionId;
      if (connectionId === undefined) return;
      const result = await workspaceFiles.read(event.workspace, event.path, options.signal);
      await authenticated.client.workspaceFileReply(
        event.requestId,
        { connectionId, result },
        options.signal,
      );
    },
    onWorkspaceTestMerge: async (event) => {
      const connectionId = activeConnectionId;
      if (connectionId === undefined) return;
      const root = workspaceFiles.rootOf(event.workspace);
      const result =
        root === null
          ? ({ status: 'gone' } as const)
          : await testMergeWorkspace(root, event.baseBranch, event.source);
      await authenticated.client.workspaceTestMergeReply(
        event.requestId,
        { connectionId, result },
        options.signal,
      );
    },
    onWorkspaceFileRaw: async (event) => {
      const connectionId = activeConnectionId;
      if (connectionId === undefined) return;
      const opened = await workspaceFiles.openRaw(
        event.workspace,
        event.path,
        {
          ...(event.rangeStart !== undefined ? { rangeStart: event.rangeStart } : {}),
          ...(event.rangeEnd !== undefined ? { rangeEnd: event.rangeEnd } : {}),
          ...(event.rangeSuffix !== undefined ? { rangeSuffix: event.rangeSuffix } : {}),
        },
        options.signal,
      );
      if (opened.status !== 'ok') {
        await authenticated.client.workspaceFileRawError(
          event.requestId,
          { connectionId, result: opened },
          options.signal,
        );
        return;
      }
      try {
        await authenticated.client.workspaceFileRawStream(
          event.requestId,
          {
            connectionId,
            totalSize: opened.totalSize,
            start: opened.start,
            end: opened.end,
            partial: opened.partial,
          },
          opened.stream,
          options.signal,
        );
      } catch (error) {
        await opened.stream.cancel().catch(() => {});
        throw error;
      }
    },
    onAccountLoginStart: async (event) => {
      if (!isRunnerAccountVendor(event.vendor)) {
        await authenticated.client.reportAccountLoginEvent(
          {
            loginId: event.loginId,
            vendor: event.vendor,
            state: 'failed',
            error: `Unsupported runner vendor: ${event.vendor}`,
          },
          options.signal,
        );
        return;
      }
      await accounts.startLogin({
        loginId: event.loginId,
        vendor: event.vendor,
        ...(event.label !== undefined ? { label: event.label } : {}),
        ...(event.accountId !== undefined ? { accountId: event.accountId } : {}),
        ...(event.mode !== undefined ? { mode: event.mode } : {}),
        onEvent: async (ev) => {
          await authenticated.client.reportAccountLoginEvent(ev, options.signal);
          if (ev.state === 'completed') {
            if (event.vendor === DOUBAO_ACP_AGENT_ID) await reprobeAcpCatalog();
            if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
          }
        },
      });
    },
    onAccountLoginCode: async (event) => {
      accounts.submitLoginCode(event.loginId, event.code);
    },
    onAccountLoginCancel: async (event) => {
      accounts.cancelLogin(event.loginId);
    },
    onRuntimeUpdate: async (event) => {
      const target = normalizeManagedUpdateRuntime(event.runtime);
      try {
        const outcome = await installManagedRuntime(target);
        options.logger.machine(
          `managed runtime ${target} ${outcome.action} (ok=${outcome.ok}${outcome.after.version ? ` v${outcome.after.version}` : ''}${outcome.error ? ` err=${outcome.error}` : ''})`,
        );
      } catch (err) {
        options.logger.machine(
          `managed runtime ${target} install/update failed: ${messageOf(err)}`,
        );
      } finally {
        options.machineTools.retryProvisioning?.();
        if (target === DOUBAO_ACP_AGENT_ID) await reprobeAcpCatalog();
        accountProber.markDirty();
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      }
    },
    onRuntimeCheckUpdates: async () => {
      options.machineTools.retryProvisioning?.();
      if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
    },
    onRuntimeReconcile: async (event) => {
      triggerHarnessReconcile(event.desiredHarnessVersions ?? lastDesiredHarnessVersions);
      if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
    },
    onCleanBrokenSymlinks: async () => {
      const fingerprintOpts =
        options.skillsSyncHomeDir !== undefined ? { homeDir: options.skillsSyncHomeDir } : {};
      try {
        const cleaned = cleanBrokenSymlinks(fingerprintOpts);
        options.logger.machine(
          `cleaned ${cleaned.removed.length} broken symlinks (remaining: ${cleaned.remaining.length})`,
        );
        const cleanedHealth = {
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
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      }
    },
    onAcpAgentAdd: async (event) => {
      try {
        upsertAcpAgent(acpConfigPath(options.paths.home), event.agent);
        options.logger.machine(`added ACP agent ${event.agent.id} (${event.agent.command})`);
      } catch (err) {
        options.logger.machine(`failed to add ACP agent ${event.agent.id}: ${messageOf(err)}`);
      } finally {
        await reprobeAcpCatalog();
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      }
    },
    onAcpAgentRemove: async (event) => {
      try {
        removeAcpAgent(acpConfigPath(options.paths.home), event.agentId);
        options.logger.machine(`removed ACP agent ${event.agentId}`);
      } catch (err) {
        options.logger.machine(`failed to remove ACP agent ${event.agentId}: ${messageOf(err)}`);
      } finally {
        await reprobeAcpCatalog();
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      }
    },
    onDesktopInstall: async () => {
      try {
        await desktop.install();
      } finally {
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      }
    },
    onDesktopPermissionSettings: async (event) => {
      await desktop.openPermissionSettings(event.permission);
    },
    onDesktopStartDriver: async () => {
      await desktop.startDriver();
    },
    onPtyOpen: async (event) => {
      const channel = event.channel;
      activePtyRelays += 1;
      let relayFinished = false;
      let detachHook: (() => void) | undefined;
      const finishRelay = () => {
        if (relayFinished) return;
        relayFinished = true;
        activePtyRelays -= 1;
        detachHook?.();
        detachHook = undefined;
      };
      try {
        const wsOrigin = authenticated.serverUrl.replace(/^http/i, 'ws').replace(/\/$/, '');
        const wsUrl = `${wsOrigin}/api/machine/pty/${channel.id}`;
        const ws = new WebSocket(wsUrl, {
          protocols: ['binary'],
          headers: { Authorization: authenticated.authHeader() },
        });
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('open', () => {
          void ptySessions
            .attach(
              {
                sessionKey: channel.sessionKey,
                ...(channel.cwd !== undefined ? { cwd: channel.cwd } : {}),
                ...(channel.cols !== undefined ? { cols: channel.cols } : {}),
                ...(channel.rows !== undefined ? { rows: channel.rows } : {}),
                warmIdleMs: channel.warmIdleMs,
              },
              {
                get readyState() {
                  return ws.readyState;
                },
                send(data) {
                  ws.send(typeof data === 'string' ? data : new Uint8Array(data));
                },
                close(code, reason) {
                  try {
                    ws.close(code, reason);
                  } catch {}
                },
              },
            )
            .then((attached) => {
              if (ws.readyState !== WebSocket.OPEN) {
                attached.handleDetach();
                finishRelay();
                return;
              }
              detachHook = attached.handleDetach;
              ws.addEventListener('message', (ev) => {
                const isBinary = typeof ev.data !== 'string';
                const payload = isBinary
                  ? Buffer.from(ev.data as ArrayBuffer)
                  : (ev.data as string);
                attached.handleMessage(payload, isBinary);
              });
            })
            .catch((err: unknown) => {
              options.logger.machine(`PTY attach failed: ${messageOf(err)}`);
              try {
                ws.close(1011, 'pty_attach_failed');
              } catch {}
              finishRelay();
            });
        });
        ws.addEventListener('close', () => {
          finishRelay();
        });
        ws.addEventListener('error', () => {
          finishRelay();
        });
      } catch (error) {
        finishRelay();
        throw error;
      }
    },
    onPtyClose: async (event) => {
      await ptySessions.closeSession(event.sessionKey, 'server_requested');
    },
    onAccountSetActive: (event) =>
      applyAccountChange(event, 'set_active', (vendor) =>
        accounts.setActive(vendor, event.accountId),
      ),
    onAccountPatch: (event) =>
      applyAccountChange(event, 'patch', (vendor) => {
        accounts.patchAccount(vendor, event.accountId, {
          ...(event.label !== undefined ? { label: event.label } : {}),
          ...(event.paused !== undefined ? { paused: event.paused } : {}),
          ...(event.limitedUntil !== undefined ? { limitedUntil: event.limitedUntil } : {}),
          ...(event.cooldownUntil !== undefined ? { cooldownUntil: event.cooldownUntil } : {}),
          ...(event.quotaGroup !== undefined ? { quotaGroup: event.quotaGroup } : {}),
          ...(event.suspended !== undefined ? { suspended: event.suspended } : {}),
        });
      }),
    onModelCheck: async (event) => {
      const adapter = options.worker?.adapter;
      const result: MachineModelCheckResult =
        adapter?.createClient === undefined
          ? {
              status: 'failed',
              failure: 'invalid',
              detail: 'this runner runs no models',
              latencyMs: null,
            }
          : await checkModelOnce(
              {
                createClient: adapter.createClient,
                ...(adapter.resolveRuntimeEnv !== undefined
                  ? { resolveRuntimeEnv: adapter.resolveRuntimeEnv }
                  : {}),
              },
              event,
            );
      const connectionId = activeConnectionId;
      if (connectionId === undefined) return;
      await authenticated.client
        .modelCheckReply(event.requestId, { connectionId, result }, options.signal)
        .catch((error: unknown) => {
          options.logger.machine(`model check reply failed: ${messageOf(error)}`);
        });
    },
    onAccountsRefresh: presentFreshAccounts,
    onAccountOrder: (event) =>
      applyAccountChange(event, 'order', (vendor) => {
        accounts.setOrder(vendor, event.accountIds);
      }),
    onAccountSync: async (event) => {
      try {
        await accountSync(event);
      } catch (error) {
        options.logger.machine(`account sync ${event.type} failed: ${messageOf(error)}`);
      }
    },
    onAccountDelete: (event) =>
      applyAccountChange(event, 'delete', async (vendor) => {
        await accounts.deleteAccount(vendor, event.accountId, {
          everywhere: event.everywhere === true,
        });
        if (vendor === DOUBAO_ACP_AGENT_ID) await reprobeAcpCatalog();
      }),
    onError: (error, sessionId) =>
      options.logger.machine(`OAR worker ${sessionId} failed: ${messageOf(error)}`),
    onShutdown: () => {
      serverShutdown = true;
      activeConnectionId = undefined;
      stopPresenceTimer();
      options.logger.machine(
        'the server told this Runner to stop: it was removed, revoked or enrolled again, or another process connected with the same credentials',
      );
    },
    runSession: guardedRunSession,
    ...(options.worker?.adapter !== undefined ? { adapter: options.worker.adapter } : {}),
    ...(options.worker?.sleep !== undefined ? { sleep: options.worker.sleep } : {}),
    ...(options.worker?.initialBackoffMs !== undefined
      ? { initialBackoffMs: options.worker.initialBackoffMs }
      : {}),
    ...(options.worker?.maxBackoffMs !== undefined
      ? { maxBackoffMs: options.worker.maxBackoffMs }
      : {}),
  });
  streamHandleRef.dispatcher = stream.dispatcher;
  dispatcherRef = stream.dispatcher as unknown as DispatcherRef;
  let selfUpdateExitCode: number | null = null;
  if (options.selfUpdate !== undefined) {
    options.selfUpdate.wireControls({
      isIdle: () =>
        stream.dispatcher.inFlightCount === 0 &&
        activeScreenRelays === 0 &&
        activePtyRelays === 0 &&
        activeBrowserActions === 0 &&
        activeMachineTools === 0,
      pauseClaims: () => stream.dispatcher.holdNewWork(),
      resumeClaims: () => stream.dispatcher.releaseHeldWork(),
      exitForSwap: (code) => {
        selfUpdateExitCode = code;
        // runner.dispose() posts the best-effort offline report immediately after runner.done;
        // starting stream disposal here is what lets the process reach exit 75 promptly.
        void stream.dispose();
      },
      onStateChange: () => {
        if (activeConnectionId !== undefined) void sendPresence(activeConnectionId);
      },
    });
  }

  let accessStopped = false;
  const stopAccess = () => {
    provisionAbort.abort();
    stopPresenceTimer();
    if (accessStopped) return;
    accessStopped = true;
    authenticated.stop();
  };
  const done = stream.done.finally(stopAccess);
  let disposing: Promise<void> | undefined;
  return {
    machineId: authenticated.machineId,
    stream,
    done,
    get selfUpdateExitCode() {
      return selfUpdateExitCode;
    },
    dispose() {
      disposing ??= (async () => {
        runnerDisposeStarted = true;
        provisionAbort.abort();
        const connectionId = serverShutdown ? undefined : activeConnectionId;
        activeConnectionId = undefined;
        stopPresenceTimer();
        unwatchAccounts();
        // Notify offline before stream.dispose() during normal shutdown so the machine
        // transitions offline right away.
        if (selfUpdateExitCode === null) options.selfUpdate?.updater.stop();
        if (connectionId !== undefined) {
          await authenticated.client
            .offline({ connectionId }, AbortSignal.timeout(OFFLINE_REPORT_TIMEOUT_MS))
            .catch(() => {});
        }
        await stream.dispose();
        portAllocator.releaseAll();
        keepAwake.stop();
        await ptySessions.disposeAll().catch(() => {});
        if (lanDirectServer !== undefined) await lanDirectServer.close().catch(() => {});
        await desktop.close().catch(() => {});
        await options.machineTools.close?.().catch(() => {});
        stopAccess();
      })();
      return disposing;
    },
  };
}
