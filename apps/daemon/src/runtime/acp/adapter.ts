import { tmpdir } from 'node:os';
import {
  AcpAgentCatalog,
  type AcpAgentCatalogEntry,
  type AcpAgentInfo,
  type AcpCatalogConfigOption,
  type AcpCatalogModeState,
  type AcpCatalogSnapshot,
} from './catalog.js';
import type { AcpAgentConfig } from './config.js';
import {
  ACP_RPC_ERROR_CODE,
  type AcpIncomingRequest,
  AcpProcess,
  AcpRequestRejectError,
} from './process.js';
import {
  type AcpPermissionPolicy,
  type AcpStreamRecordPart,
  acpPermissionRequestView,
  isLooseRecord,
  type LooseRecord,
  looseAt,
  mapAcpAbortRequested,
  mapAcpAgentExited,
  mapAcpAgentNotification,
  mapAcpDisposed,
  mapAcpPermissionAnswer,
  mapAcpQuestion,
  mapAcpSessionOpened,
  mapAcpTurnEnded,
  mapAcpUnsupportedClientMethod,
  selectAcpPermissionOption,
  stringAt,
} from './translate.js';

/**
 * ETA-shaped generic thin ACP runtime adapter (`Owner Decision 16`): launches
 * long-tail ACP v1 agents as stdio subprocesses behind Cairn's `SessionRuntime`
 * seam and folds their events into the unified host stream — one clean process
 * per session, permission requests auto-answered, unsupported capabilities
 * rejected with typed errors instead of silent drops.
 *
 * Wire format: ACP v1 over newline-delimited JSON-RPC 2.0. The zero-dep client
 * in `process.ts` is used deliberately — the biome seam gate reserves
 * `@agentclientprotocol/sdk` for `apps/daemon/src/backend/`.
 */

export const ACP_RUNTIME_ID = 'acp';
export const ACP_PROTOCOL_VERSION = 1;
/** Per-step timeout for catalog probes; live sessions have no request timeouts. */
export const ACP_PROBE_TIMEOUT_MS = 15_000;

const ACP_METHOD = {
  initialize: 'initialize',
  sessionNew: 'session/new',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  requestPermission: 'session/request_permission',
} as const;

/**
 * Honest capability advertisement: this thin adapter implements permission
 * answering only. Agents must not rely on client fs/terminal/elicitation.
 */
const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

const ACP_UNSUPPORTED_CLIENT_METHODS = new Set<string>([
  'fs/read_text_file',
  'fs/write_text_file',
  'terminal/create',
  'terminal/output',
  'terminal/release',
  'terminal/wait_for_exit',
  'terminal/kill',
  'elicitation/create',
  'elicitation/complete',
]);

/** Ask-user extension methods are recorded as questions, never auto-answered. */
const ACP_ASK_USER_METHODS = new Set<string>(['ask_user']);

/**
 * The runtime seam every worker runtime (OAR's AGY adapter, this generic ACP
 * adapter) exposes to the daemon. Modeled on ETA's runtime interface: catalog
 * for discovery, openSession for a per-task live session.
 */
export interface SessionRuntime<CatalogSnapshot, Session, OpenOptions> {
  readonly runtimeId: string;
  catalog(): Promise<CatalogSnapshot>;
  openSession(options: OpenOptions): Promise<Session>;
}

export interface AcpTurnResult {
  readonly status: 'completed' | 'aborted' | 'failed';
  readonly stopReason?: string;
  readonly error?: string;
}

export interface AcpSessionEvents {
  /** Ordered pre-`oarSeq` stream records; the host pump stamps sequence numbers. */
  readonly onRecord: (part: AcpStreamRecordPart) => void;
}

export interface AcpSessionOpenOptions {
  readonly agentId: string;
  /** Task worktree the agent subprocess runs in. */
  readonly cwd: string;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly events: AcpSessionEvents;
}

