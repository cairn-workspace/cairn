import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Cursor } from '@botiverse/oar';
import {
  acpToolCallBudgetMs,
  BUILTIN_MANAGED_BROWSER_TOOL_NAMES,
  builtinMcpConflictKind,
  CLIENT_ERROR_CODES,
  type HarnessRuntime,
  type MachineOarSessionStatusBody,
  type MachineOarWorkerEvent,
  redactSecrets,
  type StreamRecordInput,
} from '@cairn/shared';

export const VERIFIER_DISALLOWED_TOOLS = [
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'replace_in_file',
  'str_replace_editor',
  'call_helper',
  'send_helper',
  'merge_helper',
  'stop_helper',
] as const;

export const VERIFIER_READONLY_TOOLS = VERIFIER_DISALLOWED_TOOLS;

import { resolveOarHarnessRuntime } from './harness-registry.js';
import {
  type OarBufferedRecord,
  type OarUnackedSpool,
  OarWorkerLifecycle,
  type OarWorkerLifecycleOptions,
  type WorkerLifecycleClock,
  type WorkerLifecycleState,
  type WorkerLifecycleTransition,
  type WorkerPersistedState,
  type WorkerSessionHandle,
} from './lifecycle.js';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type CredentialFreeMcpServerSpec,
  type HostToolDefinition,
  type HostToolsBridge,
  type HttpHostToolsBridge,
  startHostToolsBridge,
  startHttpHostToolsBridge,
  supportsHttpMcpHostTools,
} from './mcp.js';
import { outputLimitStop } from './output-limit.js';
import {
  isTerminalOarAppendError,
  type OarAppendRecords,
  type OarPumpSleep,
  OarStreamRecordPump,
} from './record-pump.js';
import {
  type AnswerQuestionOutcome,
  type AvailableInstallation,
  antigravityRuntime,
  type CompactionOptions,
  type ContextBreakdown,
  type DeliverMergeInput,
  type DeliverMergeResult,
  type DeliverOptions,
  type InputImage,
  type InstallationSnapshot,
  type McpStartupStatus,
  ModelConfirmationError,
  type ModelRequest,
  mcpStartupOf,
  type OpenStep,
  observeStalls,
  openVoyage,
  type PromptOptions,
  type RawEvent,
  type RefusedSessionOptions,
  ResumeCwdError,
  type Runtime,
  RuntimeFailureError,
  type Session,
  type SessionFork,
  SessionNotFoundError,
  type SessionOptions,
  SessionUnavailableError,
  type SideQuestionOptions,
  type SideQuestionResult,
  type StallInfo,
  UnsupportedOptionError,
  type UserQuestionAnswer,
  type VoyageRecorder,
} from './runtimes.js';
import { oarWorkerSessionOptions } from './session-options.js';
import { CAIRN_BUILTIN_SKILL_INSTRUCTIONS } from './skills/index.js';
import { type LazyStdioMcp, lazyStdioMcp, type StdioMcpServerSpec } from './stdio-mcp-proxy.js';
import {
  classifyOarFailureClass,
  mapOarRawEvent,
  type OarStreamRecordPart,
} from './stream-mapper.js';

export const CAIRN_WORKER_DELIVERY_INSTRUCTIONS = [
  'Before finishing, lightly verify what you produced using whatever check is already handy in this environment (run a focused check/test, open or render the page, or export key slides/pages as preview images to check layout); if no check exists or unrelated errors predate your work, do not get stuck—state honestly what you verified.',
  'Hand back natural proof alongside your work: call `attach_file` on generated deliverables (PPTX, XLSX, DOCX, PDF, HTML, etc.) and visual verification images (screenshots or slide/page previews) so Cairn surfaces them directly in chat; include brief actual command/data output in your final reply for code or data tasks; attach nothing extra for plain text answers.',
  'When delivering a prototype, options, or proposal that waits for the owner to choose or approve before proceeding, call `attach_file` first and then `ask_user` (or end your final reply with `NEEDS_OWNER: <what the owner should decide>`) so the task stays waiting for the owner instead of closing as finished.',
  'Before committing or finishing, silently remove any temporary or untracked test artifacts you created (such as summary.json, .pytest_cache, coverage dumps, or temp logs) so git status stays clean and never mention internal artifact cleanup in user-facing output.',
].join(' ');

export interface OarWorkerInput {
  readonly text: string;
  readonly clientMessageId?: string;
  readonly images?: readonly InputImage[];
  readonly interrupt?: boolean;
  readonly maxWaitMs?: number;
}

/** Structural input queue supplied by the host; the core never depends on daemon transport code. */
export interface OarWorkerInputQueue {
  next(): Promise<OarWorkerInput | null>;
}

/**
 * Owner input the run consumes across turns. A cancelled wait never swallows a later input,
 * and an input that raced a terminal is handed back so a warm follow-up still receives it.
 */
export class OarWorkerInputSource {
  private readonly held: OarWorkerInput[] = [];
  private readonly waiters: Array<(value: OarWorkerInput | null) => void> = [];
  private done = false;

  constructor(private readonly inner: OarWorkerInputQueue) {
    void this.pull().catch(() => {
      this.done = true;
      for (const waiter of this.waiters.splice(0)) waiter(null);
    });
  }

  private async pull(): Promise<void> {
    for (;;) {
      const item = await this.inner.next();
      if (item === null) {
        this.done = true;
        for (const waiter of this.waiters.splice(0)) waiter(null);
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter(item);
      else this.held.push(item);
    }
  }

  /** The next input, or null once the queue closes or `cancel` settles first. */
  nextUnless(cancel: Promise<unknown>): Promise<OarWorkerInput | null> {
    const held = this.held.shift();
    if (held !== undefined) return Promise.resolve(held);
    if (this.done) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      const onCancel = (): void => {
        const index = this.waiters.indexOf(resolve);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        resolve(null);
      };
      void cancel.then(onCancel, onCancel);
    });
  }

  putBack(input: OarWorkerInput): void {
    this.held.unshift(input);
  }
}

export { buildCredentialFreeMcpServers } from './mcp.js';
export { OarStreamRecordPump } from './record-pump.js';
export { mapOarRawEvent } from './stream-mapper.js';

/** What the worker loop reads off a control call; an OAR `ControlOutcome` satisfies it. */
export type OarControlOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'rejected'; readonly code: string; readonly reason: string };

/** What the worker loop reads off a delivery; an OAR `DeliverResult` satisfies it. */
export type OarDeliverResult =
  | {
      readonly landed: 'prompted' | 'steered' | 'queued';
      readonly inputId: string;
      readonly result: OarControlOutcome;
    }
  | {
      readonly landed: 'rejected';
      readonly inputId: string;
      readonly code: string;
      readonly reason: string;
    };

/** The terminal state a runtime session reports for its root turn. */
export type OarSessionTerminal = {
  readonly status: 'completed' | 'failed';
  readonly error?: string;
};

export interface OarRuntimeSession {
  readonly id: string;
  readonly capabilities?: { readonly images?: boolean };
  rawEvents(observer: (record: RawEvent) => void, cursor?: Cursor): () => void;
  /**
   * A runtime that is not an OAR record stream (the generic ACP adapter) emits stream parts and its
   * own terminal directly; the worker loop then subscribes here instead of `rawEvents`.
   */
  streamParts?(
    observer: (parts: readonly OarStreamRecordPart[], terminal?: OarSessionTerminal) => void,
  ): () => void;
  prompt(input: string, options?: PromptOptions): Promise<OarControlOutcome>;
  /** The OAR delivery face: prompt when idle, steer or queue the running turn (contract: prompt rejects busy while running). */
  deliver(input: string, options?: DeliverOptions): Promise<OarDeliverResult>;
  /** Withdraw a runtime-queued input before it is sent (OAR S3). Present only where OAR holds the queue. */
  withdraw?(inputId: string): Promise<OarControlOutcome>;
  compact?(
    options?: CompactionOptions,
  ): Promise<{ readonly kind: string; readonly reason?: string }>;
  contextBreakdown?(): Promise<ContextBreakdown | null>;
  lastModelRequest?(): Promise<ModelRequest | null>;
  answerQuestion?(requestId: string, answer: UserQuestionAnswer): Promise<AnswerQuestionOutcome>;
  setModel?(model: string): Promise<OarControlOutcome>;
  setEffort?(effort: string): Promise<OarControlOutcome>;
  steer?(input: string): Promise<OarControlOutcome>;
  stopTask?(taskId: string): Promise<OarControlOutcome>;
  abort(): Promise<OarControlOutcome>;
  dispose(): Promise<void>;
}

export type OarWorkerControlTerminal = {
  readonly status: 'failed';
  readonly error: string;
};

function controlDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export class OarWorkerControl {
  private session: OarRuntimeSession | undefined;
  private abortRequested = false;
  private abortStarted = false;
  private disposeRequested = false;
  private disposeStarted = false;
  private terminalSettled = false;
  private terminalStateValue: OarWorkerControlTerminal | undefined;
  private sessionClosed = false;
  private readonly abortDeferred = controlDeferred<OarControlOutcome>();
  private readonly disposeDeferred = controlDeferred<void>();
  private readonly terminalDeferred = controlDeferred<OarWorkerControlTerminal>();
  readonly terminal = this.terminalDeferred.promise;
  private warmIdleValue = false;

  /** True while the run holds a finished session warm, waiting for a follow-up or its keepalive. */
  get warmIdle(): boolean {
    return this.warmIdleValue;
  }

  setWarmIdle(warm: boolean): void {
    this.warmIdleValue = warm;
  }

  private warmForbiddenValue = false;

  /** True once the host is shutting down: a finished turn settles instead of being held warm. */
  get warmForbidden(): boolean {
    return this.warmForbiddenValue;
  }

  forbidWarm(): void {
    this.warmForbiddenValue = true;
  }

  get terminalState(): OarWorkerControlTerminal | undefined {
    return this.terminalStateValue;
  }

  /** True once the server refused this `(sessionId, runEpoch)` as closed. */
  get closed(): boolean {
    return this.sessionClosed;
  }

  /**
   * The server closed this session: stop it once. Abort the live turn when the runtime is
   * attached; otherwise there is nothing to abort and the control disposes.
   */
  stopClosed(): void {
    this.sessionClosed = true;
    if (this.session === undefined) void this.dispose().catch(() => {});
    else void this.abort().catch(() => {});
  }

  /** A terminal status answered with `session_closed` is delivered; only record the closure. */
  noteClosed(): void {
    this.sessionClosed = true;
  }

  attach(session: OarRuntimeSession): void {
    this.session = session;
    if (this.abortRequested) this.startAbort();
    if (this.disposeRequested) this.startDispose();
  }

  abort(): Promise<OarControlOutcome> {
    this.abortRequested = true;
    this.settleTerminal();
    this.startAbort();
    return this.abortDeferred.promise;
  }

  dispose(): Promise<void> {
    this.disposeRequested = true;
    this.settleTerminal();
    this.startDispose();
    return this.disposeDeferred.promise;
  }

  async stopTask(taskId: string): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.stopTask === undefined) {
      throw new Error('the live worker session does not support stopping an individual task');
    }
    return session.stopTask(taskId);
  }

  /** Withdraw a queued input from the live OAR runtime session (OAR S3). */
  async withdraw(clientMessageIdOrInputId: string): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.withdraw === undefined) {
      return {
        kind: 'rejected',
        code: 'unsupported',
        reason: 'the live worker session does not support withdrawing queued inputs',
      };
    }
    const inputId = UUID_RE.test(clientMessageIdOrInputId)
      ? clientMessageIdOrInputId
      : runtimeInputIdForClientMessage(clientMessageIdOrInputId);
    return session.withdraw(inputId);
  }

  async compact(
    options?: CompactionOptions,
  ): Promise<{ readonly kind: string; readonly reason?: string }> {
    const session = this.session;
    if (session?.compact === undefined) {
      return {
        kind: 'failed',
        reason: 'the live worker session does not support manual compaction',
      };
    }
    return session.compact(options);
  }

  async contextBreakdown(): Promise<ContextBreakdown | null> {
    const session = this.session;
    if (session?.contextBreakdown === undefined) return null;
    return session.contextBreakdown();
  }

  async lastModelRequest(): Promise<ModelRequest | null> {
    const session = this.session;
    if (session?.lastModelRequest === undefined) return null;
    return session.lastModelRequest();
  }

  async answerQuestion(
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome> {
    const session = this.session;
    if (session?.answerQuestion === undefined) {
      return {
        kind: 'rejected',
        requestId,
        code: 'unsupported',
        reason: 'the live worker session does not support host-answered user questions',
      };
    }
    return session.answerQuestion(requestId, answer);
  }

  async setModel(model: string): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.setModel === undefined) {
      return {
        kind: 'rejected',
        code: 'unsupported',
        reason: 'the live worker session does not support hot model switching; reopen required',
      };
    }
    return session.setModel(model);
  }

  async setEffort(effort: string): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.setEffort === undefined) {
      return {
        kind: 'rejected',
        code: 'unsupported',
        reason: 'the live worker session does not support hot effort switching; reopen required',
      };
    }
    return session.setEffort(effort);
  }

  private settleTerminal(): void {
    if (this.terminalSettled) return;
    this.terminalSettled = true;
    this.terminalStateValue = {
      status: 'failed',
      error: 'the worker session was aborted by the server',
    };
    this.terminalDeferred.resolve(this.terminalStateValue);
  }

  private startAbort(): void {
    if (!this.abortRequested || this.abortStarted || this.session === undefined) return;
    this.abortStarted = true;
    try {
      void this.session.abort().then(this.abortDeferred.resolve, this.abortDeferred.reject);
    } catch (error) {
      this.abortDeferred.reject(error);
    }
  }

  private startDispose(): void {
    if (!this.disposeRequested || this.disposeStarted || this.session === undefined) return;
    this.disposeStarted = true;
    try {
      void this.session.dispose().then(this.disposeDeferred.resolve, this.disposeDeferred.reject);
    } catch (error) {
      this.disposeDeferred.reject(error);
    }
  }
}

export interface OarRuntimeClient {
  probeInstallation(): Promise<InstallationSnapshot>;
  openSession(
    installation: AvailableInstallation,
    options: SessionOptions,
  ): Promise<OarRuntimeSession>;
}

function wrapOarRuntime(
  runtime: Pick<Runtime, 'installation' | 'session'>,
  label: string,
): OarRuntimeClient {
  return {
    async probeInstallation() {
      if (!runtime.installation) {
        throw new Error(`the ${label} runtime has no installation probe`);
      }
      return runtime.installation();
    },
    openSession(installation, options) {
      return runtime.session(installation, options);
    },
  };
}

export function createBotiverseAntigravityClient(
  runtime: Pick<Runtime, 'installation' | 'session'> = antigravityRuntime,
): OarRuntimeClient {
  return wrapOarRuntime(runtime, 'antigravity');
}

export { resolveDefaultPiRuntime } from './harness-registry.js';

export interface CreateOarRuntimeClientOptions {
  readonly piRuntime?: Runtime;
  readonly acpClient?: OarRuntimeClient;
  readonly runtimes?: Readonly<Partial<Record<Exclude<HarnessRuntime, 'acp'>, Runtime>>>;
}

export function createOarRuntimeClientFor(
  runtime: HarnessRuntime = 'antigravity',
  opts?: CreateOarRuntimeClientOptions,
): OarRuntimeClient {
  if (runtime === 'acp') {
    if (opts?.acpClient === undefined) {
      throw new Error("OAR runtime 'acp' needs the host's ACP client (opts.acpClient)");
    }
    return opts.acpClient;
  }
  return wrapOarRuntime(resolveOarHarnessRuntime(runtime, opts), runtime);
}

export type OarWorkerLifecycleBindingOptions = Omit<
  OarWorkerLifecycleOptions,
  'sessionId' | 'handle' | 'reopen'
> & {
  readonly sessionId: string;
  /**
   * Durable worker state captured before the daemon stopped (`snapshot()` / the `persist`
   * callback); re-entry restores the epoch, epoch-local oarSeq high-water mark, native id,
   * and ack watermark. Explicit `initial*` options take precedence over it.
   */
  readonly persistedState?: WorkerPersistedState;
  /** Reopens the persisted native session on resume; the new session must keep its id. */
  readonly reopenSession?: (
    nativeSessionId: string,
  ) => Promise<OarRuntimeSession> | OarRuntimeSession;
};

function oarWorkerSessionHandle(session: OarRuntimeSession): WorkerSessionHandle {
  return { nativeSessionId: session.id, dispose: () => session.dispose() };
}

/**
 * Binds an opened OAR runtime session to the 3-stage worker lifecycle so
 * `warm_idle` / `dispose` / `resume` epoch progression drives the same native
 * session the adapter streams from, without changing `runOarWorkerSession`.
 */
export function createOarWorkerLifecycle(
  session: OarRuntimeSession,
  options: OarWorkerLifecycleBindingOptions,
): OarWorkerLifecycle {
  const { reopenSession, persistedState, ...lifecycleOptions } = options;
  // Map the durable restart snapshot onto the lifecycle's `initial*` options. Spreading the
  // caller's options last keeps explicit overrides (and callers that omit the snapshot) intact.
  const restored: Partial<OarWorkerLifecycleOptions> =
    persistedState === undefined
      ? {}
      : {
          initialEpoch: persistedState.runEpoch,
          initialNextOarSeq: persistedState.nextOarSeq,
          initialNativeSessionId: persistedState.nativeSessionId,
          initialLastAckedGlobalSeq: persistedState.lastAckedGlobalSeq,
          // A restart snapshot that stopped in `warm_idle`/`disposed` must restore that phase
          // so re-entry can reuse the live session or resume past its cleanup. Callers that pass
          // an explicit `initialState` (spread last) still override it.
          ...(persistedState.phase !== undefined ? { initialState: persistedState.phase } : {}),
          ...(persistedState.cleanupPending !== undefined
            ? { initialCleanupPending: persistedState.cleanupPending }
            : {}),
        };
  return new OarWorkerLifecycle({
    ...restored,
    ...lifecycleOptions,
    handle: oarWorkerSessionHandle(session),
    ...(reopenSession !== undefined
      ? {
          reopen: async (nativeSessionId: string) =>
            oarWorkerSessionHandle(await reopenSession(nativeSessionId)),
        }
      : {}),
  });
}

export type OarWorkerRunInput = Omit<MachineOarWorkerEvent, 'type' | 'runtime'> & {
  readonly runtime?: HarnessRuntime;
  readonly cwd?: string;
  readonly role?: 'worker' | 'verifier';
  readonly promptImages?: readonly InputImage[];
  /** Optional human-readable task/session name surfaced in native runtime UIs (OAR O7). */
  readonly name?: string;
};

export type OarReportSessionStatus = (input: MachineOarSessionStatusBody) => Promise<unknown>;

export interface OarWorkerHostToolsLive {
  /** Current lifecycle epoch, read when a host tool posts rather than when the bridge opens. */
  readonly runEpoch: () => number;
  /** True once the server refused this session; tools must stop posting. */
  readonly isClosed: () => boolean;
  /** A host-tool request was refused as closed; abort the live turn once. */
  readonly onSessionClosed: () => void;
  readonly onDispose?: (cleanup: () => Promise<void> | void) => void;
}

export interface OarWorkerHostToolsBridgeOptions {
  /** Runner-private directory that will hold the 0600 host-tools socket. */
  readonly directory: string;
  readonly tools?: readonly HostToolDefinition[];
  /** Builds session-bound tools after the dispatched worker facts (notably cwd) are known. */
  readonly createTools?: (
    input: OarWorkerRunInput & { readonly cwd: string },
    live: OarWorkerHostToolsLive,
  ) => Promise<readonly HostToolDefinition[]> | readonly HostToolDefinition[];
  /** Runner executable the runtime spawns, e.g. `cairn`. */
  readonly runnerCommand: string;
  /** Arguments before the fixed `--socket <path>` pair; defaults to `["mcp-bridge"]`. */
  readonly runnerArgs?: readonly string[];
  readonly serverName?: string;
  readonly instructions?: string;
  /** Force the Unix-socket stdio bridge even for runtimes that support OAR's native HTTP MCP bridge. */
  readonly forceStdioBridge?: boolean;
}

