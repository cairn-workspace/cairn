import type { HarnessDegradation, RawEvent } from '@cairn/oar-runtime';
import type { MessageTokenUsage, SecretBox, UserRecord } from '@cairn/shared';
import type {
  createPromptCacheAuditLog,
  PromptPrefixSnapshot,
} from '@cairn/shared/prompt-cache-audit';
import type { Logger } from 'pino';
import type { ProviderCredentialStateMachine } from '../../../accounts/providers/provider-state-machine.js';
import type { Db } from '../../../db/client.js';
import type { createSubdirAgentsSessionTracker } from '../../../memory/subdir-agents-lazyload.js';
import type {
  ShadowCompactionSlot,
  ShadowIncrementalTurn,
  WrittenSummary,
} from '../../../runtime/conversations/shadow-compaction.js';
import type { OarStreamStore } from '../../../runtime/oar/oar-stream-store.js';
import type { TeamStreamHub } from '../../../system/events.js';
import type { CoordinatorMcpDeps, CoordinatorMcpMount } from '../oar-coordinator-mcp.js';
import type {
  CoordinatorHarnessRuntime,
  CoordinatorLifecycleStore,
  CoordinatorRuntimeRegistry,
  ExtractedProviderFailure,
  LiveCoordinatorSession,
} from '../oar-coordinator-runtime.js';
import type { PromptReanchorTracker } from '../prompt-split.js';
import type { createTtftMetricsTracker } from '../ttft-metrics.js';
import type { TopModelsPromptSnapshot } from './top-models-sync.js';

export interface ScratchSession {
  ask(prompt: string): Promise<string | null>;
  close(): Promise<void>;
}

export interface ModelChange {
  readonly from: CoordinatorSessionInput;
  to: CoordinatorSessionInput;
  timer: ReturnType<typeof setTimeout> | null;
  scratch: ScratchSession | null;
  written: WrittenSummary | null;
}

export type CoordinatorTurnKind =
  'user' | 'worker_completion' | 'ask_user_followup' | 'automation_wake';

export interface CoordinatorTurnInput {
  readonly teamId: string;
  readonly threadId: string;
  readonly kind: CoordinatorTurnKind;
  readonly prompt: string;
  readonly ownerMessageIds?: readonly string[];
  readonly messageId?: string;
  readonly projectId?: string | null;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string | null;
  readonly credentialFingerprint?: string;
  readonly cwd?: string;
  readonly suppressTextStream?: boolean;
  readonly voiceMode?: boolean;
  readonly voiceLanguage?: string | null;
}

export interface CoordinatorTurnResult {
  readonly sessionId: string;
  readonly runtimeSessionId: string;
  readonly runEpoch: number;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly assistantText: string;
  readonly sealedSegments?: readonly string[];
  readonly suggestedReplies?: readonly string[];
  readonly droppedSuggestedRepliesCount?: number;
  readonly minReplyCreatedAt?: number;
  readonly tokenUsage?: MessageTokenUsage;
  readonly error?: string;
}

export type AppendSystemPromptLoader = (args: {
  readonly teamId: string;
  readonly threadId: string;
  readonly projectId: string | null;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly cwd?: string;
  readonly voiceMode?: boolean;
  readonly voiceLanguage?: string | null;
}) => Promise<string | null> | string | null;