export interface AcpRuntimeSession {
  readonly agentId: string;
  /** ACP session id returned by `session/new`. */
  readonly sessionId: string;
  /** OS pid of the agent subprocess; `undefined` only if the spawn failed. */
  readonly agentPid: number | undefined;
  /** Run one prompt turn to completion; concurrent turns are a typed error. */
  prompt(input: string): Promise<AcpTurnResult>;
  /** Cancel the in-flight turn via `session/cancel`; a no-op when idle. */
  abort(): Promise<void>;
  /** SIGTERM -> SIGKILL teardown; leaves no orphan agent processes. */
  dispose(): Promise<void>;
}

/** Session open failure with the agent's stderr tail attached for diagnostics. */
export class AcpOpenError extends Error {
  constructor(
    message: string,
    readonly stderrTail: string,
  ) {
    super(message);
    this.name = 'AcpOpenError';
  }
}

export class AcpSessionDisposedError extends Error {
  constructor() {
    super('the ACP session is disposed');
    this.name = 'AcpSessionDisposedError';
  }
}

export class AcpTurnConflictError extends Error {
  constructor() {
    super('the ACP session already has a prompt turn in flight');
    this.name = 'AcpTurnConflictError';
  }
}

export class AcpAgentUnknownError extends Error {
  constructor(
    readonly agentId: string,
    readonly knownIds: readonly string[],
  ) {
    super(
      `unknown ACP agent id "${agentId}"; configured agents: ${knownIds.join(', ') || '(none)'}`,
    );
    this.name = 'AcpAgentUnknownError';
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

/**
 * Client-side request handler shared by probe connections and live sessions:
 * permission requests are auto-answered per policy (recorded as `approval`),
 * unsupported client methods and `ask_user` extensions are rejected with typed
 * JSON-RPC errors (recorded honestly before the rejection).
 */
function acpClientRequestHandler(args: {
  readonly agentId: string;
  readonly policy: AcpPermissionPolicy;
  readonly runtimeSessionId: () => string | undefined;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
}): (request: AcpIncomingRequest) => Promise<unknown> | unknown {
  return (request) => {
    const { method, params } = request;
    const runtimeSessionId = args.runtimeSessionId() ?? 'unopened';
    if (method === ACP_METHOD.requestPermission) {
      const choice = selectAcpPermissionOption(
        acpPermissionRequestView(params).options,
        args.policy,
      );
      args.onRecord(
        mapAcpPermissionAnswer({
          params,
          choice,
          policy: args.policy,
          agentId: args.agentId,
          runtimeSessionId,
        }),
      );
      if (choice === undefined) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: choice.optionId } };
    }
    if (ACP_ASK_USER_METHODS.has(method)) {
      args.onRecord(
        mapAcpQuestion({
          method,
          params,
          agentId: args.agentId,
          runtimeSessionId,
        }),
      );
      throw new AcpRequestRejectError({
        code: ACP_RPC_ERROR_CODE.unanswerable,
        message:
          'ask_user requires a human answer; the cairn thin ACP runtime adapter does not auto-answer questions',
        data: { method },
      });
    }
    const message = ACP_UNSUPPORTED_CLIENT_METHODS.has(method)
      ? `${method} is not implemented by the cairn thin ACP runtime adapter`
      : `method not found: ${method}`;
    args.onRecord(
      mapAcpUnsupportedClientMethod({
        method,
        code: ACP_RPC_ERROR_CODE.methodNotFound,
        message,
        agentId: args.agentId,
        runtimeSessionId,
      }),
    );
    throw new AcpRequestRejectError({
      code: ACP_RPC_ERROR_CODE.methodNotFound,
      message,
      data: { method },
    });
  };
}

interface SharedSessionState {
  sessionId: string | undefined;
  turnInFlight: boolean;
  disposed: boolean;
}

