import type { RawEvent } from '@botiverse/oar';
import {
  BUILTIN_MANAGED_BROWSER_TOOL_NAMES,
  builtinMcpConflictKind,
  CLIENT_ERROR_CODES,
  type HarnessRuntime,
  type MachineOarSessionStatusBody,
  type MachineOarWorkerEvent,
  type StreamRecordInput,
} from '@cairn/shared';
import { resolveOarHarnessRuntime } from '../harnesses/harness-registry.js';
import type {
  DeliverMergeInput,
  DeliverMergeResult,
  DeliverOptions,
} from '../harnesses/runtimes.js';
import {
  type AvailableInstallation,
  type InputImage,
  type InstallationSnapshot,
  type McpStartupStatus,
  ModelConfirmationError,
  type OpenStep,
  type RefusedSessionOptions,
  ResumeCwdError,
  type Runtime,
  RuntimeFailureError,
  type SessionFork,
  SessionNotFoundError,
  type SessionOptions,
  SessionUnavailableError,
  type SideQuestionOptions,
  type SideQuestionResult,
  type StallInfo,
  UnsupportedOptionError,
} from '../harnesses/runtimes.js';
import type { CredentialFreeMcpServerSpec, HostToolDefinition } from '../mcp/mcp.js';
import type { StdioMcpServerSpec } from '../mcp/stdio-mcp-proxy.js';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  type OarWorkerControl,
  type OarWorkerInputQueue,
  type OarWorkerInputSource,
  runtimeInputIdForClientMessage,
  VERIFIER_DISALLOWED_TOOLS,
} from './adapter-control.js';
import type {
  OarBufferedRecord,
  OarUnackedSpool,
  WorkerLifecycleClock,
  WorkerLifecycleState,
  WorkerLifecycleTransition,
  WorkerPersistedState,
} from './lifecycle.js';
import {
  isTerminalOarAppendError,
  type OarAppendRecords,
  type OarPumpSleep,
  type OarStreamRecordPump,
} from './record-pump.js';
import type { OarStreamRecordPart } from './stream-mapper.js';
export type OarWorkerRunInput = Omit<MachineOarWorkerEvent, 'type' | 'runtime'> & {
  readonly runtime?: HarnessRuntime;
  readonly cwd?: string;
  readonly role?: 'worker' | 'verifier';
  readonly promptImages?: readonly InputImage[];
  readonly name?: string;
};

export type OarReportSessionStatus = (input: MachineOarSessionStatusBody) => Promise<unknown>;

export interface OarWorkerHostToolsLive {
  readonly runEpoch: () => number;
  readonly isClosed: () => boolean;
  readonly onSessionClosed: () => void;
  readonly onDispose?: (cleanup: () => Promise<void> | void) => void;
  readonly getStdioMcpTools?: () => readonly HostToolDefinition[];
}

export interface OarWorkerHostToolsBridgeOptions {
  readonly directory: string;
  readonly tools?: readonly HostToolDefinition[];
  readonly createTools?: (
    input: OarWorkerRunInput & { readonly cwd: string },
    live: OarWorkerHostToolsLive,
  ) => Promise<readonly HostToolDefinition[]> | readonly HostToolDefinition[];
  readonly runnerCommand: string;
  readonly runnerArgs?: readonly string[];
  readonly serverName?: string;
  readonly instructions?: string;
  readonly forceStdioBridge?: boolean;
}

export interface OarWorkerReopenContext {
  readonly client: OarRuntimeClient;
  readonly installation: AvailableInstallation;
  readonly sessionOptions: SessionOptions;
  readonly input: OarWorkerRunInput;
  readonly onLifecycleDrop?: (parts: readonly OarStreamRecordPart[]) => void;
  readonly allowRefusedDisallowedTools?: boolean;
  readonly retry?: TransientOpenRetryOptions;
}

