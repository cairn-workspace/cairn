import type { HostToolDefinition, SpawnOptions, SubagentsOptions } from '@cairn/oar-runtime';
import { SHARED_HELPER_CONSTRAINT_OPEN } from '@cairn/shared';
import type {
  HelperRegistrationResult,
  HelperUpload,
  UploadableSession,
} from '../helper-upload.js';
import type { HelperAccountManagerLike } from './account-inheritance.js';

export const MAX_HELPER_DEPTH = 1;

export const SHARED_READONLY_HELPER_CONSTRAINT = [
  SHARED_HELPER_CONSTRAINT_OPEN,
  'You are running in `workspaceMode: "shared"` on the parent Worker\'s live checkout.',
  'You are strictly read-only: NEVER write, edit, create, delete, stage, commit, or revert any files in this workspace (read/inspect/run read-only checks only).',
  'File-mutation tools are physically disabled where supported; any workspace modification will be automatically detected and reverted.',
].join(' ');

export type HelperWorkspaceMode = 'shared' | 'worktree';

export const DEFAULT_HELPER_WORKSPACE_MODE: HelperWorkspaceMode = 'worktree';
export type HelperSendMode = 'followup' | 'steer' | 'queue';

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type GitExec = (args: readonly string[], cwd: string) => Promise<GitExecResult>;

export type CapturedPathSnapshot =
  | { readonly kind: 'file'; readonly content: Buffer; readonly mode: number }
  | { readonly kind: 'symlink'; readonly target: string }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'dir' };

export interface PorcelainEntry {
  readonly xy: string;
  readonly path: string;
  readonly origPath?: string;
}

export interface GitSnapshot {
  readonly isGitRepo: boolean;
  readonly head: string | null;
  readonly indexTree: string | null;
  readonly status: string;
  readonly entries: readonly PorcelainEntry[];
  readonly trackedPaths: ReadonlySet<string>;
  readonly dirtyFiles: ReadonlyMap<string, CapturedPathSnapshot>;
}

export interface HelperSubagentInfo {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId?: string;
  readonly state?: string;
  readonly turns?: number;
}

export interface HelperSubagentReport {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly turn: number;
  readonly outcome: unknown;
  readonly text: string;
  readonly log?: string;
  readonly endedAt: number;
}

export interface HelperSubagent {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly session?: UploadableSession;
  info(): HelperSubagentInfo;
  send(message: string, mode?: HelperSendMode): Promise<unknown>;
  interrupt(): Promise<unknown>;
  close(): Promise<void>;
}

export type HelperSpawnResult =
  | { readonly kind: 'spawned'; readonly agent: HelperSubagent }
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string };

export type HelperSpawnOptions = SpawnOptions & {
  readonly disallowedTools?: readonly string[];
};

export interface HelperSubagents {
  spawn(options: HelperSpawnOptions): Promise<HelperSpawnResult>;
  get(id: string): HelperSubagent | undefined;
  list(): readonly HelperSubagentInfo[];
  onReport(handler: (report: HelperSubagentReport) => void): () => void;
  close(): Promise<void>;
}

export interface HelperOptionItem {
  readonly runtime: string;
  readonly label?: string;
  readonly models?: readonly string[];
  readonly available?: boolean;
}

export interface HelperReportPayload {
  readonly parentSessionId: string;
  readonly machineId?: string;
  readonly helperId: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly turn: number;
  readonly outcome: unknown;
  readonly text: string;
  readonly log?: string;
  readonly endedAt: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly sharedWrite: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly diffstat?: string;
}

export interface HelperCrewTransport {
  listHelperOptions?(input: {
    readonly parentSessionId: string;
    readonly machineId?: string;
  }): Promise<readonly HelperOptionItem[]>;
  postHelperReport?(report: HelperReportPayload): Promise<void>;
}

export interface CallHelperInput {
  readonly runtime: string;
  readonly task: string;
  readonly name?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly workspaceMode?: HelperWorkspaceMode;
}