export interface OarCoordinatorSupervisorDeps {
  readonly db: Db;
  readonly store: OarStreamStore;
  readonly streamsDir: string;
  readonly attachmentsDir: string;
  readonly reposDir?: string;
  readonly machineHub: CoordinatorMcpDeps['machineHub'];
  readonly convHub?: CoordinatorMcpDeps['convHub'];
  readonly hub?: TeamStreamHub;
  readonly user?: UserRecord;
  readonly githubAppIdentity?: CoordinatorMcpDeps['githubAppIdentity'];
  readonly box: SecretBox;
  readonly homeDir?: string | undefined;
  readonly dataDir?: string;
  readonly skillsDir?: string;
  readonly stateMachine?: ProviderCredentialStateMachine;
  readonly registry?: CoordinatorRuntimeRegistry;
  readonly lifecycleStore?: CoordinatorLifecycleStore;
  readonly defaultRuntime?: CoordinatorHarnessRuntime;
  readonly defaultCwd?: string;
  readonly socketDirectory?: string;
  readonly keepaliveTtlMs?: number;
  readonly idleCloseMs?: number;
  readonly idleSweepIntervalMs?: number;
  readonly now?: () => number;
  readonly isThreadBusy?: (threadId: string) => boolean;
  readonly env?: Record<string, string | undefined>;
  readonly modelChangeSettleMs?: number;
  readonly shadowCompactionTimeoutMs?: number;
  readonly askUserParkMs?: number;
  readonly spuriousInterruptAbortRetryDelayMs?: number;
  readonly busyPromptRetryBudgetMs?: number;
  readonly busyPromptRetryDelayMs?: number;
  readonly logger?: Pick<Logger, 'warn'> & Partial<Pick<Logger, 'info'>>;
  readonly loadAppendSystemPrompt?: AppendSystemPromptLoader;
  readonly mcpPorts?: Pick<
    CoordinatorMcpDeps,
    'memorySearch' | 'memoryWrite' | 'automations' | 'externalMcpServers'
  >;
  readonly onMcpToolCall?: CoordinatorMcpDeps['onMcpToolCall'];
}

export interface QueuedTurn {
  readonly id: string;
  readonly messageId: string | undefined;
  readonly kind: CoordinatorTurnKind;
  readonly prompt: string;
  readonly input: CoordinatorTurnInput;
  readonly resolve: (result: CoordinatorTurnResult) => void;
  readonly reject: (error: unknown) => void;
}

export interface CoordinatorCompactionRecord {
  readonly route: 'handoff';
  readonly trigger: 'context_overflow' | 'context_threshold';
  readonly flush: 'done' | 'failed' | 'skipped_overflow';
}

export interface CoordinatorHarnessReport {
  readonly runtime: CoordinatorHarnessRuntime;
  readonly droppedOptions: readonly string[];
  readonly degradations: readonly HarnessDegradation[];
  readonly compactions: readonly CoordinatorCompactionRecord[];
}

export interface ManagedThreadSession {
  readonly teamId: string;
  readonly threadId: string;
  readonly projectId: string | null;
  model: string | undefined;
  effort: string | undefined;
  readonly cwd: string;
  sessionId: string;
  shadowEpochSeq: number;
  readonly runtime: CoordinatorHarnessRuntime;
  credentialFingerprint: string;
  toolsFingerprint: string;
  accountId?: string;
  accountMachineId?: string;
  manualPinnedAccountId?: string;
  accountEnv?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string>>;
  readonly turnLockFile?: string;
  readonly turnPromptRef: { current: string | null };
  readonly turnOwnerMessageIdsRef: { current: readonly string[] };
  readonly turnIdRef: { current: string | null };
  readonly turnProjectIdRef: { current: string | null };
  readonly turnAbortControllerRef: { current: AbortController | null };
  lastUsageTotals?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h: number;
  };
  lastContextTokens?: number;
  lastTurnCacheRead?: number;
  lastTurnCacheWrite?: number;
  lastTurnCacheWrite1h?: number;
  backgroundCompactTimer: ReturnType<typeof setTimeout> | null;
  live: LiveCoordinatorSession;
  pendingHandoff: { readonly since: number | null } | null;
  pendingToolsChangedNotice: string | null;
  currentToolSnapshot: readonly string[];
  openedSystemPrompt: string | null;
  deliveredTopModelsSnapshot: TopModelsPromptSnapshot;
  /** When this session last called a tool, or null. An account can lose its tools at any time. */
  toolCallAt: number | null;
  compactDue: boolean;
  shadowCompactDue: boolean;
  shadowCompaction: ShadowCompactionSlot<LiveCoordinatorSession> | null;
  pendingShadowIncrementalTurns: readonly ShadowIncrementalTurn[];
  lastSettledDecisionAt?: number;
  readonly compactions: CoordinatorCompactionRecord[];
  mcpMount: CoordinatorMcpMount;
  readonly rawEventListeners: Set<(record: RawEvent) => void>;
  readonly providerFailureListeners: Set<(evidence: ExtractedProviderFailure) => void>;
  inFlight: {
    readonly messageId: string | undefined;
    readonly abort: (reason: string) => void;
    readonly replayHeldSinceCut?: () => void;
    readonly sealPreSteerText?: (createdAt: number, steerId: string) => boolean;
    readonly unsuppressStream?: () => void;
    readonly maxSealedAt?: () => number | null;
    readonly noteMinNextCreatedAt?: (at: number) => void;
    readonly refreshActivity?: () => void;
    readonly hasVisibleOutput?: () => boolean;
    readonly unansweredUserPrompts?: () => readonly string[];
    readonly beginInterruptDelivery?: (opts?: {
      readonly cutsIn?: boolean;
      readonly coalesceUnshown?: boolean;
    }) => void;
    readonly endInterruptDelivery?: (outcome: {
      readonly landed: 'steered' | 'queued' | 'prompted' | 'rejected';
      readonly promptText?: string;
      readonly coalescedPrompts?: readonly string[];
    }) => void;
  } | null;
  readonly queue: QueuedTurn[];
  processingQueue: boolean;
  steerDeliveries: Promise<void>;
}