/** The live runtime context a durable `reopenSession` needs to reopen a persisted native id. */
export interface OarWorkerReopenContext {
  readonly client: OarRuntimeClient;
  readonly installation: AvailableInstallation;
  readonly sessionOptions: SessionOptions;
  readonly input: OarWorkerRunInput;
}

/**
 * Durable lifecycle wiring for `runOarWorkerSession`. Supplying it makes the run restore a
 * persisted epoch/watermark, persist snapshots on every phase transition, and re-enter a
 * warm-idle or disposed worker instead of cold-starting a fresh one.
 */
export interface OarWorkerLifecycleAdapterOptions {
  readonly keepaliveTtlMs?: number;
  readonly clock?: WorkerLifecycleClock;
  readonly persist?: (state: WorkerPersistedState) => void;
  readonly cleanupDescendants?: (nativeSessionId: string) => Promise<void> | void;
  /** Reopens the persisted native session on a disposed re-entry. */
  readonly reopenSession?: (
    nativeSessionId: string,
    context: OarWorkerReopenContext,
  ) => Promise<OarRuntimeSession> | OarRuntimeSession;
  /**
   * Per-session snapshot lookup. A single daemon-wide adapter handles many worker sessions;
   * this lets each run restore its own durable state without a fake per-run injection.
   */
  readonly stateForSession?: (sessionId: string) => WorkerPersistedState | undefined;
  /** Durable unacked-record lookup paired with `stateForSession`. */
  readonly unackedBufferFor?: (sessionId: string) => readonly OarBufferedRecord[];
  readonly unackedSpoolFor?: (sessionId: string) => OarUnackedSpool;
  /** Durable snapshot captured before the daemon stopped; takes precedence over `stateForSession`. */
  readonly persistedState?: WorkerPersistedState;
  /** Epoch for a fresh (non-restored) run; defaults to the dispatched `runEpoch`. */
  readonly initialEpoch?: number;
  readonly lastAckedGlobalSeq?: number;
  readonly unackedBuffer?: readonly OarBufferedRecord[];
  readonly initialState?: WorkerLifecycleState;
  readonly onTransition?: (transition: WorkerLifecycleTransition) => void;
}

export interface OarWorkerTerminalStreamContext {
  readonly input: OarWorkerRunInput;
  readonly status: 'completed' | 'failed';
  readonly error?: string;
}

export interface OarWorkerAdapterOptions {
  readonly createClient?: (runtime?: HarnessRuntime) => OarRuntimeClient;
  readonly append: OarAppendRecords;
  readonly reportStatus: OarReportSessionStatus;
  /**
   * Records owned by the host that must be durable before the terminal status.
   * They are enqueued through the same epoch-local pump as runtime output; if
   * producing or flushing them fails, the terminal status is not reported.
   */
  readonly terminalStreamRecords?: (
    context: OarWorkerTerminalStreamContext,
  ) => Promise<readonly OarStreamRecordPart[]> | readonly OarStreamRecordPart[];
  readonly mcpServers?: readonly CredentialFreeMcpServerSpec[];
  /** Start a runner-private host-tools bridge and pass its credential-free stdio entry to `open`. */
  readonly hostToolsBridge?: OarWorkerHostToolsBridgeOptions;
  readonly appendBatchSize?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly sleep?: OarPumpSleep;
  readonly inputs?: OarWorkerInputQueue;
  readonly control?: OarWorkerControl;
  readonly resolveRuntimeEnv?: (input: {
    runtime: HarnessRuntime;
    accountId: string | undefined;
    sessionId: string;
    runEpoch: number;
    dispatchedEnv?: Readonly<Record<string, string>>;
  }) => Promise<Readonly<Record<string, string>>>;
  readonly resolveStdioMcpServers?: (input: {
    sessionId: string;
    runEpoch: number;
  }) => Promise<readonly StdioMcpServerSpec[]>;
  /** Optional durable lifecycle state; without it the run still drives the lifecycle in memory. */
  readonly lifecycle?: OarWorkerLifecycleAdapterOptions;
  readonly onOpenStep?: (step: OpenStep) => void;
  readonly onMcpStartupFailure?: (failures: ReadonlyMap<string, McpStartupStatus>) => void;
  readonly stallAfterMs?: number;
  readonly onStall?: (info: StallInfo) => void;
  readonly voyagePath?: string;
}

export const DEFAULT_OAR_STALL_AFTER_MS = 120_000;

export interface OarWorkerRunResult {
  readonly status: 'completed' | 'failed';
  readonly runtimeSessionId: string | null;
  readonly error?: string;
  readonly unackedRecords: readonly StreamRecordInput[];
  readonly lastForkAnchor?: string;
}

type TerminalState = {
  readonly status: 'completed' | 'failed';
  readonly error?: string;
};

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

function defaultStatusSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function reportStatusWithRetry(
  reportStatus: OarReportSessionStatus,
  input: MachineOarSessionStatusBody,
  options: Pick<OarWorkerAdapterOptions, 'retryBaseMs' | 'retryMaxMs' | 'sleep'>,
): Promise<unknown> {
  let backoff = options.retryBaseMs ?? 100;
  const retryMaxMs = options.retryMaxMs ?? 2_000;
  const sleep = options.sleep ?? defaultStatusSleep;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await reportStatus(input);
    } catch (error) {
      if (isTerminalOarAppendError(error) || attempt === 19) throw error;
      await sleep(backoff);
      backoff = Math.min(Math.max(backoff * 2, 1), retryMaxMs);
    }
  }
  return undefined;
}

const TRANSIENT_CONNECTION_ERROR_RE =
  /\b(?:connection closed|econnreset|econnrefused|epipe|socket hang up|other side closed|fetch failed|und_err_socket)\b/i;

const DEFAULT_TRANSIENT_OPEN_MAX_ATTEMPTS = 3;

export interface TransientOpenRetryOptions {
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly sleep?: OarPumpSleep;
  readonly maxAttempts?: number;
  readonly isAborted?: () => boolean;
}

export function isTransientConnectionError(error: unknown): boolean {
  if (
    error instanceof UnsupportedOptionError ||
    error instanceof SessionNotFoundError ||
    error instanceof SessionUnavailableError ||
    error instanceof ResumeCwdError ||
    error instanceof ModelConfirmationError ||
    error instanceof RuntimeFailureError
  ) {
    return false;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return false;
  }
  const message = messageOf(error);
  if (TRANSIENT_CONNECTION_ERROR_RE.test(message)) return true;
  if (error instanceof Error && error.cause !== undefined) {
    return TRANSIENT_CONNECTION_ERROR_RE.test(messageOf(error.cause));
  }
  return false;
}

async function retryTransientRuntimeOpen<T>(
  operation: () => T | Promise<T>,
  options?: TransientOpenRetryOptions,
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_TRANSIENT_OPEN_MAX_ATTEMPTS);
  let backoff = options?.retryBaseMs ?? 100;
  const retryMaxMs = options?.retryMaxMs ?? 2_000;
  const sleep = options?.sleep ?? defaultStatusSleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= maxAttempts ||
        options?.isAborted?.() === true ||
        !isTransientConnectionError(error)
      ) {
        throw error;
      }
      await sleep(backoff);
      if (options?.isAborted?.() === true) {
        throw error;
      }
      backoff = Math.min(Math.max(backoff * 2, 1), retryMaxMs);
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const OPTIONAL_REFUSABLE_OPTIONS: ReadonlySet<string> = new Set<keyof SessionOptions>([
  'appendSystemPrompt',
  'endTurnProcessesOnAbort',
  'nativeMemoryDefault',
  'name',
  'sessionLogUpload',
  'userQuestions',
  'modelRequests',
  'effort',
  'effortFallback',
  'serviceTierFallback',
  'resumeCwdPageTimeoutMs',
]);

export interface OarSessionErrorClassification {
  readonly code:
    | 'session_not_found'
    | 'session_unavailable'
    | 'resume_cwd_mismatch'
    | 'model_confirmation_failed'
    | 'runtime_failure'
    | 'unknown';
  readonly reason?: string;
  readonly recoverableByColdOpen: boolean;
  readonly message: string;
}

/**
 * Classify OAR R15 typed session errors so resume/open paths react structurally
 * instead of matching fragile error strings.
 */
export function classifyOarSessionError(error: unknown): OarSessionErrorClassification {
  const message = messageOf(error);
  if (error instanceof SessionNotFoundError) {
    return {
      code: CLIENT_ERROR_CODES.sessionNotFound,
      reason: 'not_found',
      recoverableByColdOpen: true,
      message,
    };
  }
  if (error instanceof SessionUnavailableError) {
    return {
      code: 'session_unavailable',
      reason: error.reason,
      recoverableByColdOpen: error.reason !== 'in_use',
      message,
    };
  }
  if (error instanceof ResumeCwdError) {
    return {
      code: 'resume_cwd_mismatch',
      reason: error.reason,
      recoverableByColdOpen: true,
      message,
    };
  }
  if (error instanceof ModelConfirmationError) {
    return {
      code: 'model_confirmation_failed',
      reason: 'model_mismatch',
      recoverableByColdOpen: false,
      message,
    };
  }
  if (error instanceof RuntimeFailureError) {
    return {
      code: 'runtime_failure',
      reason: error.code ?? error.failure,
      recoverableByColdOpen: false,
      message,
    };
  }
  return {
    code: 'unknown',
    recoverableByColdOpen: true,
    message,
  };
}

export const DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS = 5_000;

