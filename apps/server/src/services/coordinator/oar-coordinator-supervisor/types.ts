import type { HarnessDegradation, RawEvent, Runtime } from '@cairn/oar-runtime';
import type { MessageTokenUsage, SecretBox, UserRecord } from '@cairn/shared';
import type { Logger } from 'pino';
import type { Db } from '../../../db/client.js';
import type { createSubdirAgentsSessionTracker } from '../../memory/subdir-agents-lazyload.js';
import type { OarStreamStore } from '../../oar/oar-stream-store.js';
import type { ProviderCredentialStateMachine } from '../../providers/provider-state-machine.js';
import type { TeamStreamHub } from '../../system/events.js';
import type { CoordinatorMcpDeps, CoordinatorMcpMount } from '../oar-coordinator-mcp.js';
import type {
  CoordinatorHarnessRuntime,
  CoordinatorLifecycleStore,
  CoordinatorRuntimeRegistry,
  ExtractedProviderFailure,
  LiveCoordinatorSession,
} from '../oar-coordinator-runtime.js';
import type { PromptReanchorTracker } from '../prompt-split.js';
import type { ShadowCompactionSlot, ShadowIncrementalTurn } from '../shadow-compaction.js';
import type { createTtftMetricsTracker } from '../ttft-metrics.js';

export type CoordinatorTurnKind =
  | 'user'
  | 'worker_completion'
  | 'ask_user_followup'
  | 'automation_wake';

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
}

export interface CoordinatorTurnResult {
  readonly sessionId: string;
  readonly runtimeSessionId: string;
  readonly runEpoch: number;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly assistantText: string;
  readonly sealedSegments?: readonly string[];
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
  readonly dataDir?: string;
  readonly skillsDir?: string;
  readonly stateMachine?: ProviderCredentialStateMachine;
  readonly registry?: CoordinatorRuntimeRegistry;
  readonly lifecycleStore?: CoordinatorLifecycleStore;
  readonly defaultRuntime?: CoordinatorHarnessRuntime;
  readonly defaultCwd?: string;
  readonly socketDirectory?: string;
  readonly keepaliveTtlMs?: number;
  readonly env?: Record<string, string | undefined>;
  readonly preTtlIdleLeadMs?: number;
  readonly preTtlIdleDelayOverrideMs?: number;
  readonly shadowCompactionTimeoutMs?: number;
  readonly askUserParkMs?: number;
  readonly spuriousInterruptAbortRetryDelayMs?: number;
  readonly logger?: Pick<Logger, 'warn'> & Partial<Pick<Logger, 'info'>>;
  readonly loadAppendSystemPrompt?: AppendSystemPromptLoader;
  readonly mcpPorts?: Pick<
    CoordinatorMcpDeps,
    'memorySearch' | 'memoryWrite' | 'automations' | 'externalMcpServers'
  >;
  readonly connectorBroker?: CoordinatorMcpDeps['connectorBroker'];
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
  readonly route: 'native' | 'handoff';
  readonly trigger: 'context_overflow' | 'context_threshold' | 'idle_pre_ttl';
  readonly flush: 'done' | 'failed' | 'skipped_overflow';
}

export interface CoordinatorHarnessReport {
  readonly runtime: CoordinatorHarnessRuntime;
  readonly droppedOptions: readonly string[];
  readonly degradations: readonly HarnessDegradation[];
  readonly compactions: readonly CoordinatorCompactionRecord[];
}

export const COORDINATOR_MEMORY_FLUSH_PROMPT = [
  '[memory_flush]',
  'This conversation is about to continue in a fresh session that will only see a short handoff.',
  'Save every durable fact, decision or owner preference that is not yet in MEMORY.md with `memory_write`, then reply exactly `<noop/>`.',
].join('\n');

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
  idleCompactTimer: ReturnType<typeof setTimeout> | null;
  backgroundCompactTimer: ReturnType<typeof setTimeout> | null;
  live: LiveCoordinatorSession;
  pendingHandoff: boolean;
  pendingSystemPreamble: string | null;
  pendingToolsChangedNotice: string | null;
  currentToolSnapshot: readonly string[];
  compactDue: boolean;
  shadowCompactDue: boolean;
  shadowCompaction: ShadowCompactionSlot<LiveCoordinatorSession> | null;
  pendingShadowIncrementalTurns: readonly ShadowIncrementalTurn[];
  readonly compactions: CoordinatorCompactionRecord[];
  mcpMount: CoordinatorMcpMount;
  readonly rawEventListeners: Set<(record: RawEvent) => void>;
  readonly providerFailureListeners: Set<(evidence: ExtractedProviderFailure) => void>;
  inFlight: {
    readonly messageId: string | undefined;
    readonly abort: (reason: string) => void;
    readonly sealPreSteerText?: (createdAt: number, steerId: string) => boolean;
    readonly unsuppressStream?: () => void;
    readonly maxSealedAt?: () => number | null;
    readonly noteMinNextCreatedAt?: (at: number) => void;
    readonly refreshActivity?: () => void;
    readonly beginInterruptDelivery?: () => void;
    readonly endInterruptDelivery?: (outcome: {
      readonly landed: 'steered' | 'queued' | 'prompted' | 'rejected';
      readonly promptText?: string;
    }) => void;
  } | null;
  readonly queue: QueuedTurn[];
  processingQueue: boolean;
  steerDeliveries: Promise<void>;
}

export interface NoToolsOarTurnOptions {
  readonly prompt: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly appendSystemPrompt?: string;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly registry?: CoordinatorRuntimeRegistry;
  readonly runtimeOverride?: Runtime;
  readonly env?: Record<string, string>;
}

export interface NoToolsOarTurnResult {
  readonly assistantText: string;
  readonly runtimeSessionId: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly error?: string;
}

/**
 * Stateless, no-tools OAR turn helper for background coordinator turns.
 * Opens a fresh OAR session with `mcpServers: []`, runs one prompt, collects the
 * assistant text, and disposes the session cleanly.
 */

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

export interface SupervisorState {
  readonly deps: OarCoordinatorSupervisorDeps;
  readonly registry: CoordinatorRuntimeRegistry;
  readonly ttftMetrics: ReturnType<typeof createTtftMetricsTracker>;
  readonly lifecycleStore: CoordinatorLifecycleStore;
  readonly defaultRuntime: CoordinatorHarnessRuntime;
  readonly loadAppendSystemPrompt: AppendSystemPromptLoader;
  readonly threads: Map<string, ManagedThreadSession>;
  readonly openingSessions: Map<string, Promise<ManagedThreadSession>>;
  readonly openingTurns: Map<string, OpeningTurnSlot>;
  readonly refreshingTools: Map<string, Promise<void>>;
  readonly pendingDisposals: Map<string, Promise<void>>;
  readonly reanchorTracker: PromptReanchorTracker;
  readonly subdirAgentsTracker: ReturnType<typeof createSubdirAgentsSessionTracker>;
  disposingAll: boolean;
  ops: SupervisorOps;
}
