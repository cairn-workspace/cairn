import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AgentRole,
  type AnswerQuestionOutcome,
  type AvailableInstallation,
  antigravityPerAccountRuntime,
  antigravityRuntime,
  type ContextBreakdown,
  type ContextCompactionPlan,
  classifyOarSessionError,
  createAcpOarRuntime,
  createHomeAcpRuntime,
  createNativeOarQuotaTurnNormalizer,
  createOarHarnessRegistry,
  createOarRuntimeClientFor,
  createOarSessionLifecycle,
  type DeliverOptions,
  declaredSessionCapabilities,
  ensureHostToolsReadyAfterOpen,
  ensureStandardCliPathsInEnv,
  forkOarRuntimeSession,
  type HarnessDegradation,
  type HomeAcpRuntime,
  type HostToolsReadinessProbe,
  HostToolsUnavailableError,
  type InstallationSnapshot,
  type McpServer,
  type ModelRequest,
  mapOarRawEvent,
  type OarAppendRecords,
  type OarControlOutcome,
  type OarDeliverResult,
  type OarReportSessionStatus,
  type OarRuntimeClient,
  type OarRuntimeSession,
  type OarSessionForkResult,
  type OarStreamRecordPart,
  OarStreamRecordPump,
  type OarWorkerLifecycle,
  OPENCODE_COORDINATOR_DENIED_PERMISSIONS,
  OPENCODE_READ_ONLY_DENIED_PERMISSIONS,
  openOarRuntimeSession,
  planContextCompaction,
  planHarnessDegradations,
  prepareRoleSessionOpen,
  type RawEvent,
  type Runtime,
  resolveDefaultPiRuntime,
  type SessionOptions,
  UnsupportedOptionError,
  type UserQuestionAnswer,
  type WorkerPersistedState,
  withAcpToolPermissionPolicy,
  withOpencodeToolPermissionPolicy,
} from '@cairn/oar-runtime';
import {
  asRecord,
  type HarnessRuntime,
  type OarManagedHarnessRuntime,
  type OarSessionStatus,
  type QuotaGroup,
} from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import { eq } from 'drizzle-orm';
import type {
  ProviderCredentialStateMachine,
  ProviderFailureEvidence,
} from '../../accounts/providers/provider-state-machine.js';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import { CAIRN_TURN_LOCK_ENV } from '../../runtime/oar/oar-pi-turn-lock-extension.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';

export type CoordinatorHarnessRuntime = HarnessRuntime;

export interface CoordinatorRuntimeRegistry {
  get(runtime: CoordinatorHarnessRuntime): Runtime;
  has(runtime: string): runtime is CoordinatorHarnessRuntime;
  list(): readonly CoordinatorHarnessRuntime[];
}

export interface CreateCoordinatorRuntimeRegistryOptions {
  readonly overrides?: Partial<Record<CoordinatorHarnessRuntime, Runtime>>;
  readonly piRuntime?: Runtime;
  readonly dataDir?: string;
  readonly acpRuntime?: HomeAcpRuntime;
}

export function createCoordinatorRuntimeRegistry(
  options: CreateCoordinatorRuntimeRegistryOptions = {},
): CoordinatorRuntimeRegistry {
  const { acp: acpOverride, ...managedOverrides } = options.overrides ?? {};
  const piRuntime =
    managedOverrides.pi ??
    options.piRuntime ??
    resolveDefaultPiRuntime(dirname(fileURLToPath(import.meta.url)), { projectTrusted: false });
  const managed = createOarHarnessRegistry({
    piRuntime,
    ...(Object.keys(managedOverrides).length > 0
      ? { overrides: managedOverrides as Partial<Record<OarManagedHarnessRuntime, Runtime>> }
      : {}),
  });
  let cachedAcp: Runtime | undefined = acpOverride;
  const resolveAcp = (): Runtime => {
    if (cachedAcp === undefined) {
      cachedAcp = createAcpOarRuntime(
        options.acpRuntime ?? createHomeAcpRuntime(options.dataDir ?? join(homedir(), '.cairn')),
      );
    }
    return cachedAcp;
  };
  return {
    get(runtime) {
      return runtime === 'acp' ? resolveAcp() : managed.get(runtime);
    },
    has(runtime): runtime is CoordinatorHarnessRuntime {
      return runtime === 'acp' || managed.has(runtime);
    },
    list() {
      return [...managed.list(), 'acp'];
    },
  };
}

export function formatCoordinatorUnavailableInstallationError(
  runtime: CoordinatorHarnessRuntime,
  snapshot: Exclude<InstallationSnapshot, AvailableInstallation>,
): string {
  if (snapshot.kind === 'unsupported') {
    const command = 'command' in snapshot ? snapshot.command : undefined;
    const details = [snapshot.code, snapshot.reason, command].filter(
      (part): part is string => typeof part === 'string' && part.trim().length > 0,
    );
    return details.length > 0
      ? `Coordinator runtime ${runtime} is unavailable: ${snapshot.kind} (${details.join(': ')})`
      : `Coordinator runtime ${runtime} is unavailable: ${snapshot.kind}`;
  }
  return `Coordinator runtime ${runtime} is unavailable: ${snapshot.kind}`;
}