function connectAcpAgent(args: {
  readonly agent: AcpAgentConfig;
  readonly cwd: string;
  readonly policy: AcpPermissionPolicy;
  readonly shared: SharedSessionState;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
}): AcpProcess {
  const runtimeSessionId = () => args.shared.sessionId;
  return new AcpProcess(
    {
      command: args.agent.command,
      ...(args.agent.args !== undefined ? { args: args.agent.args } : {}),
      ...(args.agent.env !== undefined ? { env: args.agent.env } : {}),
      cwd: args.cwd,
    },
    {
      onRequest: acpClientRequestHandler({
        agentId: args.agent.id,
        policy: args.policy,
        runtimeSessionId,
        onRecord: args.onRecord,
      }),
      onNotification: (notification) => {
        args.onRecord(
          mapAcpAgentNotification({
            method: notification.method,
            params: notification.params,
            agentId: args.agent.id,
            runtimeSessionId: runtimeSessionId() ?? 'unopened',
          }),
        );
      },
      onUnparseableLine: (line) => {
        args.onRecord({
          at: Date.now(),
          kind: 'raw',
          payload: {
            source: 'acp',
            event: 'unparseable_line',
            agentId: args.agent.id,
            runtimeSessionId: runtimeSessionId() ?? 'unopened',
            line: line.slice(0, 2000),
          },
        });
      },
      onClose: (info) => {
        // A mid-turn exit is a real failure; the exit after a deliberate
        // dispose is expected and already covered by the `disposed` record.
        if (args.shared.disposed || args.shared.sessionId === undefined) return;
        args.onRecord(
          mapAcpAgentExited({
            agentId: args.agent.id,
            runtimeSessionId: args.shared.sessionId,
            code: info.code,
            signal: info.signal,
            ...(info.spawnError !== undefined ? { spawnError: info.spawnError } : {}),
          }),
        );
      },
    },
  );
}

function normalizeModes(raw: LooseRecord | undefined): AcpCatalogModeState | null {
  if (raw === undefined) return null;
  const currentModeId = stringAt(raw, 'currentModeId');
  const availableModes = Array.isArray(raw.availableModes) ? raw.availableModes : [];
  if (currentModeId === undefined) return null;
  const modes = availableModes
    .filter(isLooseRecord)
    .map((mode) => ({
      id: stringAt(mode, 'id') ?? '',
      name: stringAt(mode, 'name') ?? '',
    }))
    .filter((mode) => mode.id !== '' && mode.name !== '');
  return { currentModeId, availableModes: modes };
}

function normalizeConfigOption(raw: LooseRecord): AcpCatalogConfigOption | null {
  const id = stringAt(raw, 'id');
  const name = stringAt(raw, 'name');
  if (id === undefined || name === undefined) return null;
  const type = stringAt(raw, 'type') ?? 'unknown';
  const choices: { id: string; name: string }[] = [];
  if (type === 'select') {
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    for (const entry of rawOptions.filter(isLooseRecord)) {
      const group = Array.isArray(entry.options) ? entry.options.filter(isLooseRecord) : null;
      for (const choice of group ?? [entry]) {
        const choiceId = stringAt(choice, 'id');
        const choiceName = stringAt(choice, 'name');
        if (choiceId !== undefined && choiceName !== undefined) {
          choices.push({ id: choiceId, name: choiceName });
        }
      }
    }
  }
  return {
    id,
    name,
    type,
    category: stringAt(raw, 'category') ?? null,
    currentValue: stringAt(raw, 'currentValue') ?? null,
    choices,
  };
}

