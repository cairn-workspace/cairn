import type {
  DesiredHarnessVersions,
  MachineCapabilities,
  RunnerAutoUpdateReport,
} from '@cairn/shared';
import type { OutsideUsageReportsOptions } from '../../inventory/usage/outside-usage-reports.js';
import type { OwnBrowserController } from '../../machine/browser/own-browser-mcp.js';
import type { DaemonConfig } from '../../machine/config.js';
import type { DesktopController } from '../../machine/desktop/desktop-stream.js';
import type { LanDirectServer } from '../../machine/desktop/lan-direct-server.js';
import type { DaemonLogger } from '../../machine/log.js';
import type { StatePaths } from '../../machine/state.js';
import type { CaffeinateSpawn } from '../../machine/task-sleep-prevention.js';
import type { MachineToolService } from '../../machine/tools/service.js';
import type { TranscribeEngine } from '../../machine/transcribe/transcribe-service.js';
import type { StdioMcpChecker } from '../../sync/mcp-checks.js';
import type { RunnerSelfUpdater } from '../../updater/index.js';
import type { WorkspaceDiskReading } from '../../workspace/disk.js';
import type { WorkspacePortAllocator } from '../../workspace/port-allocator.js';
import type { OarPresenceCapabilities } from '../oar/presence-capabilities.js';
import type { RunnerAccountsManager, RunnerAccountVendor } from '../oar/runner-accounts.js';
import type { createAgySessionlessOperations } from '../oar/sessionless.js';
import type {
  OarWorkerMachineStreamHandle,
  OarWorkerMachineStreamOptions,
} from '../oar/worker-stream.js';
import type { FetchOarWorkerCredential } from '../oar-runtime-env.js';

export const MERGE_STEP_NOTE =
  'Merging into the base branch happens only in the merge step the owner starts (合并/交付). In this turn, commit and push only your task branch; Cairn refuses any update to the base branch. When your work is done, say the change is ready to merge.';

export const SCRATCH_NO_REPO_WORKER_NOTE =
  'This workspace is a scratch folder with no attached project git repository (.cairn-scratch-session); no usable repository is attached to this workspace by default.';

export const PROJECT_FOLDER_WORKER_NOTE =
  "This workspace is the project's own folder; the project has no repository linked. Files that earlier tasks of this project left are here, and what you leave is there for the next task, so look at what exists first, keep it tidy, and do not delete work you did not make. Another task of this project may be using it at the same time.";

export interface OarRunnerRelease {
  readonly version: string | null;
  readonly autoUpdate: () => RunnerAutoUpdateReport;
}

export interface OarRunnerSelfUpdateControls {
  readonly isIdle: () => boolean;
  readonly activeTaskCount?: () => number;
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
  readonly selfUpdate?: OarRunnerSelfUpdateWiring;
  readonly probeCapabilities: () => Promise<OarPresenceCapabilities>;
  readonly machineTools: MachineToolService;
  readonly desktop?: DesktopController;
  readonly ownBrowser?: OwnBrowserController;
  readonly bindDesktopStateChange?: (onChange: () => void) => void;
  readonly bindOwnBrowserStateChange?: (onChange: () => void) => void;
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
  readonly transcribeEngine?: TranscribeEngine;
  readonly transcribeIdleUnloadMs?: number;
  readonly worker?: Pick<
    OarWorkerMachineStreamOptions,
    'runSession' | 'adapter' | 'sleep' | 'initialBackoffMs' | 'maxBackoffMs'
  >;
  readonly keepAwake?: {
    readonly platform?: NodeJS.Platform;
    readonly pid?: number;
    readonly spawn?: CaffeinateSpawn;
  };
}

export interface OarMachineRunnerHandle {
  readonly machineId: string;
  readonly stream: OarWorkerMachineStreamHandle;
  readonly done: Promise<void>;
  readonly selfUpdateExitCode: number | null;
  dispose(
    reason?: import('@cairn/shared').MachineGoodbyeReason,
    options?: { readonly force?: boolean },
  ): Promise<void>;
}

export interface AccountProbeDirtyOptions {
  readonly vendors?: readonly RunnerAccountVendor[];
  readonly force?: boolean;
}

export interface CachedAccountProber {
  readonly probe: (onLateResolve?: () => void) => Promise<MachineCapabilities['accounts']>;
  readonly markDirty: (options?: AccountProbeDirtyOptions) => void;
  readonly syncObserved?: () => void;
}

export interface DispatcherRef {
  abort: (ev: { type: 'oar.worker.abort'; sessionId: string; runEpoch: number }) => void;
  heldSessions?: () => Array<{
    sessionId: string;
    runEpoch: number;
    phase: string;
    terminal?: boolean;
  }>;
  flushPendingTerminals?: () => Promise<void>;
}

export interface SyncHealthSummary {
  syncedSkillsCount: number;
  syncedMcpCount: number;
  globalInstructionsStatus: 'synced' | 'conflict' | 'none';
  warnings: string[];
}

export interface PendingSyncHealth extends SyncHealthSummary {
  syncedAt: number;
  brokenSymlinks: string[];
}

export interface PresenceController {
  readonly sendPresence: (connectionId: string) => Promise<void>;
  readonly triggerPresenceIfConnected: () => void;
  readonly invalidateCleanupCache: () => void;
  readonly flushPresence: () => Promise<void>;
  readonly stopPresenceTimer: () => void;
  readonly abortInFlightPresence: () => void;
  readonly handleHello: (connectionId: string) => void;
  readonly handleDisconnected: () => void;
  readonly handleShutdown: () => void;
  readonly handleRuntimeReconcile: (desired?: DesiredHarnessVersions) => void;
  readonly recordRuntimeInstallProgress: (runtime: string, raw: unknown) => void;
  readonly getActiveConnectionId: () => string | undefined;
  readonly clearActiveConnectionId: () => string | undefined;
  readonly isServerShutdown: () => boolean;
  readonly setDispatcher: (dispatcher: DispatcherRef) => void;
  readonly isReadyForDispatch: () => boolean;
  readonly waitUntilReady: (options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<boolean>;
  readonly getLanDirectServer: () => LanDirectServer | undefined;
  readonly closeLanDirect: () => Promise<void>;
}

export function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : String(error);
}