export interface LocalCoordinatorHostAdapter {
  readonly sessionId: string;
  readonly append: OarAppendRecords;
  readonly reportStatus: OarReportSessionStatus;
}

/**
 * Direct in-process host adapter for `@cairn/oar-runtime` against `OarStreamStore`.
 * Never goes through machine HTTP/SSE round-trips (`kind = 'coordinator'`, `machineId = null`).
 */
export function createLocalCoordinatorHostAdapter(args: {
  readonly store: OarStreamStore;
  readonly sessionId: string;
}): LocalCoordinatorHostAdapter {
  return {
    sessionId: args.sessionId,
    append: (input) => args.store.append(input),
    reportStatus: (input) =>
      args.store.updateSessionStatus({
        sessionId: input.sessionId,
        status: input.status as OarSessionStatus,
        ...(input.runtimeSessionId !== undefined
          ? { runtimeSessionId: input.runtimeSessionId }
          : {}),
      }),
  };
}

export interface CoordinatorLifecycleStore {
  load(sessionId: string): WorkerPersistedState | undefined;
  save(state: WorkerPersistedState): void;
}

function lifecycleSnapshotPath(streamsDir: string, sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-_]*$/.test(sessionId)) {
    throw new Error(`unsafe stream session id ${sessionId}`);
  }
  return join(streamsDir, `${sessionId}.lifecycle.json`);
}

/**
 * Durable Coordinator lifecycle state store backed by a 0600 JSON sidecar in `streamsDir`
 * with fallback reconstruction from the SQLite `session` row after restarts.
 */
export function createCoordinatorLifecycleStore(args: {
  readonly db: Db;
  readonly streamsDir: string;
}): CoordinatorLifecycleStore {
  return {
    load(sessionId: string): WorkerPersistedState | undefined {
      const path = lifecycleSnapshotPath(args.streamsDir, sessionId);
      if (existsSync(path)) {
        try {
          const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<WorkerPersistedState>;
          if (
            typeof raw.sessionId === 'string' &&
            typeof raw.nativeSessionId === 'string' &&
            typeof raw.runEpoch === 'number' &&
            typeof raw.lastAckedGlobalSeq === 'number' &&
            typeof raw.nextOarSeq === 'number'
          ) {
            return raw as WorkerPersistedState;
          }
        } catch {
          // Fall through to DB reconstruction if the sidecar is unreadable.
        }
      }
      const row = args.db.select().from(session).where(eq(session.id, sessionId)).get();
      if (!row?.runtimeSessionId) return undefined;
      const cursor = row.epochCursors[String(row.runEpoch)] ?? -1;
      const phase =
        row.status === 'warm_idle'
          ? 'warm_idle'
          : row.status === 'disposed'
            ? 'disposed'
            : 'active';
      return {
        sessionId: row.id,
        nativeSessionId: row.runtimeSessionId,
        runEpoch: row.runEpoch,
        lastAckedGlobalSeq: Math.max(0, row.nextGlobalSeq - 1),
        nextOarSeq: cursor + 1,
        phase,
      };
    },
    save(state: WorkerPersistedState): void {
      const path = lifecycleSnapshotPath(args.streamsDir, state.sessionId);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      chmodPosixSync(tmp, 0o600);
      renameSync(tmp, path);
    },
  };
}