export type AdmitHelperResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code?: string };

export type AdmitHelperFn = (
  request: CallHelperInput,
) => Promise<AdmitHelperResult> | AdmitHelperResult;

export interface HelperNextAction {
  readonly tool: 'wait_helpers' | 'merge_helper' | 'send_helper' | 'answer_helper' | 'stop_helper';
  readonly helperId: string;
  readonly reason: string;
  readonly discovery?: 'mcp_search_tools';
}

export type CallHelperResult =
  | {
      readonly ok: true;
      readonly helperId: string;
      readonly sessionId: string;
      readonly state: string;
      readonly workspaceMode: HelperWorkspaceMode;
      readonly branch?: string;
      readonly nextActions: readonly HelperNextAction[];
    }
  | {
      readonly ok: false;
      readonly refused: true;
      readonly code: string;
      readonly reason: string;
    };

export interface SendHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly mode: HelperSendMode;
  readonly result?: unknown;
  readonly error?: string;
}

export interface AnswerHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly answered: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface MergeHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly merged: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly cleanedUp?: boolean;
  readonly conflict?: boolean;
  readonly error?: string;
}

export interface StopHelperResult {
  readonly ok: boolean;
  readonly helperId: string;
  readonly stopped: boolean;
  readonly cleanedUp: boolean;
  readonly error?: string;
}

export interface WaitHelperEntry {
  readonly helperId: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly state: string;
  readonly turn: number;
  readonly outcome?: unknown;
  readonly text?: string;
  readonly endedAt?: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly sharedWrite: boolean;
  readonly branch?: string;
  readonly headSha?: string;
  readonly diffstat?: string;
  readonly pendingQuestion?: string;
}

export interface WaitHelpersResult {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly pendingHelperIds: readonly string[];
  readonly reports: readonly WaitHelperEntry[];
  readonly nextActions: readonly HelperNextAction[];
}

export interface HelperSummary {
  readonly id: string;
  readonly name?: string;
  readonly runtime: string;
  readonly sessionId: string;
  readonly state: string;
  readonly turns: number;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly branch?: string;
  readonly sharedWrite: boolean;
  readonly pendingQuestion?: string;
}

export interface StartedHelper {
  readonly session: UploadableSession;
  readonly runtime: string;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly serverSessionId?: string | undefined;
  readonly stop: () => void;
}

export interface HelperMcpMountConfig {
  readonly directory: string;
  readonly runnerCommand: string;
  readonly runnerArgs?: readonly string[];
  readonly getTools: () => readonly HostToolDefinition[];
  readonly secretNames?: readonly string[];
  readonly forceStdioBridge?: boolean;
}

export interface HelperCrewManagerOptions {
  readonly parentSessionId: string;
  readonly parentCwd: string;
  readonly parentRuntime?: string;
  readonly parentAccountId?: string;
  readonly accounts?: HelperAccountManagerLike;
  readonly machineId?: string;
  readonly depth?: number;
  readonly maxDepth?: number;
  readonly worktreeRoot?: string;
  readonly transport?: HelperCrewTransport;
  readonly helperOptions?: readonly HelperOptionItem[];
  readonly listOptions?: () => Promise<readonly HelperOptionItem[]> | readonly HelperOptionItem[];
  readonly admitHelper?: AdmitHelperFn;
  readonly registerHelper?: (input: {
    readonly runtime: string;
    readonly workspaceMode: HelperWorkspaceMode;
  }) => Promise<HelperRegistrationResult | undefined>;
  readonly waitHelperSlot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<'admitted' | 'cancelled'>;
  readonly reportHelperStatus?: (
    sessionId: string,
    status: 'failed' | 'interrupted',
  ) => Promise<void> | void;
  readonly envForRuntime?: (runtime: string) => Readonly<Record<string, string>> | undefined;
  readonly uploadHelper?: (helper: StartedHelper) => HelperUpload;
  readonly onReport?: (report: HelperReportPayload) => Promise<void> | void;
  readonly onError?: (error: unknown) => void;
  readonly subagentsOptions?: SubagentsOptions;
  readonly createSubagents?: () => HelperSubagents;
  readonly gitExec?: GitExec;
  readonly helperMcp?: HelperMcpMountConfig;
}