function entryFromHandshake(args: {
  readonly agent: AcpAgentConfig;
  readonly initialize: unknown;
  readonly newSession: unknown;
  readonly probedAt: number;
}): AcpAgentCatalogEntry {
  const init = isLooseRecord(args.initialize) ? args.initialize : {};
  const newSession = isLooseRecord(args.newSession) ? args.newSession : {};
  const protocolVersion = typeof init.protocolVersion === 'number' ? init.protocolVersion : null;
  if (protocolVersion === null) {
    throw new AcpOpenError('the ACP agent did not return a numeric protocolVersion', '');
  }
  const sessionId = stringAt(newSession, 'sessionId');
  if (sessionId === undefined) {
    throw new AcpOpenError('the ACP agent did not return a sessionId from session/new', '');
  }
  const agentInfoRaw = looseAt(init, 'agentInfo');
  const agentInfo: AcpAgentInfo | null =
    agentInfoRaw !== undefined &&
    stringAt(agentInfoRaw, 'name') !== undefined &&
    stringAt(agentInfoRaw, 'version') !== undefined
      ? {
          name: stringAt(agentInfoRaw, 'name') ?? '',
          version: stringAt(agentInfoRaw, 'version') ?? '',
        }
      : null;
  const authMethodsRaw = Array.isArray(init.authMethods) ? init.authMethods : [];
  const authMethods = authMethodsRaw
    .filter(isLooseRecord)
    .map((method) => stringAt(method, 'id') ?? '')
    .filter((id) => id !== '');
  const rawConfigOptions = Array.isArray(newSession.configOptions) ? newSession.configOptions : [];
  const configOptions = rawConfigOptions
    .filter(isLooseRecord)
    .map(normalizeConfigOption)
    .filter((option): option is AcpCatalogConfigOption => option !== null);
  return {
    status: 'available',
    agentId: args.agent.id,
    name: args.agent.name,
    protocolVersion,
    agentInfo,
    authMethods,
    modes: normalizeModes(looseAt(newSession, 'modes')),
    configOptions,
    probedAt: args.probedAt,
  };
}

/**
 * Probe one configured agent: `initialize` handshake plus an ephemeral
 * `session/new` in `cwd` (an empty directory) to discover modes and model
 * config options honestly. A failing probe yields an `unavailable` entry
 * instead of throwing, so one broken agent cannot hide the others.
 */
export async function probeAcpAgent(
  agent: AcpAgentConfig,
  options?: { cwd?: string; timeoutMs?: number; now?: () => number },
): Promise<AcpAgentCatalogEntry> {
  const cwd = options?.cwd ?? tmpdir();
  const timeoutMs = options?.timeoutMs ?? ACP_PROBE_TIMEOUT_MS;
  const now = options?.now ?? Date.now;
  let proc: AcpProcess | undefined;
  try {
    proc = connectAcpAgent({
      agent,
      cwd,
      policy: 'allow_once',
      shared: { sessionId: undefined, turnInFlight: false, disposed: false },
      onRecord: () => {},
    });
    const initialize = await proc.sendRequest(
      ACP_METHOD.initialize,
      { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: ACP_CLIENT_CAPABILITIES },
      timeoutMs,
    );
    const init = isLooseRecord(initialize) ? initialize : {};
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new AcpOpenError(
        `the ACP agent speaks protocol version ${String(init.protocolVersion)}; this adapter supports v${ACP_PROTOCOL_VERSION}`,
        proc.stderrTailForDiagnostics(),
      );
    }
    const newSession = await proc.sendRequest(
      ACP_METHOD.sessionNew,
      { cwd, mcpServers: [] },
      timeoutMs,
    );
    return entryFromHandshake({
      agent,
      initialize,
      newSession,
      probedAt: now(),
    });
  } catch (error) {
    return {
      status: 'unavailable',
      agentId: agent.id,
      name: agent.name,
      error: messageOf(error),
      probedAt: now(),
    };
  } finally {
    await proc?.dispose();
  }
}

/**
 * One live ACP session: an `initialize`d agent subprocess bound to an ACP
 * session id, streaming updates into the host sink until disposal.
 */
class AcpLiveSession implements AcpRuntimeSession {
  constructor(args: {
    readonly proc: AcpProcess;
    readonly agent: AcpAgentConfig;
    readonly policy: AcpPermissionPolicy;
    readonly shared: SharedSessionState;
    readonly sessionId: string;
    readonly onRecord: (part: AcpStreamRecordPart) => void;
  }) {
    this.proc = args.proc;
    this.agent = args.agent;
    this.policy = args.policy;
    this.shared = args.shared;
    this.sessionId = args.sessionId;
    this.onRecord = args.onRecord;
  }