export interface ExtractedProviderFailure {
  readonly failure: string;
  readonly credential?: 'missing' | 'rejected' | null;
  readonly status?: number | null;
  readonly reason?: string | null;
  readonly resetsAt?: string | number | null;
  readonly rateLimitType?: string | null;
  readonly quotaGroup?: QuotaGroup | null;
  readonly appealUrl?: string | null;
  readonly verificationUrl?: string | null;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function numberField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Extract structured provider failure evidence from an OAR `RawEvent` (`turn_ended` failed,
 * `response` rejected/exited) or an arbitrary thrown error.
 */
export function extractProviderFailureFromRawEvent(
  record: RawEvent,
): ExtractedProviderFailure | undefined {
  if (record.kind === 'frame' && record.agentPath.length === 0) {
    for (const event of record.body.events) {
      if (event.kind === 'turn_ended' && event.outcome.kind === 'failed') {
        const outcome: Record<string, unknown> = Object.fromEntries(Object.entries(event.outcome));
        const credentialRaw = stringField(outcome, 'credential');
        const credential =
          credentialRaw === 'missing' || credentialRaw === 'rejected' ? credentialRaw : undefined;
        const resetsAtRaw = outcome.resetsAt;
        const resetsAt =
          typeof resetsAtRaw === 'string' || typeof resetsAtRaw === 'number'
            ? resetsAtRaw
            : undefined;
        const quotaGroupRaw = stringField(outcome, 'quotaGroup');
        const quotaGroup =
          quotaGroupRaw === '3p' || quotaGroupRaw === 'gemini' ? quotaGroupRaw : undefined;
        return {
          failure: stringField(outcome, 'failure') ?? 'provider',
          ...(credential !== undefined ? { credential } : {}),
          ...(numberField(outcome, 'status') !== undefined
            ? { status: numberField(outcome, 'status') }
            : {}),
          ...(stringField(outcome, 'reason') !== undefined
            ? { reason: stringField(outcome, 'reason') }
            : {}),
          ...(resetsAt !== undefined ? { resetsAt } : {}),
          ...(stringField(outcome, 'rateLimitType') !== undefined
            ? { rateLimitType: stringField(outcome, 'rateLimitType') }
            : {}),
          ...(quotaGroup !== undefined ? { quotaGroup } : {}),
          ...(stringField(outcome, 'appealUrl') !== undefined
            ? { appealUrl: stringField(outcome, 'appealUrl') }
            : {}),
          ...(stringField(outcome, 'verificationUrl') !== undefined
            ? { verificationUrl: stringField(outcome, 'verificationUrl') }
            : {}),
        };
      }
    }
    return undefined;
  }
  if (record.kind === 'response' && record.body.kind === 'rejected') {
    return {
      failure: record.body.code,
      reason: record.body.reason,
    };
  }
  return undefined;
}

export function extractProviderFailureFromError(error: unknown): ExtractedProviderFailure {
  const obj = asRecord(error);
  const message =
    error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
  const status = obj ? numberField(obj, 'status') : undefined;
  const code = obj ? stringField(obj, 'code') : undefined;
  const failure = obj ? (stringField(obj, 'failure') ?? code ?? 'provider') : 'provider';
  const credentialRaw = obj ? stringField(obj, 'credential') : undefined;
  const credential =
    credentialRaw === 'missing' || credentialRaw === 'rejected' ? credentialRaw : undefined;
  const appealUrl = obj ? stringField(obj, 'appealUrl') : undefined;
  const verificationUrl = obj ? stringField(obj, 'verificationUrl') : undefined;
  const rateLimitType = obj ? stringField(obj, 'rateLimitType') : undefined;
  const resetsAtRaw = obj?.resetsAt;
  const resetsAt =
    typeof resetsAtRaw === 'string' || typeof resetsAtRaw === 'number' ? resetsAtRaw : undefined;
  return {
    failure,
    reason: message,
    ...(credential !== undefined ? { credential } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(rateLimitType !== undefined ? { rateLimitType } : {}),
    ...(appealUrl !== undefined ? { appealUrl } : {}),
    ...(verificationUrl !== undefined ? { verificationUrl } : {}),
  };
}

/**
 * Latch Coordinator provider failures through the same 4-state `ProviderCredentialStateMachine`
 * used by Workers (`usage_limit`, `credential_terminal`, `permission_error`, `provider_error`).
 */
export function recordCoordinatorProviderFailure(args: {
  readonly stateMachine: ProviderCredentialStateMachine;
  readonly provider: string;
  readonly credentialFingerprint: string;
  readonly evidence: ExtractedProviderFailure;
}) {
  const input: ProviderFailureEvidence = {
    provider: args.provider,
    credentialFingerprint: args.credentialFingerprint,
    failure: args.evidence.failure,
    ...(args.evidence.credential !== undefined ? { credential: args.evidence.credential } : {}),
    ...(args.evidence.status !== undefined ? { status: args.evidence.status } : {}),
    ...(args.evidence.reason !== undefined ? { reason: args.evidence.reason } : {}),
    ...(args.evidence.resetsAt !== undefined ? { resetsAt: args.evidence.resetsAt } : {}),
    ...(args.evidence.rateLimitType !== undefined
      ? { rateLimitType: args.evidence.rateLimitType }
      : {}),
    ...(args.evidence.appealUrl !== undefined ? { appealUrl: args.evidence.appealUrl } : {}),
    ...(args.evidence.verificationUrl !== undefined
      ? { verificationUrl: args.evidence.verificationUrl }
      : {}),
  };
  return args.stateMachine.recordFailure(input);
}

export const COORDINATOR_RESUME_TIMEOUT_MS = 8_000;

class CoordinatorResumeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Coordinator native session resume timed out after ${timeoutMs}ms`);
    this.name = 'CoordinatorResumeTimeoutError';
  }
}

function extractReadinessProbe(
  bridge: Partial<HostToolsReadinessProbe> | undefined,
): HostToolsReadinessProbe | undefined {
  if (
    bridge !== undefined &&
    typeof bridge.resetOpenReadiness === 'function' &&
    typeof bridge.lastToolsListCompletedAt === 'function'
  ) {
    return {
      resetOpenReadiness: bridge.resetOpenReadiness.bind(bridge),
      lastToolsListCompletedAt: bridge.lastToolsListCompletedAt.bind(bridge),
      ...(typeof bridge.waitForToolsListReady === 'function'
        ? { waitForToolsListReady: bridge.waitForToolsListReady.bind(bridge) }
        : {}),
      ...(typeof bridge.lastReadinessFailure === 'function'
        ? { lastReadinessFailure: bridge.lastReadinessFailure.bind(bridge) }
        : {}),
    };
  }
  return undefined;
}

async function reopenWithTimeout(
  reopen: () => Promise<OarRuntimeSession>,
  timeoutMs: number,
): Promise<OarRuntimeSession> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return reopen();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new CoordinatorResumeTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  });
  const reopenPromise = reopen().then(
    (session) => {
      if (timedOut) {
        void session.dispose().catch(() => {});
      }
      return session;
    },
    (error) => {
      if (timedOut) {
        return new Promise<never>(() => {});
      }
      throw error;
    },
  );
  try {
    return await Promise.race([reopenPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface CoordinatorSessionOpenOptions {
  readonly sessionId: string;
  readonly runtime: CoordinatorHarnessRuntime;
  readonly role?: AgentRole;
  readonly registry: CoordinatorRuntimeRegistry;
  readonly store: OarStreamStore;
  readonly lifecycleStore: CoordinatorLifecycleStore;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly accountEnv?: Readonly<Record<string, string>>;
  readonly appendSystemPrompt?: string;
  readonly mcpServers?: readonly McpServer[];
  readonly hostToolsBridge?: Partial<HostToolsReadinessProbe>;
  readonly verifyHostToolsHandshake?: boolean;
  readonly allowRefusedDisallowedTools?: boolean;
  readonly keepaliveTtlMs?: number;
  readonly resumeTimeoutMs?: number;
  readonly forceFreshNativeSession?: boolean;
  readonly resumeNativeSessionId?: string;
  readonly reopenSession?: (
    nativeSessionId: string,
    context: {
      client: OarRuntimeClient;
      installation: AvailableInstallation;
      sessionOptions: SessionOptions;
    },
  ) => Promise<OarRuntimeSession> | OarRuntimeSession;
  readonly onRawEvent?: (record: RawEvent) => void;
  readonly onProviderFailure?: (evidence: ExtractedProviderFailure) => void;
}

export interface CoordinatorHarnessSnapshot {
  readonly runtime: CoordinatorHarnessRuntime;
  readonly droppedOptions: readonly string[];
  readonly compaction: ContextCompactionPlan;
  readonly degradations: readonly HarnessDegradation[];
}

export interface LiveCoordinatorSession {
  readonly sessionId: string;
  readonly runtime: CoordinatorHarnessRuntime;
  readonly harness: CoordinatorHarnessSnapshot;
  readonly runtimeSessionId: string;
  readonly runEpoch: number;
  readonly lifecycle: OarWorkerLifecycle;
  readonly pump: OarStreamRecordPump;
  readonly recoveredFreshNative?: boolean;
  readonly runtimeImpl?: Runtime;
  readonly installation?: AvailableInstallation;
  prompt(input: string): Promise<OarControlOutcome>;
  deliver(input: string, options?: DeliverOptions): Promise<OarDeliverResult>;
  abort(): Promise<OarControlOutcome>;
  withdraw?(inputId: string): Promise<OarControlOutcome>;
  compact?(): Promise<{ readonly kind: string; readonly reason?: string }>;
  contextBreakdown?(): Promise<ContextBreakdown | null>;
  lastModelRequest?(): Promise<ModelRequest | null>;
  answerQuestion?(requestId: string, answer: UserQuestionAnswer): Promise<AnswerQuestionOutcome>;
  lastForkAnchor(): string | null;
  forkSession(options?: { readonly through?: string }): Promise<OarSessionForkResult>;
  configure?(config: {
    readonly model?: string;
    readonly effort?: string | null;
  }): Promise<OarControlOutcome>;
  setModel?(model: string): Promise<OarControlOutcome>;
  setEffort?(effort: string): Promise<OarControlOutcome>;
  dispose(): Promise<void>;
  waitForIdle(): Promise<void>;
}

function coordinatorHarnessSnapshot(args: {
  readonly runtime: CoordinatorHarnessRuntime;
  readonly runtimeImpl: Runtime;
  readonly installation: AvailableInstallation;
  readonly session: OarRuntimeSession;
  readonly dropParts: readonly OarStreamRecordPart[];
}): CoordinatorHarnessSnapshot {
  const droppedOptions = args.dropParts.flatMap((part) => {
    const option = (part.payload as { option?: unknown } | undefined)?.option;
    return typeof option === 'string' ? [option] : [];
  });
  const declaration = declaredSessionCapabilities(args.runtimeImpl, args.installation);
  const session = {
    canSteer: typeof args.session.steer === 'function',
    canCompact: typeof args.session.compact === 'function',
  };
  return {
    runtime: args.runtime,
    droppedOptions,
    compaction: planContextCompaction(declaration?.manualCompaction, session),
    degradations: planHarnessDegradations({
      runtime: args.runtime,
      declaration,
      session,
      droppedOptions,
    }),
  };
}

function isMissingNativeSessionError(error: unknown): boolean {
  const classified = classifyOarSessionError(error);
  if (classified.code !== 'unknown') return classified.recoverableByColdOpen;
  const msg = error instanceof Error ? error.message : String(error);
  return /session.*not found|session\(s\) there for cwd|ENOENT|no session/i.test(msg);
}

function isEffortMismatchError(error: unknown): boolean {
  if (error instanceof UnsupportedOptionError && error.option === 'effort') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return (
    /although (?:effort )?\S+ was requested/i.test(msg) ||
    /sends no effort/i.test(msg) ||
    /has no effort setting/i.test(msg) ||
    /instead of requested effort/i.test(msg) ||
    /so effort .* cannot be (?:confirmed|applied)/i.test(msg) ||
    /has no thinking level/i.test(msg) ||
    /did not apply (?:the requested )?effort/i.test(msg)
  );
}

async function openWithAppendFallback(
  client: OarRuntimeClient,
  installation: AvailableInstallation,
  options: SessionOptions,
  onDrop: (parts: readonly OarStreamRecordPart[]) => void,
  extra?: { readonly allowRefusedDisallowedTools?: boolean },
): Promise<OarRuntimeSession> {
  const firstDrops: OarStreamRecordPart[] = [];
  try {
    const session = await openOarRuntimeSession(
      client,
      installation,
      options,
      (parts) => {
        firstDrops.push(...parts);
      },
      extra,
    );
    if (firstDrops.length > 0) onDrop(firstDrops);
    return session;
  } catch (error) {
    if (options.effort !== undefined && isEffortMismatchError(error)) {
      const effortDrop: OarStreamRecordPart = {
        at: Date.now(),
        kind: 'lifecycle',
        payload: {
          event: 'session_option_unsupported',
          option: 'effort',
          reason: error instanceof Error ? error.message : String(error),
        },
      };
      const retryDrops: OarStreamRecordPart[] = [];
      const { effort: _dropped, ...withoutEffort } = options;
      const session = await openOarRuntimeSession(
        client,
        installation,
        withoutEffort,
        (parts) => {
          retryDrops.push(...parts);
        },
        extra,
      );
      onDrop([effortDrop, ...retryDrops]);
      return session;
    }
    if (firstDrops.length > 0) onDrop(firstDrops);
    throw error;
  }
}

/**
 * Open (or resume across `dispose -> resume` epochs) a local OAR Coordinator session,
 * wiring `@cairn/oar-runtime` lifecycle + `OarStreamRecordPump` directly to `OarStreamStore`.
 *
 * Isolation is single-path across every harness: an empty dedicated workspace `cwd`
 * (no repo mounted) plus role-scoped MCP tools (no per-runtime `disallowedTools` list).
 */

type CoordinatorNativeOpenOptions = Pick<
  CoordinatorSessionOpenOptions,
  | 'runtime'
  | 'role'
  | 'registry'
  | 'cwd'
  | 'model'
  | 'effort'
  | 'env'
  | 'accountEnv'
  | 'appendSystemPrompt'
  | 'mcpServers'
>;

async function prepareCoordinatorNativeOpen(opts: CoordinatorNativeOpenOptions): Promise<{
  readonly runtimeImpl: ReturnType<CoordinatorRuntimeRegistry['get']>;
  readonly client: OarRuntimeClient;
  readonly installation: AvailableInstallation;
  readonly baseOptions: SessionOptions;
  readonly allowRefusedDisallowedTools: boolean;
}> {
  ensureStandardCliPathsInEnv();
  const runtimeImpl = opts.registry.get(opts.runtime);
  const probeEnv: Record<string, string | undefined> = { ...process.env };
  for (const overlay of [opts.accountEnv, opts.env]) {
    if (overlay === undefined) continue;
    for (const [key, value] of Object.entries(overlay)) {
      if (value === null || value === undefined) {
        delete probeEnv[key];
      } else {
        probeEnv[key] = value;
      }
    }
  }
  const client =
    opts.runtime === 'acp'
      ? createOarRuntimeClientFor('acp', {
          acpRuntime: runtimeImpl,
          probeEnv,
          allowMissingInstallationProbe: true,
        })
      : createOarRuntimeClientFor(opts.runtime, {
          runtimes: { [opts.runtime]: runtimeImpl },
          probeEnv,
          allowMissingInstallationProbe: true,
        });
  const installationSnapshot = await client.probeInstallation();
  if (installationSnapshot.kind !== 'available') {
    throw new Error(
      formatCoordinatorUnavailableInstallationError(opts.runtime, installationSnapshot),
    );
  }
  const role: AgentRole = opts.role ?? 'coordinator';
  const prepared = prepareRoleSessionOpen({
    runtime: opts.runtime,
    role,
    ...(opts.mcpServers !== undefined ? { mcpServers: opts.mcpServers } : {}),
    sessionInput: {
      cwd: opts.cwd,
      ...(opts.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: opts.appendSystemPrompt }
        : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.runtime === 'claude' ? { userConfiguration: { exclude: ['mcp'] } } : {}),
    },
  });
  const sanitized = prepared.sessionOptions;
  const turnLockFile = opts.env?.[CAIRN_TURN_LOCK_ENV];
  const base: SessionOptions = {
    ...sanitized,
    ...(typeof turnLockFile === 'string' ||
    (opts.accountEnv !== undefined && Object.keys(opts.accountEnv).length > 0)
      ? {
          env: {
            ...(sanitized.env ?? {}),
            ...(opts.accountEnv ?? {}),
            ...(typeof turnLockFile === 'string' ? { [CAIRN_TURN_LOCK_ENV]: turnLockFile } : {}),
          },
        }
      : {}),
  };
  const baseOptions: SessionOptions =
    opts.runtime === 'acp'
      ? withAcpToolPermissionPolicy(base, {
          kind: 'mcp-server-allowlist',
          allowedServerNames: (prepared.effectiveMcpServers ?? []).map((server) => server.name),
        })
      : opts.runtime === 'opencode' && prepared.roleProfile.toolTier !== 'workspace'
        ? withOpencodeToolPermissionPolicy(
            base,
            prepared.roleProfile.toolTier === 'read_only'
              ? OPENCODE_READ_ONLY_DENIED_PERMISSIONS
              : OPENCODE_COORDINATOR_DENIED_PERMISSIONS,
            probeEnv,
          )
        : base;
  return {
    runtimeImpl,
    client,
    installation: installationSnapshot,
    baseOptions,
    allowRefusedDisallowedTools: prepared.allowRefusedDisallowedTools,
  };
}

export async function checkCoordinatorNativeOpen(
  opts: CoordinatorNativeOpenOptions,
): Promise<void> {
  const { client, installation, baseOptions, allowRefusedDisallowedTools } =
    await prepareCoordinatorNativeOpen(opts);
  const session = await openWithAppendFallback(
    client,
    installation,
    baseOptions,
    () => {},
    allowRefusedDisallowedTools ? { allowRefusedDisallowedTools: true } : undefined,
  );
  await session.dispose();
}

export async function openCoordinatorOarSession(
  opts: CoordinatorSessionOpenOptions,
): Promise<LiveCoordinatorSession> {
  const { runtimeImpl, client, installation, baseOptions, allowRefusedDisallowedTools } =
    await prepareCoordinatorNativeOpen(opts);
  const effectiveAllowRefusedDisallowedTools =
    opts.allowRefusedDisallowedTools ?? allowRefusedDisallowedTools;
  const host = createLocalCoordinatorHostAdapter({ store: opts.store, sessionId: opts.sessionId });

  const storedState = opts.lifecycleStore.load(opts.sessionId);
  const persistedState =
    storedState !== undefined && opts.resumeNativeSessionId !== undefined
      ? { ...storedState, nativeSessionId: opts.resumeNativeSessionId }
      : storedState;
  const openDropParts: OarStreamRecordPart[] = [];

  const reopenFn = async (nativeSessionId: string): Promise<OarRuntimeSession> => {
    if (opts.reopenSession) {
      return opts.reopenSession(nativeSessionId, {
        client,
        installation,
        sessionOptions: baseOptions,
      });
    }
    const resumeOpts: SessionOptions = {
      ...baseOptions,
      resume: nativeSessionId,
    };
    return openWithAppendFallback(
      client,
      installation,
      resumeOpts,
      (parts) => openDropParts.push(...parts),
      effectiveAllowRefusedDisallowedTools ? { allowRefusedDisallowedTools: true } : undefined,
    );
  };

  const resolvedRuntime = opts.registry.get(opts.runtime);
  const candidateProbe = extractReadinessProbe(opts.hostToolsBridge);
  const verifyHostToolsReadiness =
    candidateProbe !== undefined &&
    (opts.verifyHostToolsHandshake === true ||
      (opts.verifyHostToolsHandshake === undefined &&
        opts.runtime === 'antigravity' &&
        opts.reopenSession === undefined &&
        (resolvedRuntime === antigravityRuntime ||
          resolvedRuntime === antigravityPerAccountRuntime)));
  const readinessProbe = verifyHostToolsReadiness ? candidateProbe : undefined;

  const openWithReadinessGate = (
    openAttempt: () => Promise<OarRuntimeSession>,
    reopenAttempt: (previous: OarRuntimeSession) => Promise<OarRuntimeSession> = openAttempt,
    maxReopenRetries = 1,
  ): Promise<OarRuntimeSession> =>
    ensureHostToolsReadyAfterOpen({
      readiness: readinessProbe,
      openAttempt,
      reopenAttempt,
      maxReopenRetries,
      disposeSession: (sessionToDispose) => sessionToDispose.dispose().catch(() => {}),
      onLifecyclePart: (part) => {
        openDropParts.push(part);
      },
    });

  let openedSession: OarRuntimeSession;
  let resumedSession: OarRuntimeSession | undefined;
  let recoveredFreshNative = false;
  if (!opts.forceFreshNativeSession && persistedState?.nativeSessionId) {
    const targetNativeSessionId = persistedState.nativeSessionId;
    try {
      openedSession = await openWithReadinessGate(
        () =>
          reopenWithTimeout(
            () => reopenFn(targetNativeSessionId),
            opts.resumeTimeoutMs ?? COORDINATOR_RESUME_TIMEOUT_MS,
          ),
        undefined,
        0,
      );
      resumedSession = openedSession;
    } catch (error) {
      if (
        !(error instanceof CoordinatorResumeTimeoutError) &&
        !(error instanceof HostToolsUnavailableError) &&
        !isMissingNativeSessionError(error)
      ) {
        throw error;
      }
      recoveredFreshNative = true;
      openedSession = await openWithReadinessGate(
        () =>
          openWithAppendFallback(
            client,
            installation,
            baseOptions,
            (parts) => openDropParts.push(...parts),
            effectiveAllowRefusedDisallowedTools
              ? { allowRefusedDisallowedTools: true }
              : undefined,
          ),
        undefined,
        error instanceof HostToolsUnavailableError ? 0 : 1,
      );
    }
  } else {
    openedSession = await openWithReadinessGate(() =>
      openWithAppendFallback(
        client,
        installation,
        baseOptions,
        (parts) => openDropParts.push(...parts),
        effectiveAllowRefusedDisallowedTools ? { allowRefusedDisallowedTools: true } : undefined,
      ),
    );
  }

  const effectivePersistedState: WorkerPersistedState | undefined =
    (opts.forceFreshNativeSession || recoveredFreshNative) && persistedState !== undefined
      ? {
          sessionId: opts.sessionId,
          nativeSessionId: openedSession.id,
          runEpoch: persistedState.runEpoch + 1,
          lastAckedGlobalSeq: persistedState.lastAckedGlobalSeq,
          nextOarSeq: 0,
          phase: 'active',
          cleanupPending: false,
        }
      : persistedState;
  if (
    (opts.forceFreshNativeSession || recoveredFreshNative) &&
    effectivePersistedState !== undefined
  ) {
    opts.lifecycleStore.save(effectivePersistedState);
  }

  // Coordinator sessions run in the server process, so the server allocates their next
  // epoch and persists it before the pump streams; the lifecycle adopts it instead of
  // counting locally.
  const resumesDisposed = (effectivePersistedState?.phase ?? 'active') === 'disposed';
  const allocatedEpoch = resumesDisposed
    ? (effectivePersistedState?.runEpoch ?? 0) + 1
    : // Nothing was persisted, yet an open that was cut off may have left records behind. Numbering
      // from 0 in their epoch would clash with them on every try.
      (effectivePersistedState?.runEpoch ?? opts.store.unusedRunEpoch(opts.sessionId));
  opts.store.setRunEpoch(opts.sessionId, allocatedEpoch);

  const lifecycle = createOarSessionLifecycle(openedSession, {
    sessionId: opts.sessionId,
    ...(effectivePersistedState !== undefined ? { persistedState: effectivePersistedState } : {}),
    initialEpoch: allocatedEpoch,
    ...(resumesDisposed ? { initialNextOarSeq: 0 } : {}),
    ...(opts.keepaliveTtlMs !== undefined ? { keepaliveTtlMs: opts.keepaliveTtlMs } : {}),
    reopenSession: async (nativeSessionId) => {
      if (resumedSession !== undefined && resumedSession.id === nativeSessionId) {
        return resumedSession;
      }
      const reopened = await openWithReadinessGate(() => reopenFn(nativeSessionId));
      resumedSession = reopened;
      return reopened;
    },
    persist: (state) => {
      opts.lifecycleStore.save(state);
    },
    onTransition: (transition) => {
      if (transition.to === 'disposed') {
        void host.reportStatus({
          sessionId: opts.sessionId,
          status: 'disposed',
          runEpoch: transition.runEpoch,
          runtimeSessionId: transition.nativeSessionId,
        });
      } else if (transition.to === 'warm_idle') {
        void host.reportStatus({
          sessionId: opts.sessionId,
          status: 'warm_idle',
          runEpoch: transition.runEpoch,
          runtimeSessionId: transition.nativeSessionId,
        });
      } else if (transition.to === 'active') {
        void host.reportStatus({
          sessionId: opts.sessionId,
          status: 'active',
          runEpoch: transition.runEpoch,
          runtimeSessionId: transition.nativeSessionId,
        });
      }
    },
  });

  if (lifecycle.phase === 'warm_idle') {
    lifecycle.reuse();
  } else if (lifecycle.phase === 'disposed') {
    await lifecycle.resume({
      nativeSessionId: openedSession.id,
      dispose: () => openedSession.dispose(),
    });
  }

  const activeSession = resumedSession ?? openedSession;
  const configureFn =
    activeSession.configure !== undefined ? activeSession.configure.bind(activeSession) : undefined;
  const pump = new OarStreamRecordPump({
    sessionId: opts.sessionId,
    runEpoch: lifecycle.runEpoch,
    allocateOarSeq: () => lifecycle.takeOarSeq(),
    append: (appendInput) =>
      host.append(appendInput).then((response) => {
        const lastRecord = appendInput.records.at(-1);
        if (lastRecord !== undefined) lifecycle.ackThroughOarSeq(lastRecord.oarSeq);
        return response;
      }),
  });

  const enqueueParts = (parts: readonly OarStreamRecordPart[]): void => {
    if (parts.length === 0) return;
    if (lifecycle.phase === 'active') {
      pump.enqueueStamped(
        lifecycle
          .enqueue(parts)
          .map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload })),
      );
      return;
    }
    pump.enqueue(parts);
  };

  if (openDropParts.length > 0) {
    enqueueParts(openDropParts);
  }
  const harness = coordinatorHarnessSnapshot({
    runtime: opts.runtime,
    runtimeImpl,
    installation,
    session: activeSession,
    dropParts: openDropParts,
  });

  let latestForkAnchor: string | null = null;
  let activeModel = opts.model;
  const quotaNormalizer = createNativeOarQuotaTurnNormalizer({
    vendor: opts.runtime,
    getModel: () => activeModel,
  });
  const unsubscribe = activeSession.rawEvents(
    (record) => {
      try {
        if (record.kind === 'frame' && record.agentPath.length === 0) {
          for (const event of record.body.events) {
            if (
              event.kind === 'turn_ended' &&
              typeof event.forkAnchor === 'string' &&
              event.forkAnchor.trim() !== ''
            ) {
              latestForkAnchor = event.forkAnchor;
            }
          }
        }
        const normalized = quotaNormalizer.processRawEvent(record);
        if (normalized === null) return;
        enqueueParts(
          mapOarRawEvent(normalized, {
            hostAnsweredApprovals: activeSession.answerApproval !== undefined,
          }),
        );
        const providerFailure = extractProviderFailureFromRawEvent(normalized);
        if (providerFailure) {
          opts.onProviderFailure?.(providerFailure);
        }
        opts.onRawEvent?.(normalized);
      } catch (error) {
        pump.fail(error);
      }
    },
    { sessionId: activeSession.id, afterSeq: -1 },
  );

  await pump.waitForIdle();
  await host.reportStatus({
    sessionId: opts.sessionId,
    status: 'active',
    runEpoch: lifecycle.runEpoch,
    runtimeSessionId: activeSession.id,
  });

  return {
    sessionId: opts.sessionId,
    runtime: opts.runtime,
    harness,
    runtimeSessionId: activeSession.id,
    runEpoch: lifecycle.runEpoch,
    lifecycle,
    pump,
    runtimeImpl,
    installation,
    ...(recoveredFreshNative ? { recoveredFreshNative: true } : {}),
    prompt(input: string) {
      return activeSession.prompt(input);
    },
    deliver(input: string, options?: DeliverOptions) {
      return activeSession.deliver(input, options);
    },
    abort() {
      return activeSession.abort();
    },
    ...(activeSession.withdraw !== undefined
      ? {
          withdraw(inputId: string) {
            return activeSession.withdraw
              ? activeSession.withdraw(inputId)
              : Promise.resolve({
                  kind: 'rejected' as const,
                  code: 'unsupported',
                  reason: 'session does not support withdraw',
                });
          },
        }
      : {}),
    ...(activeSession.compact !== undefined
      ? { compact: activeSession.compact.bind(activeSession) }
      : {}),
    ...(activeSession.contextBreakdown !== undefined
      ? { contextBreakdown: activeSession.contextBreakdown.bind(activeSession) }
      : {}),
    ...(activeSession.lastModelRequest !== undefined
      ? { lastModelRequest: activeSession.lastModelRequest.bind(activeSession) }
      : {}),
    ...(activeSession.answerQuestion !== undefined
      ? { answerQuestion: activeSession.answerQuestion.bind(activeSession) }
      : {}),
    lastForkAnchor() {
      return latestForkAnchor;
    },
    forkSession(forkOptions?: { readonly through?: string }) {
      const through = forkOptions?.through ?? latestForkAnchor ?? undefined;
      return forkOarRuntimeSession({
        client,
        installation,
        sourceSessionId: activeSession.id,
        baseOptions,
        ...(through !== undefined ? { through } : {}),
        ...(runtimeImpl.refusedSessionOptions !== undefined
          ? { refusedSessionOptions: runtimeImpl.refusedSessionOptions }
          : {}),
      });
    },
    ...(configureFn !== undefined ? { configure: configureFn } : {}),
    ...(activeSession.setModel !== undefined
      ? (() => {
          const boundSetModel = activeSession.setModel.bind(activeSession);
          return {
            setModel: (model: string) => {
              activeModel = model;
              return boundSetModel(model);
            },
          };
        })()
      : configureFn !== undefined
        ? {
            setModel: (model: string) => {
              activeModel = model;
              return configureFn({ model });
            },
          }
        : {}),
    ...(activeSession.setEffort !== undefined
      ? { setEffort: activeSession.setEffort.bind(activeSession) }
      : configureFn !== undefined
        ? { setEffort: (effort: string) => configureFn({ effort }) }
        : {}),
    async waitForIdle() {
      await pump.waitForIdle();
    },
    async dispose() {
      try {
        await pump.waitForIdle();
      } finally {
        unsubscribe();
        if (lifecycle.phase === 'active') {
          lifecycle.enterWarmIdle();
        }
        await lifecycle.drain();
        await host.reportStatus({
          sessionId: opts.sessionId,
          status: 'disposed',
          runEpoch: lifecycle.runEpoch,
          runtimeSessionId: activeSession.id,
        });
      }
    },
  };
}