export interface TrackedHelper {
  readonly id: string;
  agentId?: string;
  readonly name?: string;
  readonly runtime: string;
  sessionId: string;
  serverSessionId?: string;
  state: string;
  turns: number;
  activeTurn: boolean;
  latestReport?: WaitHelperEntry;
  readonly workspaceMode: HelperWorkspaceMode;
  cwd: string;
  branch?: string;
  worktreePath?: string;
  baseHead?: string;
  baselineSnapshot?: GitSnapshot;
  hasSharedBaselineRef: boolean;
  sharedWrite: boolean;
  pendingQuestion?: string;
  worktreeCleaned: boolean;
  upload?: HelperUpload;
  queuedAbort?: AbortController;
  serverStatusReported?: boolean;
}

export const SHARED_READONLY_ENV_KEY = 'CAIRN_SHARED_READONLY_HELPER';
export const DEFAULT_WAIT_HELPERS_TIMEOUT_MS = 120_000;

export interface HelperCrewHostTarget {
  listHelperOptions(): Promise<readonly HelperOptionItem[]>;
  callHelper(input: CallHelperInput): Promise<CallHelperResult>;
  waitHelpers(helperIds?: readonly string[], timeoutMs?: number): Promise<WaitHelpersResult>;
  sendHelper(helperId: string, message: string, mode?: HelperSendMode): Promise<SendHelperResult>;
  answerHelper(helperId: string, answer: string): Promise<AnswerHelperResult>;
  mergeHelper(helperId: string, cleanup?: boolean): Promise<MergeHelperResult>;
  stopHelper(helperId: string, cleanupWorktree?: boolean): Promise<StopHelperResult>;
  listHelpers(): readonly HelperSummary[];
}

export interface HelperCrewContext {
  readonly parentSessionId: string;
  readonly parentCwd: string;
  readonly machineId?: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly worktreeRoot: string;
  readonly subagents: HelperSubagents;
  readonly gitExec: GitExec;
  readonly transport?: HelperCrewTransport;
  readonly admitHelperCallback?: AdmitHelperFn;
  readonly registerHelperCallback?: HelperCrewManagerOptions['registerHelper'];
  readonly waitHelperSlotCallback?: HelperCrewManagerOptions['waitHelperSlot'];
  readonly reportHelperStatusCallback?: HelperCrewManagerOptions['reportHelperStatus'];
  readonly uploadHelperCallback?: HelperCrewManagerOptions['uploadHelper'];
  readonly onReportCallback?: (report: HelperReportPayload) => Promise<void> | void;
  readonly onErrorCallback?: (error: unknown) => void;
  readonly helpers: Map<string, TrackedHelper>;
  readonly helperMcpCleanups: Array<() => Promise<void> | void>;
  readonly agentIdToHelperId: Map<string, string>;
  readonly earlyReports: Map<string, HelperSubagentReport[]>;
  readonly reportWaiters: Set<() => void>;
  nextQueuedId: number;
  closed: boolean;
  readonly unsubscribeReport: () => void;
  acquireSharedBaseline(): Promise<GitSnapshot>;
  releaseSharedBaseline(restoreIfChanged: boolean): Promise<boolean>;
  enqueueReport(report: HelperSubagentReport): void;
  notifyReportWaiters(): void;
  flushReports(): Promise<void>;
  stopHelper(helperId: string, cleanupWorktree?: boolean): Promise<StopHelperResult>;
  agentFor(helperId: string): HelperSubagent | undefined;
}