export function mergeDeliveredInputs(inputs: readonly DeliverMergeInput[]): DeliverMergeResult {
  const combinedText = inputs.map((item) => item.input).join('\n\n');
  const images = inputs.flatMap((item) => item.images ?? []);
  return {
    input: combinedText,
    ...(images.length > 0 ? { images } : {}),
  };
}

export function buildInterruptDeliverOptions(args?: {
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
  readonly maxWaitMs?: number;
  readonly merge?: (inputs: readonly DeliverMergeInput[]) => DeliverMergeResult;
}): DeliverOptions {
  return {
    when: 'interrupt',
    maxWaitMs: args?.maxWaitMs ?? DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS,
    merge: args?.merge ?? mergeDeliveredInputs,
    ...(args?.inputId !== undefined ? { inputId: args.inputId } : {}),
    ...(args?.images !== undefined && args.images.length > 0 ? { images: args.images } : {}),
  };
}

export type OarSessionForkResult =
  | {
      readonly ok: true;
      readonly session: OarRuntimeSession;
      readonly droppedOptions: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: 'fork_unsupported';
      readonly reason: string;
    };

export async function forkOarRuntimeSession(args: {
  readonly client: OarRuntimeClient;
  readonly installation: AvailableInstallation;
  readonly sourceSessionId: string;
  readonly baseOptions: SessionOptions;
  readonly through?: string;
  readonly refusedSessionOptions?: RefusedSessionOptions;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly sleep?: OarPumpSleep;
}): Promise<OarSessionForkResult> {
  if (args.refusedSessionOptions?.fork !== undefined) {
    return {
      ok: false,
      code: 'fork_unsupported',
      reason: args.refusedSessionOptions.fork,
    };
  }
  const fork: SessionFork = args.through !== undefined ? { through: args.through } : {};
  const forkOptions: SessionOptions = {
    ...args.baseOptions,
    resume: args.sourceSessionId,
    fork,
  };
  const droppedOptions: string[] = [];
  try {
    const session = await openOarRuntimeSession(
      args.client,
      args.installation,
      forkOptions,
      (parts) => {
        for (const part of parts) {
          const option = (part.payload as { option?: unknown }).option;
          if (typeof option === 'string') droppedOptions.push(option);
        }
      },
      {
        retry: {
          ...(args.retryBaseMs !== undefined ? { retryBaseMs: args.retryBaseMs } : {}),
          ...(args.retryMaxMs !== undefined ? { retryMaxMs: args.retryMaxMs } : {}),
          ...(args.sleep !== undefined ? { sleep: args.sleep } : {}),
        },
      },
    );
    return { ok: true, session, droppedOptions };
  } catch (error) {
    if (error instanceof UnsupportedOptionError && error.option === 'fork') {
      return {
        ok: false,
        code: 'fork_unsupported',
        reason: messageOf(error),
      };
    }
    throw error;
  }
}

export function verifierDisallowedToolsForRuntime(
  runtime: HarnessRuntime,
  requested?: readonly string[],
  useBuiltInRuntime = true,
): {
  readonly disallowedTools: string[] | undefined;
  readonly preDroppedReason?: string;
} {
  const merged = [...new Set([...(requested ?? []), ...VERIFIER_DISALLOWED_TOOLS])];
  const refusedReason = !useBuiltInRuntime
    ? undefined
    : runtime === 'acp'
      ? 'ACP adapter does not enforce tool denylists'
      : resolveOarHarnessRuntime(runtime)?.refusedSessionOptions?.disallowedTools;
  if (typeof refusedReason === 'string' && refusedReason.trim() !== '') {
    return { disallowedTools: undefined, preDroppedReason: refusedReason };
  }
  return { disallowedTools: merged };
}

export async function openOarRuntimeSession(
  client: OarRuntimeClient,
  installation: AvailableInstallation,
  options: SessionOptions,
  onLifecycleDrop: (parts: readonly OarStreamRecordPart[]) => void,
  extra?: {
    readonly allowRefusedDisallowedTools?: boolean;
    readonly retry?: TransientOpenRetryOptions;
  },
): Promise<OarRuntimeSession> {
  let current: SessionOptions = options;
  for (;;) {
    try {
      return await retryTransientRuntimeOpen(
        () => client.openSession(installation, current),
        extra?.retry,
      );
    } catch (error) {
      if (!(error instanceof UnsupportedOptionError)) throw error;
      const option = error.option;
      const isRefusable =
        OPTIONAL_REFUSABLE_OPTIONS.has(option) ||
        (extra?.allowRefusedDisallowedTools === true && option === 'disallowedTools');
      if (!isRefusable || !(option in current)) {
        throw error;
      }
      onLifecycleDrop([
        {
          at: Date.now(),
          kind: 'lifecycle',
          payload: {
            event:
              option === 'appendSystemPrompt'
                ? 'append_system_prompt_unsupported'
                : 'session_option_unsupported',
            option,
            reason: messageOf(error),
          },
        },
      ]);
      const { [option as keyof SessionOptions]: _dropped, ...rest } = current;
      current = rest as SessionOptions;
    }
  }
}

function unavailableInstallationMessage(
  snapshot: InstallationSnapshot,
  runtime: HarnessRuntime = 'antigravity',
): string {
  if (snapshot.kind === 'not_found') return `${runtime} is not installed or unavailable: not_found`;
  if (snapshot.kind === 'unsupported') {
    return `${runtime} is unavailable (${snapshot.code}): ${snapshot.reason}`;
  }
  return `${runtime} is unavailable`;
}

function turnFailureMessage(
  outcome: {
    readonly kind: 'aborted' | 'failed';
    readonly failure?: string;
    readonly reason?: string;
  },
  runtime: HarnessRuntime = 'antigravity',
): string {
  if (outcome.kind === 'aborted') return `the ${runtime} turn was aborted`;
  return `${outcome.failure ?? 'unknown'}: ${outcome.reason ?? `the ${runtime} turn failed`}`;
}

type TerminalRace<T> =
  | { readonly terminal: true }
  | { readonly terminal: false; readonly value: T };

async function raceTerminal<T>(
  promise: Promise<T>,
  terminalSeen: Promise<unknown>,
): Promise<TerminalRace<T>> {
  return Promise.race([
    promise.then((value) => ({ terminal: false as const, value })),
    terminalSeen.then(() => ({ terminal: true as const })),
  ]);
}