  readonly sessionId: string;
  private readonly proc: AcpProcess;
  private readonly agent: AcpAgentConfig;
  private readonly policy: AcpPermissionPolicy;
  private readonly shared: SharedSessionState;
  private readonly onRecord: (part: AcpStreamRecordPart) => void;

  get agentId(): string {
    return this.agent.id;
  }

  get agentPid(): number | undefined {
    return this.proc.pid;
  }

  async prompt(input: string): Promise<AcpTurnResult> {
    if (this.shared.disposed) throw new AcpSessionDisposedError();
    if (this.shared.turnInFlight) throw new AcpTurnConflictError();
    this.shared.turnInFlight = true;
    try {
      const result = await this.proc.sendRequest(ACP_METHOD.sessionPrompt, {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: input }],
      });
      const stopReason = isLooseRecord(result) ? stringAt(result, 'stopReason') : undefined;
      if (stopReason === undefined) {
        throw new AcpOpenError(
          'the ACP agent returned a prompt response without stopReason',
          this.proc.stderrTailForDiagnostics(),
        );
      }
      const turn: AcpTurnResult =
        stopReason === 'cancelled'
          ? { status: 'aborted', stopReason }
          : { status: 'completed', stopReason };
      this.emit(this.turnEnded(turn));
      return turn;
    } catch (error) {
      const turn: AcpTurnResult = { status: 'failed', error: messageOf(error) };
      this.emit(this.turnEnded(turn));
      return turn;
    } finally {
      this.shared.turnInFlight = false;
    }
  }

  async abort(): Promise<void> {
    if (this.shared.disposed) throw new AcpSessionDisposedError();
    if (!this.shared.turnInFlight) return;
    this.onRecord(
      mapAcpAbortRequested({ agentId: this.agent.id, runtimeSessionId: this.sessionId }),
    );
    await this.proc.sendNotification(ACP_METHOD.sessionCancel, { sessionId: this.sessionId });
  }

  async dispose(): Promise<void> {
    if (this.shared.disposed) return;
    this.shared.disposed = true;
    const info = await this.proc.dispose();
    this.onRecord(
      mapAcpDisposed({
        agentId: this.agent.id,
        runtimeSessionId: this.sessionId,
        code: info.code,
        signal: info.signal,
      }),
    );
  }

  private emit(part: AcpStreamRecordPart): void {
    this.onRecord(part);
  }

  private turnEnded(turn: AcpTurnResult): AcpStreamRecordPart {
    return mapAcpTurnEnded({
      outcome: turn.status,
      ...(turn.stopReason !== undefined ? { stopReason: turn.stopReason } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      agentId: this.agent.id,
      runtimeSessionId: this.sessionId,
    });
  }
}

/**
 * Open a live session against a configured agent: spawn, handshake
 * (`initialize` -> `session/new`), and bind the update/permission streams.
 * A failed handshake tears the subprocess down before the error propagates.
 */
