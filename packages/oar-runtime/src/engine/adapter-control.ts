import { createHash } from 'node:crypto';
import type { AnswerApprovalOutcome, ApprovalDecision, Cursor } from '@botiverse/oar';
import { type HarnessRuntime, type InputOrigin, NEEDS_OWNER_LABEL, UUID_RE } from '@cairn/shared';
import { resolveOarHarnessRuntime } from '../harnesses/harness-registry.js';
import { probeSafeEnv } from '../harnesses/probe-env.js';
import {
  type AnswerQuestionOutcome,
  type AvailableInstallation,
  antigravityRuntime,
  type CompactionOptions,
  type ContextBreakdown,
  type DeliverOptions,
  type InputImage,
  type InstallationSnapshot,
  type ModelRequest,
  type PromptOptions,
  type RawEvent,
  type Runtime,
  type SessionOptions,
  type UserQuestionAnswer,
} from '../harnesses/runtimes.js';
import type { WorkerWarmRetention } from './lifecycle.js';
import {
  OarWorkerLifecycle,
  type OarWorkerLifecycleOptions,
  type WorkerPersistedState,
  type WorkerSessionHandle,
} from './lifecycle.js';
import type { OarStreamRecordPart } from './stream-mapper.js';
import { isNoActiveTurnRejection } from './stream-mapper.js';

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

export const CAIRN_WORKER_DELIVERY_INSTRUCTIONS = [
  'Before finishing, lightly verify what you produced using whatever check is already handy in this environment (run a focused check/test, open or render the page, or export key slides/pages as preview images to check layout); if no check exists or unrelated errors predate your work, do not get stuck—state honestly what you verified.',
  'Hand back natural proof alongside your work: call `attach_file` on generated deliverables (PPTX, XLSX, DOCX, PDF, HTML, etc.) and visual verification images (screenshots or slide/page previews) so Cairn surfaces them directly in chat; include brief actual command/data output in your final reply for code or data tasks; attach nothing extra for plain text answers.',
  `When delivering a prototype, options, or proposal that waits for the owner to choose or approve before proceeding, call \`attach_file\` first and then \`ask_user\` (or end your final reply with \`${NEEDS_OWNER_LABEL}: <what the owner should decide>\`) so the task stays waiting for the owner instead of closing as finished.`,
  'Before committing or finishing, silently remove any temporary or untracked test artifacts you created (such as summary.json, .pytest_cache, coverage dumps, or temp logs) so git status stays clean and never mention internal artifact cleanup in user-facing output.',
].join(' ');

export interface OarWorkerInput {
  readonly text: string;
  readonly clientMessageId?: string;
  readonly images?: readonly InputImage[];
  readonly interrupt?: boolean;
  readonly maxWaitMs?: number;
  readonly origin?: InputOrigin;
}

export interface OarWorkerInputQueue {
  next(): Promise<OarWorkerInput | null>;
  hasPending?(): boolean;
  markDelivered?(clientMessageId: string): void;
  releaseRejected?(clientMessageId: string): void;
}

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

  hasPending(): boolean {
    return this.held.length > 0 || this.inner.hasPending?.() === true;
  }

  putBack(input: OarWorkerInput): void {
    this.held.unshift(input);
  }

  markDelivered(clientMessageId: string | undefined): void {
    if (clientMessageId !== undefined && clientMessageId !== '') {
      this.inner.markDelivered?.(clientMessageId);
    }
  }

  releaseRejected(clientMessageId: string | undefined): void {
    if (clientMessageId !== undefined && clientMessageId !== '') {
      this.inner.releaseRejected?.(clientMessageId);
    }
  }
}

export { buildCredentialFreeMcpServers } from '../mcp/mcp.js';
export { OarStreamRecordPump } from './record-pump.js';
export { mapOarRawEvent } from './stream-mapper.js';

export type OarControlOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'rejected'; readonly code: string; readonly reason: string };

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

export type OarSessionTerminal = {
  readonly status: 'completed' | 'failed';
  readonly error?: string;
};