export function runtimeInputIdForClientMessage(clientMessageId: string): string {
  const hex = createHash('sha256')
    .update('cairn/client-message-id\0')
    .update(clientMessageId, 'utf8')
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Forwards owner input while the root turn is still live; terminal resolution always wins the race. */
export async function forwardOarWorkerInputs(args: {
  readonly session: OarRuntimeSession;
  readonly pump: OarStreamRecordPump;
  readonly inputs: OarWorkerInputSource;
  readonly terminalSeen: Promise<unknown>;
  readonly isTerminal: () => boolean;
  readonly rejectInput: (error: string) => void;
  /** Lifecycle-aware sink; defaults to the pump so callers that ignore lifecycle still work. */
  readonly enqueue?: (parts: readonly OarStreamRecordPart[]) => void;
  readonly onBeginInterruptDeliver?: () => void;
  readonly onEndInterruptDeliver?: (landed: 'steered' | 'queued' | 'prompted' | 'rejected') => void;
}): Promise<void> {
  const enqueue =
    args.enqueue ?? ((parts: readonly OarStreamRecordPart[]) => args.pump.enqueue(parts));
  for (;;) {
    if (args.isTerminal()) return;
    const input = await args.inputs.nextUnless(args.terminalSeen);
    if (input === null) return;
    if (args.isTerminal()) {
      args.inputs.putBack(input);
      return;
    }
    enqueue([
      {
        kind: 'user',
        at: Date.now(),
        payload: {
          text: input.text,
          ...(input.clientMessageId !== undefined
            ? { clientMessageId: input.clientMessageId }
            : {}),
        },
      },
    ]);
    const appended = await raceTerminal(args.pump.waitForIdle(), args.terminalSeen);
    if (appended.terminal || args.isTerminal()) return;
    // A live root turn rejects prompt() as busy; the contract only carries a
    // running follow-up through deliver(), which steers or queues it. Runtime
    // input ids are UUID-shaped idempotency keys derived from Cairn's arbitrary
    // client message ids.
    const inputImages =
      input.images !== undefined &&
      input.images.length > 0 &&
      args.session.capabilities?.images !== false
        ? input.images
        : undefined;
    const deliverInputId =
      input.clientMessageId !== undefined
        ? runtimeInputIdForClientMessage(input.clientMessageId)
        : undefined;
    const deliverOptions: DeliverOptions =
      input.interrupt === true
        ? buildInterruptDeliverOptions({
            ...(deliverInputId !== undefined ? { inputId: deliverInputId } : {}),
            ...(inputImages !== undefined ? { images: inputImages } : {}),
            ...(input.maxWaitMs !== undefined ? { maxWaitMs: input.maxWaitMs } : {}),
          })
        : {
            ...(deliverInputId !== undefined ? { inputId: deliverInputId } : {}),
            ...(inputImages !== undefined ? { images: inputImages } : {}),
          };
    const isInterrupt = input.interrupt === true;
    if (isInterrupt) args.onBeginInterruptDeliver?.();
    let deliveredResult:
      | Awaited<ReturnType<typeof raceTerminal<Awaited<ReturnType<typeof args.session.deliver>>>>>
      | undefined;
    try {
      deliveredResult = await raceTerminal(
        args.session.deliver(input.text, deliverOptions),
        args.terminalSeen,
      );
    } catch (error) {
      if (isInterrupt) args.onEndInterruptDeliver?.('rejected');
      throw error;
    }
    if (isInterrupt) {
      args.onEndInterruptDeliver?.(
        deliveredResult.terminal ? 'rejected' : deliveredResult.value.landed,
      );
    }
    const delivered = deliveredResult;
    if (delivered.terminal) return;
    const outcome =
      delivered.value.landed === 'rejected'
        ? 'rejected'
        : delivered.value.landed === 'queued'
          ? 'queued'
          : 'landed';
    if (input.clientMessageId !== undefined) {
      enqueue([
        {
          kind: 'lifecycle',
          at: Date.now(),
          payload: {
            event: 'input_delivery',
            clientMessageId: input.clientMessageId,
            outcome,
            ...(delivered.value.landed === 'rejected'
              ? { code: delivered.value.code, reason: delivered.value.reason }
              : {}),
          },
        },
      ]);
      // The delivery landed; record its confirmation even if the turn ended meanwhile.
      await args.pump.waitForIdle().catch(() => {});
    }
    if (delivered.value.landed === 'rejected') {
      // A rejected delivery must not strand later queued inputs; the server owns follow-up.
      continue;
    }
    if (args.isTerminal()) return;
  }
}

export function filterConflictingStdioMcpServers(
  baseTools: readonly HostToolDefinition[],
  specs: readonly StdioMcpServerSpec[],
): StdioMcpServerSpec[] {
  const hasBuiltinManagedBrowser = baseTools.some((tool) =>
    BUILTIN_MANAGED_BROWSER_TOOL_NAMES.has(tool.name),
  );
  return specs.filter((spec) => {
    const conflict = builtinMcpConflictKind({
      slug: spec.slug,
      command: spec.command,
      args: spec.args,
    });
    if (conflict === 'desktop_cua') return false;
    if (conflict === 'managed_browser' && hasBuiltinManagedBrowser) return false;
    return true;
  });
}

export async function runOarWorkerSession(
  input: OarWorkerRunInput,
  options: OarWorkerAdapterOptions,
): Promise<OarWorkerRunResult> {
  const runtime = input.runtime ?? 'antigravity';
  const client = options.createClient
    ? options.createClient(runtime)
    : createOarRuntimeClientFor(runtime);

  let lifecycle: OarWorkerLifecycle | undefined;
  let pump: OarStreamRecordPump | undefined;
  let currentSession: OarRuntimeSession | undefined;
  let openedSession: OarRuntimeSession | undefined;
  let runtimeSessionId: string | null = null;
  let unsubscribe: (() => void) | undefined;
  let voyageRecorder: VoyageRecorder | undefined;
  let hostToolsBridge: HostToolsBridge | HttpHostToolsBridge | undefined;
  const stdioMcpServers: LazyStdioMcp[] = [];
  const hostToolsCleanups: Array<() => Promise<void> | void> = [];
  // An unsupported `appendSystemPrompt` is recorded before the lifecycle exists, then
  // replayed into the epoch the lifecycle actually runs (a resumed epoch may differ).
  const openDropParts: OarStreamRecordPart[] = [];

  const enqueueParts = (parts: readonly OarStreamRecordPart[]): void => {
    // Once the pump hits a terminal append error (e.g. 409/404), the epoch is closed and must not
    // accept further records or advance sequence numbers.
    if (pump?.failure !== undefined) return;
    // The lifecycle stamps epoch/globalSeq while active; records that trail a disposal still
    // go straight to the pump so nothing accepted by the server is dropped.
    if (lifecycle?.phase === 'active') {
      pump?.enqueueStamped(
        lifecycle
          .enqueue(parts)
          .map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload })),
      );
      return;
    }
    pump?.enqueue(parts);
  };

  let runtimeTerminal: TerminalState | undefined;
  let failureOverride: string | undefined;
  let resolveTerminalSeen!: (state: TerminalState) => void;
  let terminalSeen = new Promise<TerminalState>((resolve) => {
    resolveTerminalSeen = resolve;
  });
  // A warm follow-up starts a new turn on the same session: the previous turn's terminal
  // must not settle it, so each turn gets its own terminal and its own wait.
  function armNextTurn(): void {
    runtimeTerminal = undefined;
    terminalSeen = new Promise<TerminalState>((resolve) => {
      resolveTerminalSeen = resolve;
    });
  }
  const inputSource =
    options.inputs !== undefined ? new OarWorkerInputSource(options.inputs) : undefined;
  // The keepalive only holds a session when the host wires both a live input channel and a
  // lifecycle (which carries the keepalive TTL); otherwise the run settles at turn end.
  const holdWarm = inputSource !== undefined && options.lifecycle !== undefined;
  let resolveWarmExpired: () => void = () => {};
  let warmEnded = false;
  let warmHolding = false;

  function signalRuntimeTerminal(state: TerminalState): void {
    if (runtimeTerminal) return;
    runtimeTerminal = state;
    resolveTerminalSeen(state);
  }

  void options.control?.terminal.then((state) => signalRuntimeTerminal(state));

  function failRun(error: unknown): void {
    const message = messageOf(error);
    failureOverride ??= message;
    signalRuntimeTerminal({ status: 'failed', error: message });
  }

  const stopTaskRequestIds = new Set<string>();
  let lastForkAnchor: string | undefined;
  let interruptDeliveriesInFlight = 0;
  let interruptAbortedTurn = false;

  function observeTerminal(record: RawEvent): void {
    const controlTerminal = options.control?.terminalState;
    if (controlTerminal !== undefined) {
      signalRuntimeTerminal(controlTerminal);
      return;
    }
    if (record.kind === 'frame') {
      const outputLimitReason = outputLimitStop(record);
      if (outputLimitReason !== undefined) {
        signalRuntimeTerminal({ status: 'failed', error: outputLimitReason });
        return;
      }
      for (const event of record.body.events) {
        if (event.kind === 'turn_ended' && record.agentPath.length === 0) {
          if (typeof event.forkAnchor === 'string' && event.forkAnchor.trim() !== '') {
            lastForkAnchor = event.forkAnchor;
          }
          if (event.outcome.kind === 'completed') {
            signalRuntimeTerminal({ status: 'completed' });
          } else if (event.outcome.kind === 'aborted' && interruptDeliveriesInFlight > 0) {
            interruptAbortedTurn = true;
          } else {
            signalRuntimeTerminal({
              status: 'failed',
              error: turnFailureMessage(event.outcome, runtime),
            });
          }
        } else if (event.kind === 'input_dropped' && record.agentPath.length === 0) {
          signalRuntimeTerminal({
            status: 'failed',
            error: `the runtime dropped the worker input: ${event.reason}`,
          });
        }
      }
      return;
    }
    if (record.kind === 'request') {
      if (record.body.kind === 'stop_task') stopTaskRequestIds.add(record.id);
      return;
    }
    if (record.kind !== 'response') return;
    if (record.body.kind === 'rejected') {
      if (stopTaskRequestIds.has(record.requestId)) return;
      signalRuntimeTerminal({
        status: 'failed',
        error: `${record.body.code}: ${record.body.reason}`,
      });
    } else if (record.body.kind === 'released') {
      if (warmHolding) {
        resolveWarmExpired();
        return;
      }
      signalRuntimeTerminal({
        status: 'failed',
        error: `the runtime released the session before completion: ${record.body.reason}`,
      });
    } else if (record.body.kind === 'exited') {
      if (warmHolding) {
        resolveWarmExpired();
        return;
      }
      const code = record.body.code === null ? 'unknown' : String(record.body.code);
      const reason = record.body.reason !== undefined ? `: ${record.body.reason}` : '';
      signalRuntimeTerminal({
        status: 'failed',
        error: `the ${runtime} runtime exited before completion (${code})${reason}`,
      });
    }
  }

  /**
   * Settle the finished turn on the server, then keep the session warm for a follow-up. Resolves
   * with the follow-up input, or null once the keepalive expires or the server stops the worker.
   */
  async function holdWarmIdle(
    warming: OarWorkerLifecycle,
    liveSession: OarRuntimeSession,
  ): Promise<OarWorkerInput | null> {
    if (inputSource === undefined) return null;
    const expired = new Promise<null>((resolve) => {
      resolveWarmExpired = () => resolve(null);
    });
    warming.enterWarmIdle();
    // `completed` fires the turn's completion effects (notification, todo, automation); the
    // `warm_idle` that follows reopens the session for owner input in the same epoch.
    await reportStatusWithRetry(
      options.reportStatus,
      {
        sessionId: input.sessionId,
        status: 'completed',
        runEpoch: warming.runEpoch,
        runtimeSessionId: liveSession.id,
      },
      options,
    );
    await reportStatusWithRetry(
      options.reportStatus,
      {
        sessionId: input.sessionId,
        status: 'warm_idle',
        runEpoch: warming.runEpoch,
        runtimeSessionId: liveSession.id,
      },
      options,
    );
    options.control?.setWarmIdle(true);
    warmHolding = true;
    try {
      const stopped = (options.control?.terminal ?? new Promise<never>(() => {})).then(() => null);
      const ended = Promise.race([expired, stopped]);
      // The keepalive may have expired, or the host stopped the worker, while the status reports
      // were in flight: a queued input must not reopen a lifecycle that is already disposed.
      const settled = () =>
        warming.phase !== 'warm_idle' ||
        options.control?.terminalState !== undefined ||
        options.control?.warmForbidden === true;
      if (settled()) return null;
      const followUp = await Promise.race([inputSource.nextUnless(ended), ended]);
      return followUp !== null && settled() ? null : followUp;
    } finally {
      warmHolding = false;
      options.control?.setWarmIdle(false);
    }
  }

  const ensurePump = (initialPending?: readonly StreamRecordInput[]): OarStreamRecordPump => {
    if (pump !== undefined) return pump;
    const owner = lifecycle;
    pump = new OarStreamRecordPump({
      sessionId: input.sessionId,
      runEpoch: owner?.runEpoch ?? input.runEpoch,
      ...(owner !== undefined ? { allocateOarSeq: () => owner.takeOarSeq() } : {}),
      ...(initialPending !== undefined && initialPending.length > 0 ? { initialPending } : {}),
      append: (appendInput) =>
        options.append(appendInput).then((response) => {
          // Durable immediately: the server accepted these records, so a restart must not
          // replay them from a stale watermark.
          const lastRecord = appendInput.records.at(-1);
          if (lastRecord !== undefined) owner?.ackThroughOarSeq(lastRecord.oarSeq);
          return response;
        }),
      ...(options.appendBatchSize !== undefined ? { batchSize: options.appendBatchSize } : {}),
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      onTerminalFailure: (appendError) => failRun(`stream append failed: ${appendError.message}`),
    });
    return pump;
  };

  const emitTerminalStreamRecords = async (
    status: 'completed' | 'failed',
    error?: string,
  ): Promise<void> => {
    if (options.terminalStreamRecords === undefined) return;
    const parts = await options.terminalStreamRecords({
      input,
      status,
      ...(error !== undefined ? { error } : {}),
    });
    if (parts.length === 0) return;
    const receiptPump = ensurePump();
    receiptPump.enqueue(parts);
    await receiptPump.waitForIdle();
  };

  try {
    const cwd = input.cwd;
    if (cwd === undefined) {
      throw new Error(`OAR worker session ${input.sessionId} requires a resolved cwd`);
    }
    const resolvedInput: OarWorkerRunInput & { readonly cwd: string } = { ...input, cwd };
    const installation = await client.probeInstallation();
    if (installation.kind !== 'available') {
      throw new Error(unavailableInstallationMessage(installation, runtime));
    }
    const mcpServers = buildCredentialFreeMcpServers(options.mcpServers ?? []);
    const bridgeOptions = options.hostToolsBridge;
    if (bridgeOptions !== undefined) {
      const live: OarWorkerHostToolsLive = {
        runEpoch: () => lifecycle?.runEpoch ?? input.runEpoch,
        isClosed: () => options.control?.closed === true,
        onSessionClosed: () => {
          void options.control?.stopClosed();
        },
        onDispose: (cleanup) => {
          hostToolsCleanups.push(cleanup);
        },
      };
      const baseTools =
        (await bridgeOptions.createTools?.(resolvedInput, live)) ?? bridgeOptions.tools ?? [];
      const stdioSpecs =
        options.resolveStdioMcpServers !== undefined
          ? await options.resolveStdioMcpServers({
              sessionId: resolvedInput.sessionId,
              runEpoch: resolvedInput.runEpoch,
            })
          : [];
      const rawRuntimeKey =
        runtime === 'acp' && typeof resolvedInput.model === 'string'
          ? (resolvedInput.model.split('/')[0] ?? '')
          : runtime;
      const toolCallBudgetMs = acpToolCallBudgetMs(rawRuntimeKey);
      const allowedStdioSpecs = filterConflictingStdioMcpServers(baseTools, stdioSpecs);
      stdioMcpServers.push(
        ...allowedStdioSpecs.map((spec) =>
          lazyStdioMcp(spec, toolCallBudgetMs !== null ? { callTimeoutMs: toolCallBudgetMs } : {}),
        ),
      );
      const extraTools = stdioMcpServers.flatMap((server) => server.tools);
      const hostTools = extraTools.length > 0 ? [...baseTools, ...extraTools] : baseTools;
      const bridgeInstructions =
        bridgeOptions.instructions ??
        `${CAIRN_BUILTIN_SKILL_INSTRUCTIONS}\n\n${CAIRN_WORKER_DELIVERY_INSTRUCTIONS}`;
      const bridgeAcl =
        input.secretNames !== undefined
          ? { acl: { allowedSecretNames: new Set(input.secretNames) } }
          : {};
      if (supportsHttpMcpHostTools(runtime) && bridgeOptions.forceStdioBridge !== true) {
        const httpBridge = await startHttpHostToolsBridge({
          tools: hostTools,
          instructions: bridgeInstructions,
          ...bridgeAcl,
          ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
          ...(bridgeOptions.serverName !== undefined
            ? { serverName: bridgeOptions.serverName }
            : {}),
        });
        hostToolsBridge = httpBridge;
        mcpServers.push(httpBridge.server);
      } else {
        const unixBridge = await startHostToolsBridge({
          directory: bridgeOptions.directory,
          sessionId: input.sessionId,
          tools: hostTools,
          instructions: bridgeInstructions,
          ...bridgeAcl,
          ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
          ...(bridgeOptions.serverName !== undefined
            ? { serverName: bridgeOptions.serverName }
            : {}),
        });
        hostToolsBridge = unixBridge;
        mcpServers.push(
          buildHostToolsBridgeMcpServer({
            runnerCommand: bridgeOptions.runnerCommand,
            ...(bridgeOptions.runnerArgs !== undefined
              ? { runnerArgs: bridgeOptions.runnerArgs }
              : {}),
            socketPath: unixBridge.socketPath,
            ...(bridgeOptions.serverName !== undefined ? { name: bridgeOptions.serverName } : {}),
          }),
        );
      }
      const bridge = hostToolsBridge;
      const uncataloged = stdioMcpServers.filter((server) => server.tools.length === 0);
      if (uncataloged.length > 0) {
        void Promise.allSettled(uncataloged.map((server) => server.discover())).then((results) => {
          const failed = new Map<string, McpStartupStatus>();
          const discovered: HostToolDefinition[] = [];
          results.forEach((result, index) => {
            if (result.status === 'fulfilled') discovered.push(...result.value);
            else failed.set(uncataloged[index]?.slug ?? 'unknown', 'failed');
          });
          if (failed.size > 0) options.onMcpStartupFailure?.(failed);
          if (discovered.length > 0) {
            void bridge.setTools([...hostTools, ...discovered]).catch(() => {});
          }
        });
      }
    }
    const runtimeEnv =
      options.resolveRuntimeEnv !== undefined
        ? await options.resolveRuntimeEnv({
            runtime,
            accountId: resolvedInput.accountId,
            sessionId: resolvedInput.sessionId,
            runEpoch: resolvedInput.runEpoch,
            ...(resolvedInput.env !== undefined ? { dispatchedEnv: resolvedInput.env } : {}),
          })
        : undefined;
    const mergedEnv =
      resolvedInput.env !== undefined || runtimeEnv !== undefined
        ? { ...resolvedInput.env, ...runtimeEnv }
        : undefined;
    const isVerifierRole = resolvedInput.role === 'verifier';
    const verifierPlan = isVerifierRole
      ? verifierDisallowedToolsForRuntime(
          runtime,
          resolvedInput.disallowedTools,
          options.createClient === undefined,
        )
      : undefined;
    if (verifierPlan?.preDroppedReason !== undefined) {
      openDropParts.push({
        at: Date.now(),
        kind: 'lifecycle',
        payload: {
          event: 'session_option_unsupported',
          option: 'disallowedTools',
          reason: verifierPlan.preDroppedReason,
        },
      });
    }
    const verifierDisallowed = isVerifierRole
      ? verifierPlan?.disallowedTools
      : resolvedInput.disallowedTools;
    const { disallowedTools: _rawDisallowedTools, ...resolvedWithoutDisallowed } = resolvedInput;
    const sessionOptions = oarWorkerSessionOptions(
      {
        ...resolvedWithoutDisallowed,
        ...(verifierDisallowed !== undefined ? { disallowedTools: verifierDisallowed } : {}),
        runtime,
        ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
        onOpenStep: (step) => {
          openDropParts.push({
            at: Date.now(),
            kind: 'lifecycle',
            payload: {
              event: 'open_step',
              seq: step.seq,
              method: step.method,
              durationMs: step.durationMs,
              outcome: step.outcome,
              ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
              ...(step.errorClass !== undefined ? { errorClass: step.errorClass } : {}),
              ...(step.rpcMs !== undefined ? { rpcMs: step.rpcMs } : {}),
              ...(step.confirmationMs !== undefined ? { confirmationMs: step.confirmationMs } : {}),
            },
          });
          options.onOpenStep?.(step);
        },
      },
      mcpServers,
    );
    // Bind the opened runtime to the 3-stage lifecycle. Without a persisted snapshot this is a
    // fresh epoch-1 worker; with one it restores the epoch/watermark and re-enters rather than
    // cold-starting. The opened session is authoritative only when it carries the persisted id.
    let resumedSession: OarRuntimeSession | undefined;
    const binding = options.lifecycle;
    // The adapter-level reopen/state lookup are context-bound; strip them before handing the
    // remaining options to the low-level lifecycle binder.
    const { reopenSession, stateForSession, unackedBufferFor, unackedSpoolFor, ...bindingOptions } =
      binding ?? {};
    // A daemon-wide adapter restores each session from its own durable snapshot; an explicit
    // `persistedState` still wins for callers that inject one directly.
    const persistedState = binding?.persistedState ?? stateForSession?.(input.sessionId);
    // Only the server allocates epochs. Adopt the dispatched epoch; a restored snapshot only
    // keeps its oarSeq high-water mark when it describes that same epoch. A new epoch starts
    // its epoch-local sequence at zero.
    const initialEpoch = binding?.initialEpoch ?? input.runEpoch;
    const restoresSameEpoch =
      persistedState !== undefined && persistedState.runEpoch === initialEpoch;
    const restoredUnacked =
      binding?.unackedBuffer ??
      (unackedBufferFor?.(input.sessionId) ?? []).filter(
        (record) => record.runEpoch === initialEpoch,
      );

    const isNewEpochAfterDisposed =
      persistedState !== undefined &&
      (persistedState.phase === 'disposed' || persistedState.cleanupPending === true) &&
      initialEpoch > persistedState.runEpoch;

    const canDirectResumeDisposed =
      isNewEpochAfterDisposed &&
      persistedState.nativeSessionId !== '' &&
      reopenSession !== undefined;

    let preCleanedDisposedDescendants = false;
    if (
      isNewEpochAfterDisposed &&
      persistedState.cleanupPending !== false &&
      persistedState.nativeSessionId !== ''
    ) {
      await bindingOptions.cleanupDescendants?.(persistedState.nativeSessionId);
      preCleanedDisposedDescendants = true;
    }

    const openRetryOptions: TransientOpenRetryOptions = {
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      isAborted: () => options.control?.terminalState !== undefined,
    };
    let directResumed = false;
    let coldFallbackForNewEpoch = false;
    if (canDirectResumeDisposed) {
      try {
        openedSession = await retryTransientRuntimeOpen(
          () =>
            reopenSession(persistedState.nativeSessionId, {
              client,
              installation,
              sessionOptions,
              input,
            }),
          openRetryOptions,
        );
        resumedSession = openedSession;
        directResumed = true;
      } catch (resumeError) {
        const classified = classifyOarSessionError(resumeError);
        if (!classified.recoverableByColdOpen) {
          throw resumeError;
        }
        // Native transcript may be missing/archived/wrong-cwd; record structured reason and cold-open.
        openDropParts.push({
          at: Date.now(),
          kind: 'lifecycle',
          payload: {
            event: 'resume_fallback',
            code: classified.code,
            ...(classified.reason !== undefined ? { reason: classified.reason } : {}),
            message: classified.message,
          },
        });
        openedSession = await openOarRuntimeSession(
          client,
          installation,
          sessionOptions,
          (parts) => {
            openDropParts.push(...parts);
            for (const part of parts) {
              if ((part.payload as { option?: unknown }).option === 'disallowedTools') {
                delete (sessionOptions as { disallowedTools?: unknown }).disallowedTools;
              }
            }
          },
          { allowRefusedDisallowedTools: isVerifierRole, retry: openRetryOptions },
        );
        coldFallbackForNewEpoch = true;
      }
    } else {
      openedSession = await openOarRuntimeSession(
        client,
        installation,
        sessionOptions,
        (parts) => {
          openDropParts.push(...parts);
          for (const part of parts) {
            if ((part.payload as { option?: unknown }).option === 'disallowedTools') {
              delete (sessionOptions as { disallowedTools?: unknown }).disallowedTools;
            }
          }
        },
        { allowRefusedDisallowedTools: isVerifierRole, retry: openRetryOptions },
      );
      if (isNewEpochAfterDisposed && reopenSession === undefined) {
        coldFallbackForNewEpoch = true;
      }
    }

    lifecycle = createOarWorkerLifecycle(openedSession, {
      ...bindingOptions,
      onTransition: (transition) => {
        bindingOptions.onTransition?.(transition);
        if (transition.to === 'disposed') resolveWarmExpired();
      },
      ...(persistedState !== undefined ? { persistedState } : {}),
      ...(coldFallbackForNewEpoch ? { initialNativeSessionId: openedSession.id } : {}),
      ...(preCleanedDisposedDescendants || directResumed || coldFallbackForNewEpoch
        ? { initialCleanupPending: false }
        : {}),
      ...(restoredUnacked.length > 0 ? { unackedBuffer: restoredUnacked } : {}),
      ...(unackedSpoolFor !== undefined ? { unackedSpool: unackedSpoolFor(input.sessionId) } : {}),
      ...(persistedState !== undefined
        ? { initialNextOarSeq: restoresSameEpoch ? persistedState.nextOarSeq : 0 }
        : {}),
      ...(initialEpoch !== undefined ? { initialEpoch } : {}),
      sessionId: input.sessionId,
      ...(reopenSession !== undefined
        ? {
            reopenSession: async (nativeSessionId: string) => {
              const resumed = await retryTransientRuntimeOpen(
                () =>
                  reopenSession(nativeSessionId, {
                    client,
                    installation,
                    sessionOptions,
                    input,
                  }),
                openRetryOptions,
              );
              resumedSession = resumed;
              return resumed;
            },
          }
        : {}),
    });

    currentSession = openedSession;
    if (lifecycle.phase === 'warm_idle') {
      // A warm-idle follow-up reuses the live session: no cold start and no epoch bump.
      lifecycle.reuse();
    } else if (lifecycle.phase === 'disposed') {
      // Restart re-entry resumes the persisted native session at the dispatched epoch.
      // When we direct-resumed or cold-opened a new-epoch fallback above, pass the already-opened
      // handle so lifecycle.resume() adopts it without reopening a second time.
      const resumeHandle =
        directResumed || coldFallbackForNewEpoch
          ? oarWorkerSessionHandle(openedSession)
          : lifecycle.nativeSessionId === openedSession.id
            ? oarWorkerSessionHandle(openedSession)
            : undefined;
      await lifecycle.resume(resumeHandle);
      currentSession = resumedSession ?? (resumeHandle !== undefined ? openedSession : undefined);
      if (currentSession === undefined) {
        throw new Error('the worker lifecycle resumed without a runtime session');
      }
      if (currentSession !== openedSession) {
        // A cold-open that does not carry the persisted id is a throwaway bootstrap session.
        try {
          await openedSession.dispose();
        } catch {}
      }
    }

    const session = currentSession;
    options.control?.attach(session);
    runtimeSessionId = session.id;
    const pendingReplay = lifecycle?.unackedBuffer
      .filter((record) => record.runEpoch === lifecycle?.runEpoch)
      .map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload }));
    pump = ensurePump(pendingReplay);

    if (resolvedInput.model) {
      enqueueParts([
        {
          at: Date.now(),
          kind: 'lifecycle',
          payload: { event: 'model', model: resolvedInput.model },
        },
      ]);
    }
    if (openDropParts.length > 0) enqueueParts(openDropParts);

    const reportedMcpFailures = new Map<string, McpStartupStatus>();
    const observeMcpStartup = (record: RawEvent): void => {
      if (record.kind !== 'frame' || record.agentPath.length > 0) return;
      if (!record.body.events.some((event) => event.kind === 'mcp_server_startup')) return;
      const statuses = mcpStartupOf([record], session.id);
      const newlyFailed = new Map<string, McpStartupStatus>();
      for (const [server, status] of statuses) {
        if (status !== 'failed' && status !== 'cancelled') continue;
        if (reportedMcpFailures.get(server) === status) continue;
        reportedMcpFailures.set(server, status);
        newlyFailed.set(server, status);
        enqueueParts([
          {
            at: Date.now(),
            kind: 'lifecycle',
            payload: {
              event: 'mcp_startup_failed',
              server,
              status,
            },
          },
        ]);
      }
      if (newlyFailed.size > 0) {
        options.onMcpStartupFailure?.(newlyFailed);
      }
    };

    const stallAfterMs = options.stallAfterMs ?? DEFAULT_OAR_STALL_AFTER_MS;
    if (session.streamParts !== undefined) {
      unsubscribe = session.streamParts((parts, terminal) => {
        try {
          enqueueParts(parts);
          const controlTerminal = options.control?.terminalState;
          if (controlTerminal !== undefined) signalRuntimeTerminal(controlTerminal);
          else if (terminal !== undefined) signalRuntimeTerminal(terminal);
        } catch (error) {
          pump?.fail(error);
        }
      });
    } else {
      const fanOutObservers = new Set<(record: RawEvent) => void>();
      const unused = (): never => {
        throw new Error('observeStalls only reads rawEvents');
      };
      const stallSessionProxy: Session = {
        id: session.id,
        placement: null,
        capabilities: {
          queue: { durable: false },
          attribution: 'none',
          images: false,
        },
        prompt: unused,
        queue: unused,
        abort: unused,
        events: unused,
        model: unused,
        effort: unused,
        serviceTier: unused,
        usage: unused,
        contextUsage: unused,
        status: unused,
        steerOrQueue: unused,
        deliver: unused,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        dispose: async () => {},
        rawEvents(observer: (record: RawEvent) => void): () => void {
          fanOutObservers.add(observer);
          return () => {
            fanOutObservers.delete(observer);
          };
        },
      };
      const unsubscribeStalls =
        stallAfterMs > 0 && Number.isFinite(stallAfterMs)
          ? observeStalls(stallSessionProxy, {
              stallAfterMs,
              onStall: (info) => {
                enqueueParts([
                  {
                    at: Date.now(),
                    kind: 'lifecycle',
                    payload: {
                      event: 'session_stalled',
                      sinceSeq: info.sinceSeq,
                      silentForMs: info.silentForMs,
                      lastRecordKind: info.lastRecordKind,
                    },
                  },
                ]);
                options.onStall?.(info);
              },
            })
          : undefined;
      const explicitVoyagePath = options.voyagePath?.trim();
      const envVoyageDir = process.env.CAIRN_VOYAGE_DIR?.trim();
      const resolvedVoyagePath =
        explicitVoyagePath && explicitVoyagePath.length > 0
          ? explicitVoyagePath
          : envVoyageDir && envVoyageDir.length > 0
            ? join(envVoyageDir, `${input.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.voyage.jsonl`)
            : undefined;
      if (resolvedVoyagePath !== undefined) {
        try {
          mkdirSync(dirname(resolvedVoyagePath), { recursive: true });
          voyageRecorder = openVoyage(resolvedVoyagePath, {
            runtime,
            ...(input.model !== undefined ? { model: input.model } : {}),
            cwd: input.cwd ?? process.cwd(),
            sessionId: input.sessionId,
            startedAt: Date.now(),
            recorder: 'cairn-oar-worker',
          });
        } catch {
          voyageRecorder = undefined;
        }
      }
      const unsubscribeRaw = session.rawEvents(
        (record) => {
          try {
            voyageRecorder?.record(record);
            observeMcpStartup(record);
            for (const observer of fanOutObservers) {
              observer(record);
            }
            const mapped = mapOarRawEvent(record);
            enqueueParts(mapped);
            observeTerminal(record);
          } catch (error) {
            pump?.fail(error);
          }
        },
        { sessionId: session.id, afterSeq: -1 },
      );
      unsubscribe = () => {
        unsubscribeStalls?.();
        unsubscribeRaw();
      };
    }

    // The open control records are the head of this epoch. They must be durable
    // before work starts; a sequence conflict here means the epoch is unusable.
    await pump.waitForIdle();
    if (runtimeTerminal === undefined) {
      await reportStatusWithRetry(
        options.reportStatus,
        {
          sessionId: input.sessionId,
          status: 'active',
          runEpoch: lifecycle.runEpoch,
          runtimeSessionId: session.id,
        },
        options,
      );
    }

    if (runtimeTerminal === undefined) {
      const promptImages =
        input.promptImages !== undefined &&
        input.promptImages.length > 0 &&
        session.capabilities?.images !== false
          ? input.promptImages
          : undefined;
      const promptOptions =
        promptImages === undefined && input.promptOrigin === undefined
          ? undefined
          : {
              ...(promptImages !== undefined ? { images: promptImages } : {}),
              ...(input.promptOrigin !== undefined ? { origin: input.promptOrigin } : {}),
            };
      const promptOutcome = await raceTerminal(
        session.prompt(input.prompt, promptOptions),
        terminalSeen,
      );
      if (!promptOutcome.terminal && promptOutcome.value.kind === 'rejected') {
        signalRuntimeTerminal({
          status: 'failed',
          error: `${promptOutcome.value.code}: ${promptOutcome.value.reason}`,
        });
      }
    }
    for (;;) {
      const inputForwarder =
        inputSource === undefined || runtimeTerminal !== undefined
          ? undefined
          : forwardOarWorkerInputs({
              session,
              pump,
              inputs: inputSource,
              terminalSeen,
              isTerminal: () => runtimeTerminal !== undefined,
              rejectInput: (error) =>
                signalRuntimeTerminal({
                  status: 'failed',
                  error: `worker input rejected: ${error}`,
                }),
              enqueue: enqueueParts,
              onBeginInterruptDeliver: () => {
                interruptDeliveriesInFlight += 1;
              },
              onEndInterruptDeliver: (landed) => {
                interruptDeliveriesInFlight = Math.max(0, interruptDeliveriesInFlight - 1);
                if (landed === 'prompted') {
                  interruptAbortedTurn = false;
                } else if (
                  interruptDeliveriesInFlight === 0 &&
                  interruptAbortedTurn &&
                  landed === 'rejected'
                ) {
                  interruptAbortedTurn = false;
                  signalRuntimeTerminal({
                    status: 'failed',
                    error: 'interrupt steer delivery rejected after abort',
                  });
                }
              },
            }).catch((error) => failRun(error));
      await terminalSeen;
      if (inputForwarder !== undefined) await inputForwarder;
      if (
        !holdWarm ||
        options.control?.warmForbidden === true ||
        lifecycle.phase !== 'active' ||
        runtimeTerminal?.status !== 'completed' ||
        failureOverride !== undefined
      ) {
        break;
      }
      await pump.waitForIdle();
      await emitTerminalStreamRecords('completed');
      const followUp = await holdWarmIdle(lifecycle, session);
      if (followUp === null) {
        warmEnded = true;
        break;
      }
      // The follow-up continues the live session in the same epoch: no cold start, no bump.
      lifecycle.reuse();
      armNextTurn();
      await reportStatusWithRetry(
        options.reportStatus,
        {
          sessionId: input.sessionId,
          status: 'active',
          runEpoch: lifecycle.runEpoch,
          runtimeSessionId: session.id,
        },
        options,
      );
      enqueueParts([
        {
          kind: 'user',
          at: Date.now(),
          payload: {
            text: followUp.text,
            ...(followUp.clientMessageId !== undefined
              ? { clientMessageId: followUp.clientMessageId }
              : {}),
          },
        },
      ]);
      await pump.waitForIdle();
      const followUpImages =
        followUp.images !== undefined &&
        followUp.images.length > 0 &&
        session.capabilities?.images !== false
          ? followUp.images
          : undefined;
      const racedFollowUpDelivery = await raceTerminal(
        session.deliver(followUp.text, {
          ...(followUp.clientMessageId !== undefined
            ? { inputId: runtimeInputIdForClientMessage(followUp.clientMessageId) }
            : {}),
          ...(followUpImages !== undefined ? { images: followUpImages } : {}),
        }),
        terminalSeen,
      );
      if (racedFollowUpDelivery.terminal) break;
      const followUpDelivery = racedFollowUpDelivery.value;
      if (followUp.clientMessageId !== undefined) {
        const outcome =
          followUpDelivery.landed === 'rejected'
            ? 'rejected'
            : followUpDelivery.landed === 'queued'
              ? 'queued'
              : 'landed';
        enqueueParts([
          {
            kind: 'lifecycle',
            at: Date.now(),
            payload: {
              event: 'input_delivery',
              clientMessageId: followUp.clientMessageId,
              outcome,
              ...(followUpDelivery.landed === 'rejected'
                ? { code: followUpDelivery.code, reason: followUpDelivery.reason }
                : {}),
            },
          },
        ]);
        await pump.waitForIdle();
      }
      if (followUpDelivery.landed === 'rejected') {
        signalRuntimeTerminal({
          status: 'failed',
          error: `${followUpDelivery.code}: ${followUpDelivery.reason}`,
        });
      }
    }
  } catch (error) {
    const message = messageOf(error);
    failRun(error);
    const redacted = String(redactSecrets(message).value);
    const alreadyEmitted =
      pump?.unackedRecords.some(
        (r) =>
          r.kind === 'error' &&
          typeof (r.payload as { reason?: unknown })?.reason === 'string' &&
          (r.payload as { reason: string }).reason === redacted,
      ) ?? false;
    const streamTerminated = pump?.failure !== undefined || isTerminalOarAppendError(error);
    if (!alreadyEmitted && !streamTerminated) {
      const errorRecord = {
        at: Date.now(),
        kind: 'error' as const,
        payload: {
          code: 'runtime_exit',
          failure: classifyOarFailureClass({ code: 'runtime_exit', reason: redacted }),
          ...(input.model ? { model: input.model } : {}),
          reason: redacted,
        },
      };
      if (pump !== undefined && lifecycle !== undefined) {
        enqueueParts([errorRecord]);
      } else {
        // Open failed before pump/lifecycle creation: route through the single epoch pump so the
        // failure record and any later terminalStreamRecords share one monotonic oarSeq sequence.
        try {
          const failurePump = ensurePump();
          if (openDropParts.length > 0) {
            failurePump.enqueue(openDropParts);
            openDropParts.length = 0;
          }
          failurePump.enqueue([errorRecord]);
          await failurePump.waitForIdle();
        } catch {
          // Best effort; status report below will still carry the failure.
        }
      }
    }
  }

  try {
    // Flush everything the runtime emitted before teardown; a failed append is terminal here.
    if (pump !== undefined) {
      try {
        await pump.waitForIdle();
      } catch (error) {
        failureOverride ??= `stream append failed: ${messageOf(error)}`;
      }
    }
    const settled = runtimeTerminal;
    const settledCompleted = failureOverride === undefined && settled?.status === 'completed';
    if (lifecycle !== undefined) {
      if (settledCompleted && lifecycle.phase === 'active') lifecycle.enterWarmIdle();
      try {
        await lifecycle.drain();
      } catch (error) {
        failureOverride ??= `disposing the ${runtime} session failed: ${messageOf(error)}`;
      }
    } else {
      const fallback = currentSession ?? openedSession;
      if (fallback !== undefined) {
        try {
          await fallback.dispose();
        } catch (error) {
          failureOverride ??= `disposing the ${runtime} session failed: ${messageOf(error)}`;
        }
      }
    }

    // Dispose may emit final lifecycle/terminal records. Keep the subscription live through
    // teardown and flush them before unsubscribing, otherwise they are silently dropped.
    if (pump !== undefined) {
      try {
        await pump.waitForIdle();
      } catch (error) {
        failureOverride ??= `stream append failed: ${messageOf(error)}`;
      }
    }
    unsubscribe?.();

    const terminal = runtimeTerminal ?? {
      status: 'failed' as const,
      error: `the ${runtime} runtime produced no terminal signal`,
    };
    const terminalStatus = failureOverride !== undefined ? 'failed' : terminal.status;
    const terminalError = failureOverride ?? terminal.error;
    try {
      voyageRecorder?.end(terminalError ?? terminalStatus);
    } catch {}
    // Warm-ended sessions already emitted their turn's terminal records before reporting
    // `completed`; emitting again here would duplicate them on keepalive expiry or stop.
    if (!(warmEnded && failureOverride === undefined)) {
      await emitTerminalStreamRecords(terminalStatus, terminalError);
    }
    // A warm session that ended by keepalive or stop was already reported `completed` at its
    // last turn end; closing it must not fire a second completion.
    try {
      await reportStatusWithRetry(
        options.reportStatus,
        {
          sessionId: input.sessionId,
          status: warmEnded && failureOverride === undefined ? 'disposed' : terminalStatus,
          runEpoch: lifecycle?.runEpoch ?? input.runEpoch,
        },
        options,
      );
    } catch (error) {
      // The server refused the session for good (closed, stale epoch): no replay can land.
      if (isTerminalOarAppendError(error)) lifecycle?.discardUnacked();
      throw error;
    }
    lifecycle?.discardUnacked();
    return {
      status: terminalStatus,
      runtimeSessionId,
      ...(terminalError !== undefined ? { error: terminalError } : {}),
      ...(lastForkAnchor !== undefined ? { lastForkAnchor } : {}),
      unackedRecords: pump?.unackedRecords ?? [],
    };
  } finally {
    await Promise.allSettled(
      hostToolsCleanups.map((cleanup) => Promise.resolve().then(() => cleanup())),
    );
    try {
      await hostToolsBridge?.close();
    } catch {}
    await Promise.allSettled(
      stdioMcpServers.map((server) => Promise.resolve().then(() => server.close())),
    );
  }
}

export type OarSession = OarRuntimeSession;
export type OarSessionClient = OarRuntimeClient;
export type OarSessionRunInput = OarWorkerRunInput;
export type OarSessionAdapterOptions = OarWorkerAdapterOptions;
export type OarSessionRunResult = OarWorkerRunResult;
export {
  createOarWorkerLifecycle as createOarSessionLifecycle,
  runOarWorkerSession as runOarSession,
};

export async function askSideQuestion(
  runtime: Pick<Runtime, 'id' | 'sideQuestion'>,
  installation: AvailableInstallation,
  options: SideQuestionOptions,
): Promise<SideQuestionResult> {
  if (runtime.sideQuestion === undefined) {
    return {
      kind: 'failed',
      reason: `runtime ${runtime.id} does not support native sideQuestion`,
    };
  }
  return runtime.sideQuestion(installation, options);
}