async function openAcpLiveSession(args: {
  readonly agent: AcpAgentConfig;
  readonly cwd: string;
  readonly policy: AcpPermissionPolicy;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
}): Promise<AcpLiveSession> {
  const shared: SharedSessionState = { sessionId: undefined, turnInFlight: false, disposed: false };
  const proc = connectAcpAgent({
    agent: args.agent,
    cwd: args.cwd,
    policy: args.policy,
    shared,
    onRecord: args.onRecord,
  });
  try {
    const initialize = await proc.sendRequest(ACP_METHOD.initialize, {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: ACP_CLIENT_CAPABILITIES,
    });
    const init = isLooseRecord(initialize) ? initialize : {};
    if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new AcpOpenError(
        `the ACP agent speaks protocol version ${String(init.protocolVersion)}; this adapter supports v${ACP_PROTOCOL_VERSION}`,
        proc.stderrTailForDiagnostics(),
      );
    }
    const newSession = await proc.sendRequest(ACP_METHOD.sessionNew, {
      cwd: args.cwd,
      mcpServers: [],
    });
    const newSessionRecord = isLooseRecord(newSession) ? newSession : {};
    const sessionId = stringAt(newSessionRecord, 'sessionId');
    if (sessionId === undefined) {
      throw new AcpOpenError(
        'the ACP agent did not return a sessionId from session/new',
        proc.stderrTailForDiagnostics(),
      );
    }
    shared.sessionId = sessionId;
    const session = new AcpLiveSession({
      proc,
      agent: args.agent,
      policy: args.policy,
      shared,
      sessionId,
      onRecord: args.onRecord,
    });
    args.onRecord(
      mapAcpSessionOpened({
        agentId: args.agent.id,
        runtimeSessionId: sessionId,
        agentPid: proc.pid,
        protocolVersion: ACP_PROTOCOL_VERSION,
      }),
    );
    return session;
  } catch (error) {
    shared.disposed = true;
    await proc.dispose();
    if (error instanceof AcpOpenError) throw error;
    throw new AcpOpenError(messageOf(error), proc.stderrTailForDiagnostics());
  }
}

export interface AcpSessionRuntimeOptions {
  readonly agents: readonly AcpAgentConfig[];
  /** Config version token; a change clears the catalog cache (see `acpConfigVersion`). */
  readonly configVersion?: () => string | null;
  /** Directory for ephemeral probe sessions; defaults to the OS temp dir. */
  readonly probeCwd?: string;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

/**
 * The generic thin ACP runtime behind Cairn's `SessionRuntime` seam. One
 * subprocess per session; the catalog caches probe results per agent with a
 * 5-minute TTL and config-change invalidation.
 */
export class AcpSessionRuntime
  implements SessionRuntime<AcpCatalogSnapshot, AcpRuntimeSession, AcpSessionOpenOptions>
{
  readonly runtimeId = ACP_RUNTIME_ID;

  private readonly agentsById: Map<string, AcpAgentConfig>;
  private readonly catalogCache: AcpAgentCatalog;
  private readonly policy: AcpPermissionPolicy;
  private readonly probeCwd: string;

  constructor(options: AcpSessionRuntimeOptions) {
    this.agentsById = new Map(options.agents.map((agent) => [agent.id, agent]));
    if (this.agentsById.size !== options.agents.length) {
      throw new AcpOpenError('duplicate agent ids in AcpSessionRuntime options', '');
    }
    this.policy = options.permissionPolicy ?? 'allow_once';
    this.probeCwd = options.probeCwd ?? tmpdir();
    this.catalogCache = new AcpAgentCatalog({
      probe: (agent, cwd) =>
        probeAcpAgent(agent, {
          cwd,
          ...(options.now !== undefined ? { now: options.now } : {}),
        }),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.configVersion !== undefined ? { configVersion: options.configVersion } : {}),
    });
  }

  /** Discover every configured agent (models/modes honestly probed, cached). */
  async catalog(): Promise<AcpCatalogSnapshot> {
    const entries = await Promise.all(
      [...this.agentsById.values()].map((agent) => this.catalogCache.get(agent, this.probeCwd)),
    );
    return { agents: entries };
  }

  async openSession(options: AcpSessionOpenOptions): Promise<AcpRuntimeSession> {
    const agent = this.agentsById.get(options.agentId);
    if (agent === undefined) {
      throw new AcpAgentUnknownError(options.agentId, [...this.agentsById.keys()]);
    }
    return openAcpLiveSession({
      agent,
      cwd: options.cwd,
      policy: options.permissionPolicy ?? this.policy,
      onRecord: options.events.onRecord,
    });
  }
}