export interface OpeningTurnSlot {
  readonly messageId: string | undefined;
  aborted: boolean;
  reason?: string;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
}

export interface SupervisorOps {
  readonly hasActiveTurn: (threadId: string) => boolean;
  readonly runTurn: (input: CoordinatorTurnInput) => Promise<CoordinatorTurnResult>;
  readonly executeTurn: (
    managed: ManagedThreadSession,
    input: CoordinatorTurnInput,
  ) => Promise<CoordinatorTurnResult>;
  readonly drainQueue: (managed: ManagedThreadSession) => Promise<void>;
  readonly deliverPendingSteers: (
    threadId: string,
    stepId: string,
  ) => Promise<{ steered: boolean }>;
}

export interface CoordinatorSessionInput {
  readonly teamId: string;
  readonly threadId: string;
  readonly projectId?: string | null;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string | null;
  readonly cwd?: string;
}

export interface SupervisorState {
  readonly deps: OarCoordinatorSupervisorDeps;
  readonly registry: CoordinatorRuntimeRegistry;
  readonly ttftMetrics: ReturnType<typeof createTtftMetricsTracker>;
  readonly cacheAudit: ReturnType<typeof createPromptCacheAuditLog>;
  readonly lastCacheAuditSnapshotByThread: Map<string, PromptPrefixSnapshot>;
  readonly lifecycleStore: CoordinatorLifecycleStore;
  readonly defaultRuntime: CoordinatorHarnessRuntime;
  readonly loadAppendSystemPrompt: AppendSystemPromptLoader;
  readonly threads: Map<string, ManagedThreadSession>;
  readonly openingSessions: Map<string, Promise<ManagedThreadSession>>;
  readonly openingTurns: Map<string, OpeningTurnSlot>;
  readonly refreshingTools: Map<string, Promise<void>>;
  readonly pendingDisposals: Map<string, Promise<void>>;
  readonly modelChanges: Map<string, ModelChange>;
  readonly scratchSessions: Set<{ close(): Promise<void> }>;
  readonly lastActiveBySession: WeakMap<ManagedThreadSession, number>;
  idleEvictionTimer: ReturnType<typeof setInterval> | null;
  readonly reanchorTracker: PromptReanchorTracker;
  readonly subdirAgentsTracker: ReturnType<typeof createSubdirAgentsSessionTracker>;
  disposingAll: boolean;
  ops: SupervisorOps;
}