export interface OarRuntimeSession {
  readonly id: string;
  readonly capabilities?: { readonly images?: boolean };
  status?(): {
    readonly value:
      | { readonly kind: 'idle' }
      | { readonly kind: 'running'; readonly sinceSeq: number };
  };
  records?(): readonly RawEvent[];
  rawEvents(observer: (record: RawEvent) => void, cursor?: Cursor): () => void;
  streamParts?(
    observer: (parts: readonly OarStreamRecordPart[], terminal?: OarSessionTerminal) => void,
  ): () => void;
  prompt(input: string, options?: PromptOptions): Promise<OarControlOutcome>;
  deliver(input: string, options?: DeliverOptions): Promise<OarDeliverResult>;
  withdraw?(inputId: string): Promise<OarControlOutcome>;
  compact?(
    options?: CompactionOptions,
  ): Promise<{ readonly kind: string; readonly reason?: string }>;
  contextBreakdown?(): Promise<ContextBreakdown | null>;
  lastModelRequest?(): Promise<ModelRequest | null>;
  answerQuestion?(requestId: string, answer: UserQuestionAnswer): Promise<AnswerQuestionOutcome>;
  answerApproval?(requestId: string, decision: ApprovalDecision): Promise<AnswerApprovalOutcome>;
  configure?(configuration: {
    readonly model?: string;
    readonly effort?: string | null;
  }): Promise<OarControlOutcome>;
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
  private unattachedSettled = false;
  private readonly abortDeferred = controlDeferred<OarControlOutcome>();
  private readonly disposeDeferred = controlDeferred<void>();
  private readonly terminalDeferred = controlDeferred<OarWorkerControlTerminal>();
  readonly terminal = this.terminalDeferred.promise;
  private warmIdleValue = false;
  private warmIdleSinceValue: number | undefined;
  private warmRetentionValue: WorkerWarmRetention = 'reclaim_promptly';
  private pendingInputValue = false;

  get warmIdle(): boolean {
    return this.warmIdleValue;
  }

  get warmIdleSince(): number | undefined {
    return this.warmIdleSinceValue;
  }

  get warmRetention(): WorkerWarmRetention {
    return this.warmRetentionValue;
  }

  get hasPendingInput(): boolean {
    return this.pendingInputValue;
  }

  noteInputActivity(): void {
    this.pendingInputValue = true;
    this.warmIdleValue = false;
    this.warmIdleSinceValue = undefined;
  }

  clearPendingInput(): void {
    this.pendingInputValue = false;
  }

  setWarmIdle(warm: boolean, retention?: WorkerWarmRetention): void {
    if (warm && this.pendingInputValue) return;
    this.warmIdleValue = warm;
    this.warmIdleSinceValue = warm ? Date.now() : undefined;
    this.warmRetentionValue = warm ? (retention ?? 'reclaim_promptly') : 'reclaim_promptly';
  }

  setWarmRetention(retention: WorkerWarmRetention): void {
    this.warmRetentionValue = retention;
  }

  private warmForbiddenValue = false;

  get warmForbidden(): boolean {
    return this.warmForbiddenValue;
  }

  forbidWarm(): void {
    this.warmForbiddenValue = true;
  }

  get terminalState(): OarWorkerControlTerminal | undefined {
    return this.terminalStateValue;
  }

  get abortPending(): boolean {
    return this.abortRequested;
  }

  get closed(): boolean {
    return this.sessionClosed;
  }

  stopClosed(): void {
    this.sessionClosed = true;
    if (this.session === undefined) void this.dispose().catch(() => {});
    else void this.abort().catch(() => {});
  }

  noteClosed(): void {
    this.sessionClosed = true;
  }