export interface OarWorkerLifecycleAdapterOptions {
  readonly keepaliveTtlMs?: number;
  readonly clock?: WorkerLifecycleClock;
  readonly persist?: (state: WorkerPersistedState) => void;
  readonly cleanupDescendants?: (nativeSessionId: string) => Promise<void> | void;
  readonly reopenSession?: (
    nativeSessionId: string,
    context: OarWorkerReopenContext,
  ) => Promise<OarRuntimeSession> | OarRuntimeSession;
  readonly stateForSession?: (sessionId: string) => WorkerPersistedState | undefined;
  readonly unackedBufferFor?: (sessionId: string) => readonly OarBufferedRecord[];
  readonly unackedSpoolFor?: (sessionId: string) => OarUnackedSpool;
  readonly persistedState?: WorkerPersistedState;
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
  /** First free oarSeq of this epoch when the caller already wrote records before the session. */
  readonly initialNextOarSeq?: number;
  readonly reportStatus: OarReportSessionStatus;
  readonly terminalStreamRecords?: (
    context: OarWorkerTerminalStreamContext,
  ) => Promise<readonly OarStreamRecordPart[]> | readonly OarStreamRecordPart[];
  readonly mcpServers?: readonly CredentialFreeMcpServerSpec[];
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
  readonly lifecycle?: OarWorkerLifecycleAdapterOptions;
  readonly onOpenStep?: (step: OpenStep) => void;
  readonly onMcpStartupFailure?: (failures: ReadonlyMap<string, McpStartupStatus>) => void;
  readonly stallAfterMs?: number;
  readonly onStall?: (info: StallInfo) => void;
  readonly onRawEvent?: (record: RawEvent) => void;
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

export type TerminalState = {
  readonly status: 'completed' | 'failed';
  readonly error?: string;
};

export function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

export function defaultStatusSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export async function reportStatusWithRetry(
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

export async function retryTransientRuntimeOpen<T>(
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
    const reason = error.code ?? error.failure;
    return {
      code: 'runtime_failure',
      reason,
      recoverableByColdOpen: reason === 'runtime_exited',
      message,
    };
  }
  return {
    code: 'unknown',
    recoverableByColdOpen: true,
    message,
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

const MAX_TRACKED_PREAMBLE_SESSIONS = 4096;
const INJECTED_PREAMBLE_NATIVE_SESSIONS = new Set<string>();

function markPreambleInjected(nativeSessionId: string): void {
  if (nativeSessionId === '') return;
  if (INJECTED_PREAMBLE_NATIVE_SESSIONS.has(nativeSessionId)) return;
  if (INJECTED_PREAMBLE_NATIVE_SESSIONS.size >= MAX_TRACKED_PREAMBLE_SESSIONS) {
    const oldest = INJECTED_PREAMBLE_NATIVE_SESSIONS.values().next().value;
    if (oldest !== undefined) INJECTED_PREAMBLE_NATIVE_SESSIONS.delete(oldest);
  }
  INJECTED_PREAMBLE_NATIVE_SESSIONS.add(nativeSessionId);
}

export function resetSystemPromptPreambleStateForTests(): void {
  INJECTED_PREAMBLE_NATIVE_SESSIONS.clear();
}

export function formatSystemPromptPreamble(preamble: string, prompt: string): string {
  const trimmed = preamble.trim();
  if (trimmed === '') return prompt;
  if (prompt.includes('<system_instructions>') && prompt.includes(trimmed)) {
    return prompt;
  }
  const fenced = `<system_instructions>\n${trimmed}\n</system_instructions>`;
  return prompt === '' ? fenced : `${fenced}\n\n${prompt}`;
}

function wrapSessionWithSystemPromptPreamble(
  session: OarRuntimeSession,
  droppedAppendSystemPrompt: string,
  resumedNativeSessionId: string | undefined,
): OarRuntimeSession {
  const trimmed = droppedAppendSystemPrompt.trim();
  if (trimmed === '') return session;
  const normalizedResume = resumedNativeSessionId?.trim() ?? '';
  if (normalizedResume !== '' && session.id === normalizedResume) {
    markPreambleInjected(session.id);
    return session;
  }
  if (INJECTED_PREAMBLE_NATIVE_SESSIONS.has(session.id)) {
    return session;
  }
  let pendingPreamble: string | null = trimmed;
  const consumePreamble = (input: string): string => {
    if (pendingPreamble !== null && !INJECTED_PREAMBLE_NATIVE_SESSIONS.has(session.id)) {
      const preamble = pendingPreamble;
      pendingPreamble = null;
      markPreambleInjected(session.id);
      return formatSystemPromptPreamble(preamble, input);
    }
    pendingPreamble = null;
    return input;
  };
  return new Proxy(session, {
    get(target, prop, receiver) {
      if (prop === 'prompt') {
        return (input: string, opts?: Parameters<OarRuntimeSession['prompt']>[1]) =>
          target.prompt(consumePreamble(input), opts);
      }
      if (prop === 'deliver') {
        return (input: string, opts?: Parameters<OarRuntimeSession['deliver']>[1]) =>
          target.deliver(consumePreamble(input), opts);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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
  let droppedAppendSystemPrompt: string | null = null;
  for (;;) {
    try {
      const session = await retryTransientRuntimeOpen(
        () => client.openSession(installation, current),
        extra?.retry,
      );
      return droppedAppendSystemPrompt !== null
        ? wrapSessionWithSystemPromptPreamble(session, droppedAppendSystemPrompt, options.resume)
        : session;
    } catch (error) {
      if (!(error instanceof UnsupportedOptionError)) throw error;
      const option = error.option;
      const isRefusable =
        OPTIONAL_REFUSABLE_OPTIONS.has(option) ||
        (extra?.allowRefusedDisallowedTools === true && option === 'disallowedTools');
      if (!isRefusable || !(option in current)) {
        throw error;
      }
      if (option === 'appendSystemPrompt' && typeof current.appendSystemPrompt === 'string') {
        droppedAppendSystemPrompt = current.appendSystemPrompt;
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

export function unavailableInstallationMessage(
  snapshot: InstallationSnapshot,
  runtime: HarnessRuntime = 'antigravity',
): string {
  if (snapshot.kind === 'not_found') return `${runtime} is not installed or unavailable: not_found`;
  if (snapshot.kind === 'unsupported') {
    return `${runtime} is unavailable (${snapshot.code}): ${snapshot.reason}`;
  }
  return `${runtime} is unavailable`;
}

export function turnFailureMessage(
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

export type TerminalRace<T> =
  { readonly terminal: true } | { readonly terminal: false; readonly value: T };

export async function raceTerminal<T>(
  promise: Promise<T>,
  terminalSeen: Promise<unknown>,
): Promise<TerminalRace<T>> {
  return Promise.race([
    promise.then((value) => ({ terminal: false as const, value })),
    terminalSeen.then(() => ({ terminal: true as const })),
  ]);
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

export async function forwardOarWorkerInputs(args: {
  readonly session: OarRuntimeSession;
  readonly pump: OarStreamRecordPump;
  readonly inputs: OarWorkerInputSource;
  readonly terminalSeen: Promise<unknown>;
  readonly isTerminal: () => boolean;
  readonly rejectInput: (error: string) => void;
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
          ...(input.origin !== undefined ? { origin: input.origin } : {}),
        },
      },
    ]);
    const appended = await raceTerminal(args.pump.waitForIdle(), args.terminalSeen);
    if (appended.terminal || args.isTerminal()) return;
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
    const deliverOptions = {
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
        isInterrupt
          ? args.session.deliver(
              input.text,
              buildInterruptDeliverOptions({
                ...deliverOptions,
                ...(input.maxWaitMs !== undefined ? { maxWaitMs: input.maxWaitMs } : {}),
              }),
            )
          : args.session.deliver(input.text, deliverOptions),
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
      if (outcome === 'rejected') {
        args.inputs.releaseRejected(input.clientMessageId);
      } else {
        args.inputs.markDelivered(input.clientMessageId);
      }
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
      await args.pump.waitForIdle().catch(() => {});
    }
    if (delivered.value.landed === 'rejected') {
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