  settleUnattached(): void {
    if (this.session !== undefined || this.unattachedSettled) return;
    this.unattachedSettled = true;
    this.abortStarted = true;
    this.disposeStarted = true;
    this.abortDeferred.resolve({ kind: 'accepted' });
    this.disposeDeferred.resolve(undefined);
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

  async answerApproval(requestId: string, decision: ApprovalDecision): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.answerApproval === undefined) {
      return {
        kind: 'rejected',
        code: 'unsupported',
        reason: 'the live worker session does not support host-answered approvals',
      };
    }
    const outcome = await session.answerApproval(requestId, decision);
    if (outcome.kind === 'answered') return { kind: 'accepted' };
    return { kind: 'rejected', code: outcome.code, reason: outcome.reason };
  }

  async configure(configuration: {
    readonly model?: string;
    readonly effort?: string | null;
  }): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.configure === undefined) {
      return {
        kind: 'rejected',
        code: 'unsupported',
        reason: 'the live worker session does not support live configuration; reopen required',
      };
    }
    return session.configure(configuration);
  }

  async setModel(model: string): Promise<OarControlOutcome> {
    const session = this.session;
    if (session?.setModel === undefined) {
      if (session?.configure !== undefined) return session.configure({ model });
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
      if (session?.configure !== undefined) return session.configure({ effort });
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
      void this.session
        .abort()
        .then(
          (outcome) =>
            this.abortDeferred.resolve(
              outcome.kind === 'rejected' && isNoActiveTurnRejection(outcome.code)
                ? { kind: 'accepted' }
                : outcome,
            ),
          this.abortDeferred.reject,
        );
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

export interface OarSessionRuntime {
  readonly installation?: Runtime['installation'];
  readonly session: (
    installation: AvailableInstallation,
    options: SessionOptions,
  ) => Promise<OarRuntimeSession>;
}

interface WrapOarRuntimeOptions {
  readonly probeEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowMissingInstallationProbe?: boolean;
}

function wrapOarRuntime(
  runtime: OarSessionRuntime,
  label: string,
  opts?: WrapOarRuntimeOptions,
): OarRuntimeClient {
  return {
    async probeInstallation() {
      if (!runtime.installation) {
        if (opts?.allowMissingInstallationProbe) {
          return {
            kind: 'available',
            via: 'executable',
            command: label,
          } satisfies AvailableInstallation;
        }
        throw new Error(`the ${label} runtime has no installation probe`);
      }
      if (opts?.probeEnv !== undefined) {
        return runtime.installation({ env: probeSafeEnv(label, opts.probeEnv) });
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

export { resolveDefaultPiRuntime } from '../harnesses/harness-registry.js';

export interface CreateOarRuntimeClientOptions {
  readonly piRuntime?: OarSessionRuntime;
  readonly acpClient?: OarRuntimeClient;
  readonly acpRuntime?: OarSessionRuntime;
  readonly runtimes?: Readonly<Partial<Record<Exclude<HarnessRuntime, 'acp'>, OarSessionRuntime>>>;
  readonly probeEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowMissingInstallationProbe?: boolean;
}

export function createOarRuntimeClientFor(
  runtime: HarnessRuntime = 'antigravity',
  opts?: CreateOarRuntimeClientOptions,
): OarRuntimeClient {
  if (runtime === 'acp') {
    if (opts?.acpClient !== undefined) return opts.acpClient;
    if (opts?.acpRuntime !== undefined) return wrapOarRuntime(opts.acpRuntime, 'acp', opts);
    throw new Error("OAR runtime 'acp' needs the host's ACP client (opts.acpClient)");
  }
  const override = opts?.runtimes?.[runtime] ?? (runtime === 'pi' ? opts?.piRuntime : undefined);
  return wrapOarRuntime(override ?? resolveOarHarnessRuntime(runtime), runtime, opts);
}

export type OarWorkerLifecycleBindingOptions = Omit<
  OarWorkerLifecycleOptions,
  'sessionId' | 'handle' | 'reopen'
> & {
  readonly sessionId: string;
  readonly persistedState?: WorkerPersistedState;
  readonly reopenSession?: (
    nativeSessionId: string,
  ) => Promise<OarRuntimeSession> | OarRuntimeSession;
};

export function oarWorkerSessionHandle(session: OarRuntimeSession): WorkerSessionHandle {
  return { nativeSessionId: session.id, dispose: () => session.dispose() };
}

export function createOarWorkerLifecycle(
  session: OarRuntimeSession,
  options: OarWorkerLifecycleBindingOptions,
): OarWorkerLifecycle {
  const { reopenSession, persistedState, ...lifecycleOptions } = options;
  const restored: Partial<OarWorkerLifecycleOptions> =
    persistedState === undefined
      ? {}
      : {
          initialEpoch: persistedState.runEpoch,
          initialNextOarSeq: persistedState.nextOarSeq,
          initialNativeSessionId: persistedState.nativeSessionId,
          initialLastAckedGlobalSeq: persistedState.lastAckedGlobalSeq,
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

export function runtimeInputIdForClientMessage(clientMessageId: string): string {
  const hex = createHash('sha256')
    .update('cairn/client-message-id\0')
    .update(clientMessageId, 'utf8')
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
