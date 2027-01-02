import { tmpdir } from 'node:os';
import type { InputImage, McpServer } from '@botiverse/oar';
import { isAcpHistoryOnlySessionError } from '@cairn/shared';
import { createQuotaSignalTurnNormalizer } from '../../quota/quota-signal-normalizer.js';
import { SessionNotFoundError, UnsupportedOptionError } from '../runtimes.js';
import {
  cleanupNewEmptyAntigravityBrainDirs,
  isAntigravityAgyCommand,
  snapshotAntigravityBrainDirs,
} from './antigravity-brain-cleanup.js';
import {
  type AcpAgentCapabilitiesSummary,
  AcpAgentCatalog,
  type AcpAgentCatalogEntry,
  type AcpAgentInfo,
  type AcpCatalogConfigOption,
  type AcpCatalogSnapshot,
} from './catalog.js';
import {
  classifyAcpAuthState,
  doubaoCatalog,
  entryFromHandshake,
  findModelConfigOption,
  findThoughtLevelConfigOption,
  normalizeConfigOptions,
  parseAgentInfo,
  parseCapabilitiesSummary,
  resolveRequestedEffortValue,
} from './catalog-normalize.js';
import type { AcpAgentConfig, ResolvedAcpAgentConfig } from './config.js';
import {
  type DoubaoMcpFallbackInfo,
  sendAcpSessionOpenWithDoubaoFallback,
} from './doubao-mcp-diagnostics.js';
import {
  cleanupDoubaoProbeSession,
  formatDoubaoStorageOverflowHint,
  isDoubaoAcpAgent,
  isDoubaoStorageOverflowError,
  pruneDoubaoAcpStorageIfNeeded,
} from './doubao-storage-hygiene.js';
import { ACP_RPC_ERROR_CODE, AcpProcess, AcpRequestRejectError, acpChildEnv } from './process.js';
import {
  type AcpPermissionPolicy,
  type AcpStreamRecordPart,
  isLooseRecord,
  type LooseRecord,
  mapAcpAbortRequested,
  mapAcpAgentExited,
  mapAcpAgentNotification,
  mapAcpDisposed,
  mapAcpMcpFallback,
  mapAcpPromptUsage,
  mapAcpSessionOpened,
  mapAcpTurnEnded,
  stringAt,
} from './translate.js';
import {
  ACP_CLIENT_CAPABILITIES,
  ACP_CLIENT_INFO,
  ACP_METHOD,
  AcpOpenError,
  type AcpPromptImageInput,
  type AcpToolPermissionPolicy,
  acpClientRequestHandler,
  buildAcpWriteDenySandboxProfile,
  isSessionMissingRpcError,
  mergeAgentEnv,
  messageOf,
  serializeAcpMcpServers,
  sourceOf,
  toPromptContentBlocks,
} from './wire-helpers.js';

export const ACP_RUNTIME_ID = 'acp';
export const ACP_PROTOCOL_VERSION = 1;
export const ACP_PROBE_TIMEOUT_MS = 15_000;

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
  readonly onRecord: (part: AcpStreamRecordPart) => void;
}

export interface AcpSessionOpenOptions {
  readonly agentId: string;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  readonly mcpServers?: readonly McpServer[];
  readonly resume?: string;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly toolPermissionPolicy?: AcpToolPermissionPolicy;
  readonly events: AcpSessionEvents;
}

export type { AcpPromptImageInput };

export type AcpControlResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface AcpRuntimeSession {
  readonly agentId: string;
  readonly sessionId: string;
  readonly agentPid: number | undefined;
  readonly capabilities: { readonly images: boolean };
  prompt(input: string, images?: readonly AcpPromptImageInput[]): Promise<AcpTurnResult>;
  setModel(modelId: string): Promise<AcpControlResult>;
  setEffort(effort: string): Promise<AcpControlResult>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

export { AcpOpenError };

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

interface SharedSessionState {
  sessionId: string | undefined;
  currentModeId: string | undefined;
  turnInFlight: boolean;
  disposed: boolean;
  sawTurnUsageTokens: boolean;
  resetQuotaTurn?: () => void;
}

function connectAcpAgent(args: {
  readonly agent: AcpAgentConfig;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly cwd: string;
  readonly policy: AcpPermissionPolicy;
  readonly shared: SharedSessionState;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
  readonly toolPermissionPolicy?: AcpToolPermissionPolicy;
}): AcpProcess {
  const runtimeSessionId = () => args.shared.sessionId;
  const mergedEnv = mergeAgentEnv(args.agent.env, args.env);
  const writeSandboxProfile =
    args.toolPermissionPolicy !== undefined
      ? buildAcpWriteDenySandboxProfile(args.cwd, args.toolPermissionPolicy)
      : null;
  const quotaTurnNormalizer = createQuotaSignalTurnNormalizer({
    vendor: args.agent.id,
  });
  args.shared.resetQuotaTurn = () => quotaTurnNormalizer.resetTurn();
  return new AcpProcess(
    {
      command: writeSandboxProfile !== null ? '/usr/bin/sandbox-exec' : args.agent.command,
      ...(writeSandboxProfile !== null
        ? { args: ['-p', writeSandboxProfile, args.agent.command, ...(args.agent.args ?? [])] }
        : args.agent.args !== undefined
          ? { args: args.agent.args }
          : {}),
      ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
      cwd: args.cwd,
    },
    {
      onRequest: acpClientRequestHandler({
        agentId: args.agent.id,
        policy: args.policy,
        cwd: args.cwd,
        runtimeSessionId,
        onRecord: args.onRecord,
        ...(args.toolPermissionPolicy !== undefined
          ? { toolPermissionPolicy: args.toolPermissionPolicy }
          : {}),
      }),
      onNotification: (notification) => {
        if (notification.method === 'session/update' && isLooseRecord(notification.params)) {
          const update = isLooseRecord(notification.params.update)
            ? notification.params.update
            : {};
          if (
            update.sessionUpdate === 'current_mode_update' &&
            typeof update.currentModeId === 'string'
          ) {
            args.shared.currentModeId = update.currentModeId;
          }
        }
        const record = mapAcpAgentNotification({
          method: notification.method,
          params: notification.params,
          agentId: args.agent.id,
          runtimeSessionId: runtimeSessionId() ?? 'unopened',
        });
        const normalized = quotaTurnNormalizer.processRecord(record);
        if (normalized === null) return;
        if (
          args.shared.turnInFlight &&
          normalized.kind === 'usage' &&
          isLooseRecord(normalized.payload) &&
          isLooseRecord(normalized.payload.tokens)
        ) {
          args.shared.sawTurnUsageTokens = true;
        }
        args.onRecord(normalized);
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

async function initializeAcpProcess(
  proc: AcpProcess,
  timeoutMs?: number,
): Promise<{
  readonly initialize: LooseRecord;
  readonly capabilities: AcpAgentCapabilitiesSummary;
  readonly agentInfo: AcpAgentInfo | null;
  readonly authMethodsCount: number;
}> {
  const raw = await proc.sendRequest(
    ACP_METHOD.initialize,
    {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: ACP_CLIENT_CAPABILITIES,
      clientInfo: ACP_CLIENT_INFO,
    },
    timeoutMs,
  );
  const init = isLooseRecord(raw) ? raw : {};
  if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new AcpOpenError(
      `the ACP agent speaks protocol version ${String(init.protocolVersion)}; this adapter supports v${ACP_PROTOCOL_VERSION}`,
      proc.stderrTailForDiagnostics(),
    );
  }
  const authMethodsCount = Array.isArray(init.authMethods) ? init.authMethods.length : 0;
  return {
    initialize: init,
    capabilities: parseCapabilitiesSummary(init),
    agentInfo: parseAgentInfo(init),
    authMethodsCount,
  };
}

export async function probeAcpAgent(
  agent: AcpAgentConfig | ResolvedAcpAgentConfig,
  options?: { cwd?: string; timeoutMs?: number; now?: () => number },
): Promise<AcpAgentCatalogEntry> {
  const cwd = options?.cwd ?? tmpdir();
  const timeoutMs = options?.timeoutMs ?? ACP_PROBE_TIMEOUT_MS;
  const now = options?.now ?? Date.now;
  const trackAntigravityBrain = isAntigravityAgyCommand(agent.command);
  const isDoubao = isDoubaoAcpAgent(agent.id, agent.command);
  const probeEnv = trackAntigravityBrain || isDoubao ? acpChildEnv(agent.env) : undefined;
  const brainBefore =
    trackAntigravityBrain && probeEnv !== undefined
      ? snapshotAntigravityBrainDirs(probeEnv)
      : undefined;
  if (isDoubao && probeEnv !== undefined) {
    pruneDoubaoAcpStorageIfNeeded({ env: probeEnv });
  }
  let proc: AcpProcess | undefined;
  let initInfo: Awaited<ReturnType<typeof initializeAcpProcess>> | undefined;
  let openedSessionId: string | undefined;
  try {
    proc = connectAcpAgent({
      agent,
      cwd,
      policy: 'allow_once',
      shared: {
        sessionId: undefined,
        currentModeId: undefined,
        turnInFlight: false,
        disposed: false,
        sawTurnUsageTokens: false,
      },
      onRecord: () => {},
    });
    initInfo = await initializeAcpProcess(proc, timeoutMs);
    const [newSession, accountModels] = await Promise.all([
      proc.sendRequest(ACP_METHOD.sessionNew, { cwd, mcpServers: [] }, timeoutMs),
      doubaoCatalog(agent, cwd, timeoutMs),
    ]);
    if (isLooseRecord(newSession)) {
      openedSessionId = stringAt(newSession, 'sessionId');
    }
    return entryFromHandshake({
      agent,
      initialize: initInfo.initialize,
      newSession,
      accountModels,
      probedAt: now(),
    });
  } catch (error) {
    const stderrTail = proc?.stderrTailForDiagnostics() ?? '';
    const source = sourceOf(agent);
    const authState = classifyAcpAuthState({
      error,
      stderrTail,
      sawInitialize: initInfo !== undefined,
      authMethodsCount: initInfo?.authMethodsCount ?? 0,
    });
    const version = initInfo?.agentInfo?.version?.trim().slice(0, 64);
    const detail = messageOf(error);
    const baseErrorText =
      stderrTail.trim() !== '' && !detail.includes(stderrTail.trim())
        ? `${detail} (${stderrTail.trim().slice(0, 200)})`
        : detail;
    const errorText =
      isDoubao && isDoubaoStorageOverflowError(error)
        ? `${baseErrorText} [${formatDoubaoStorageOverflowHint({ env: probeEnv })}]`
        : baseErrorText;
    return {
      status: 'unavailable',
      agentId: agent.id,
      name: agent.name,
      ...(source !== undefined ? { source } : {}),
      ...(authState !== undefined ? { authState } : {}),
      ...(version !== undefined && version !== '' ? { version } : {}),
      error: errorText,
      probedAt: now(),
    };
  } finally {
    const agentCaps =
      initInfo !== undefined && isLooseRecord(initInfo.initialize.agentCapabilities)
        ? initInfo.initialize.agentCapabilities
        : undefined;
    const sessionCaps =
      agentCaps !== undefined && isLooseRecord(agentCaps.sessionCapabilities)
        ? agentCaps.sessionCapabilities
        : undefined;
    const supportsClose = sessionCaps?.close !== undefined && sessionCaps.close !== false;
    if (proc !== undefined && openedSessionId !== undefined && supportsClose) {
      await proc
        .sendRequest(
          ACP_METHOD.sessionClose,
          { sessionId: openedSessionId },
          Math.min(timeoutMs, 3_000),
        )
        .catch(() => {});
    }
    await proc?.dispose();
    if (probeEnv !== undefined && brainBefore !== undefined) {
      cleanupNewEmptyAntigravityBrainDirs(probeEnv, brainBefore, {
        ...(openedSessionId !== undefined ? { sessionId: openedSessionId } : {}),
      });
    }
    if (isDoubao && openedSessionId !== undefined && probeEnv !== undefined) {
      cleanupDoubaoProbeSession({ sessionId: openedSessionId, env: probeEnv });
    }
  }
}

async function applyAcpModelChange(args: {
  readonly proc: AcpProcess;
  readonly sessionId: string;
  readonly modelId: string;
  readonly configOptions: readonly AcpCatalogConfigOption[];
}): Promise<AcpCatalogConfigOption[]> {
  const modelOpt = findModelConfigOption(args.configOptions);
  if (modelOpt !== undefined && modelOpt.currentValue === args.modelId) {
    return [...args.configOptions];
  }
  const viaConfig = async () => {
    const res = await args.proc.sendRequest(ACP_METHOD.sessionSetConfigOption, {
      sessionId: args.sessionId,
      configId: modelOpt?.id ?? 'model',
      value: args.modelId,
    });
    const rec = isLooseRecord(res) ? res : {};
    const next = normalizeConfigOptions(rec.configOptions);
    return next.length > 0 ? next : [...args.configOptions];
  };
  const viaSetModel = async () => {
    const res = await args.proc.sendRequest(ACP_METHOD.sessionSetModel, {
      sessionId: args.sessionId,
      modelId: args.modelId,
    });
    const rec = isLooseRecord(res) ? res : {};
    const next = normalizeConfigOptions(rec.configOptions);
    return next.length > 0 ? next : [...args.configOptions];
  };
  if (modelOpt !== undefined) {
    try {
      return await viaConfig();
    } catch (error) {
      if (
        error instanceof AcpRequestRejectError &&
        error.rpc.code === ACP_RPC_ERROR_CODE.methodNotFound
      ) {
        return await viaSetModel();
      }
      throw error;
    }
  }
  try {
    return await viaSetModel();
  } catch (error) {
    if (
      error instanceof AcpRequestRejectError &&
      error.rpc.code === ACP_RPC_ERROR_CODE.methodNotFound
    ) {
      return await viaConfig();
    }
    throw error;
  }
}

async function applyAcpEffortChange(args: {
  readonly proc: AcpProcess;
  readonly sessionId: string;
  readonly effort: string;
  readonly configOptions: readonly AcpCatalogConfigOption[];
}): Promise<AcpCatalogConfigOption[]> {
  const thoughtOpt = findThoughtLevelConfigOption(args.configOptions);
  if (thoughtOpt === undefined) {
    throw new UnsupportedOptionError(
      'effort',
      `the ACP agent exposes no thought_level config option, so effort ${args.effort} cannot be applied`,
    );
  }
  const value = resolveRequestedEffortValue(thoughtOpt, args.effort);
  const res = await args.proc.sendRequest(ACP_METHOD.sessionSetConfigOption, {
    sessionId: args.sessionId,
    configId: thoughtOpt.id,
    value,
  });
  const rec = isLooseRecord(res) ? res : {};
  const next = normalizeConfigOptions(rec.configOptions);
  return next.length > 0 ? next : [...args.configOptions];
}

const ACP_POLICY_MODE_RPC_TIMEOUT_MS = 5_000;

async function sendPolicyModeRequest(
  proc: AcpProcess,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      proc.sendRequest(method, params),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`timed out after ${ACP_POLICY_MODE_RPC_TIMEOUT_MS}ms`));
        }, ACP_POLICY_MODE_RPC_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function ensureAcpDefaultPermissionMode(args: {
  readonly proc: AcpProcess;
  readonly sessionId: string;
  readonly shared: SharedSessionState;
  readonly configOptions: AcpCatalogConfigOption[];
}): Promise<AcpCatalogConfigOption[]> {
  if (args.shared.currentModeId === 'default') return args.configOptions;

  let configOptions = args.configOptions;
  const permissionOpt = args.configOptions.find((option) => option.id === '_permissions');
  if (permissionOpt !== undefined && permissionOpt.currentValue !== 'ask_always') {
    try {
      const res = await sendPolicyModeRequest(args.proc, ACP_METHOD.sessionSetConfigOption, {
        sessionId: args.sessionId,
        configId: '_permissions',
        value: 'ask_always',
      });
      const rec = isLooseRecord(res) ? res : {};
      const next = normalizeConfigOptions(rec.configOptions);
      if (next.length > 0) configOptions = next;
    } catch {
      // Handled by the fail-closed mode check below.
    }
    const updatedPerm = configOptions.find((option) => option.id === '_permissions');
    if (updatedPerm?.currentValue === 'ask_always') {
      args.shared.currentModeId = 'default';
    }
  }

  // ACP `modes` is optional: agents that never report a currentModeId do not implement
  // session/set_mode, so never send it to them (permission safety comes from request_permission).
  if (args.shared.currentModeId !== undefined && args.shared.currentModeId !== 'default') {
    try {
      await sendPolicyModeRequest(args.proc, ACP_METHOD.sessionSetMode, {
        sessionId: args.sessionId,
        modeId: 'default',
      });
    } catch {
      // Handled by the fail-closed mode check below.
    }
    for (let attempt = 0; attempt < 20 && args.shared.currentModeId !== 'default'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  if (args.shared.currentModeId !== undefined && args.shared.currentModeId !== 'default') {
    throw new AcpOpenError(
      `Coordinator ACP policy requires permission mode "default" (never bypass_permissions or plan); agent mode is ${JSON.stringify(args.shared.currentModeId ?? null)}`,
      args.proc.stderrTailForDiagnostics(),
    );
  }
  return configOptions;
}

class AcpLiveSession implements AcpRuntimeSession {
  constructor(args: {
    readonly proc: AcpProcess;
    readonly agent: AcpAgentConfig;
    readonly shared: SharedSessionState;
    readonly sessionId: string;
    readonly imagePrompt: boolean;
    readonly initialConfigOptions: readonly AcpCatalogConfigOption[];
    readonly onRecord: (part: AcpStreamRecordPart) => void;
  }) {
    this.proc = args.proc;
    this.agent = args.agent;
    this.shared = args.shared;
    this.sessionId = args.sessionId;
    this.capabilities = { images: args.imagePrompt };
    this.configOptions = [...args.initialConfigOptions];
    this.onRecord = args.onRecord;
  }

  readonly sessionId: string;
  readonly capabilities: { readonly images: boolean };
  private readonly proc: AcpProcess;
  private readonly agent: AcpAgentConfig;
  private readonly shared: SharedSessionState;
  private configOptions: AcpCatalogConfigOption[];
  private readonly onRecord: (part: AcpStreamRecordPart) => void;

  get agentId(): string {
    return this.agent.id;
  }

  get agentPid(): number | undefined {
    return this.proc.pid;
  }

  async prompt(input: string, images?: readonly AcpPromptImageInput[]): Promise<AcpTurnResult> {
    if (this.shared.disposed) throw new AcpSessionDisposedError();
    if (this.shared.turnInFlight) throw new AcpTurnConflictError();
    if (images !== undefined && images.length > 0 && !this.capabilities.images) {
      return {
        status: 'failed',
        error: 'the ACP agent does not advertise image prompt capability',
      };
    }
    this.shared.turnInFlight = true;
    this.shared.sawTurnUsageTokens = false;
    this.shared.resetQuotaTurn?.();
    try {
      const prompt = toPromptContentBlocks(input, images);
      const result = await this.proc.sendRequest(ACP_METHOD.sessionPrompt, {
        sessionId: this.sessionId,
        prompt,
      });
      const stopReason = isLooseRecord(result) ? stringAt(result, 'stopReason') : undefined;
      if (stopReason === undefined) {
        throw new AcpOpenError(
          'the ACP agent returned a prompt response without stopReason',
          this.proc.stderrTailForDiagnostics(),
        );
      }
      if (!this.shared.sawTurnUsageTokens) {
        const usageRecord = mapAcpPromptUsage(result);
        if (usageRecord !== undefined) {
          this.shared.sawTurnUsageTokens = true;
          this.onRecord(usageRecord);
        }
      }
      const turn: AcpTurnResult =
        stopReason === 'cancelled'
          ? { status: 'aborted', stopReason }
          : { status: 'completed', stopReason };
      this.onRecord(this.turnEnded(turn));
      return turn;
    } catch (error) {
      const message = messageOf(error);
      const turn: AcpTurnResult = { status: 'failed', error: message };
      this.onRecord(this.turnEnded(turn));
      if (isAcpHistoryOnlySessionError(message)) {
        await this.dispose().catch(() => {});
      }
      return turn;
    } finally {
      this.shared.turnInFlight = false;
    }
  }

  async setModel(modelId: string): Promise<AcpControlResult> {
    if (this.shared.disposed) return { ok: false, reason: new AcpSessionDisposedError().message };
    if (this.shared.turnInFlight) return { ok: false, reason: new AcpTurnConflictError().message };
    try {
      this.configOptions = await applyAcpModelChange({
        proc: this.proc,
        sessionId: this.sessionId,
        modelId,
        configOptions: this.configOptions,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: messageOf(error) };
    }
  }

  async setEffort(effort: string): Promise<AcpControlResult> {
    if (this.shared.disposed) return { ok: false, reason: new AcpSessionDisposedError().message };
    if (this.shared.turnInFlight) return { ok: false, reason: new AcpTurnConflictError().message };
    try {
      this.configOptions = await applyAcpEffortChange({
        proc: this.proc,
        sessionId: this.sessionId,
        effort,
        configOptions: this.configOptions,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: messageOf(error) };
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

async function openAcpLiveSession(args: {
  readonly agent: AcpAgentConfig;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  readonly mcpServers?: readonly McpServer[];
  readonly resume?: string;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly policy: AcpPermissionPolicy;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
  readonly toolPermissionPolicy?: AcpToolPermissionPolicy;
}): Promise<AcpLiveSession> {
  if (isDoubaoAcpAgent(args.agent.id, args.agent.command)) {
    const liveEnv = acpChildEnv(mergeAgentEnv(args.agent.env, args.env));
    pruneDoubaoAcpStorageIfNeeded({
      env: liveEnv,
      ...(args.resume !== undefined && args.resume.trim() !== ''
        ? { preserveSessionIds: new Set([args.resume.trim()]) }
        : {}),
    });
  }
  const shared: SharedSessionState = {
    sessionId: undefined,
    currentModeId: undefined,
    turnInFlight: false,
    disposed: false,
    sawTurnUsageTokens: false,
  };
  const proc = connectAcpAgent({
    agent: args.agent,
    ...(args.env !== undefined ? { env: args.env } : {}),
    cwd: args.cwd,
    policy: args.policy,
    shared,
    onRecord: args.onRecord,
    ...(args.toolPermissionPolicy !== undefined
      ? { toolPermissionPolicy: args.toolPermissionPolicy }
      : {}),
  });
  try {
    const init = await initializeAcpProcess(proc);
    const acpMcpServers = serializeAcpMcpServers(
      args.mcpServers,
      init.capabilities.httpMcp === true,
    );

    let sessionId: string | undefined;
    let configOptions: AcpCatalogConfigOption[] = [];
    let mcpFallback: DoubaoMcpFallbackInfo | undefined;
    const openSessionRpc = (method: string, params: Readonly<Record<string, unknown>>) =>
      sendAcpSessionOpenWithDoubaoFallback({
        proc,
        agentId: args.agent.id,
        command: args.agent.command,
        ...(args.agent.env !== undefined ? { agentEnv: args.agent.env } : {}),
        ...(args.env !== undefined ? { sessionEnv: args.env } : {}),
        method,
        params,
        acpMcpServers,
        formatFailure: openFailureOf,
        forbidMcpFallback: args.toolPermissionPolicy !== undefined,
      });

    if (args.resume !== undefined && args.resume.trim() !== '') {
      if (init.capabilities.loadSession !== true) {
        throw new SessionNotFoundError(
          args.resume,
          'the ACP agent does not advertise loadSession',
          {
            method: ACP_METHOD.initialize,
            native: { loadSession: false },
          },
        );
      }
      try {
        const opened = await openSessionRpc(ACP_METHOD.sessionLoad, {
          sessionId: args.resume,
          cwd: args.cwd,
        });
        mcpFallback = opened.mcpFallback;
        const loadedRecord = isLooseRecord(opened.response) ? opened.response : {};
        sessionId = stringAt(loadedRecord, 'sessionId') ?? args.resume;
        const loadedModes = isLooseRecord(loadedRecord.modes) ? loadedRecord.modes : undefined;
        shared.currentModeId =
          loadedModes !== undefined
            ? (stringAt(loadedModes, 'currentModeId') ?? undefined)
            : undefined;
        configOptions = normalizeConfigOptions(loadedRecord.configOptions);
      } catch (error) {
        if (error instanceof SessionNotFoundError) throw error;
        if (isSessionMissingRpcError(error)) {
          throw new SessionNotFoundError(args.resume, messageOf(error), {
            method: ACP_METHOD.sessionLoad,
            native:
              error instanceof AcpRequestRejectError
                ? { code: error.rpc.code, message: error.rpc.message }
                : { message: messageOf(error) },
          });
        }
        throw error;
      }
    } else {
      const opened = await openSessionRpc(ACP_METHOD.sessionNew, { cwd: args.cwd });
      mcpFallback = opened.mcpFallback;
      const createdRecord = isLooseRecord(opened.response) ? opened.response : {};
      sessionId = stringAt(createdRecord, 'sessionId');
      if (sessionId === undefined) {
        throw new AcpOpenError(
          'the ACP agent did not return a sessionId from session/new',
          proc.stderrTailForDiagnostics(),
        );
      }
      configOptions = normalizeConfigOptions(createdRecord.configOptions);
      const createdModes = isLooseRecord(createdRecord.modes) ? createdRecord.modes : undefined;
      shared.currentModeId =
        createdModes !== undefined
          ? (stringAt(createdModes, 'currentModeId') ?? undefined)
          : undefined;
    }

    if (args.toolPermissionPolicy !== undefined) {
      configOptions = await ensureAcpDefaultPermissionMode({
        proc,
        sessionId,
        shared,
        configOptions,
      });
    }

    if (args.model !== undefined && args.model.trim() !== '' && args.model !== 'default') {
      configOptions = await applyAcpModelChange({
        proc,
        sessionId,
        modelId: args.model.trim(),
        configOptions,
      });
    }

    if (args.effort !== undefined && args.effort.trim() !== '') {
      configOptions = await applyAcpEffortChange({
        proc,
        sessionId,
        effort: args.effort.trim(),
        configOptions,
      });
    }

    shared.sessionId = sessionId;
    const session = new AcpLiveSession({
      proc,
      agent: args.agent,
      shared,
      sessionId,
      imagePrompt: init.capabilities.imagePrompt === true,
      initialConfigOptions: configOptions,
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
    if (mcpFallback !== undefined) {
      args.onRecord(
        mapAcpMcpFallback({
          agentId: args.agent.id,
          runtimeSessionId: sessionId,
          reason: mcpFallback.reason,
          diagnostics: mcpFallback.diagnostics,
        }),
      );
    }
    return session;
  } catch (error) {
    shared.disposed = true;
    await proc.dispose();
    if (
      error instanceof AcpOpenError ||
      error instanceof UnsupportedOptionError ||
      error instanceof SessionNotFoundError
    ) {
      throw error;
    }
    throw new AcpOpenError(openFailureOf(error), proc.stderrTailForDiagnostics());
  }
}

const OPEN_FAILURE_DATA_CHARS = 300;

function openFailureOf(error: unknown): string {
  const message = messageOf(error);
  if (!(error instanceof AcpRequestRejectError) || error.rpc.data === undefined) return message;
  const data = JSON.stringify(error.rpc.data);
  return `${message} ${data.length > OPEN_FAILURE_DATA_CHARS ? `${data.slice(0, OPEN_FAILURE_DATA_CHARS)}…` : data}`;
}

export interface AcpSessionRuntimeOptions {
  readonly agents: readonly (AcpAgentConfig | ResolvedAcpAgentConfig)[];
  readonly configVersion?: () => string | null;
  readonly probeCwd?: string;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export class AcpSessionRuntime
  implements SessionRuntime<AcpCatalogSnapshot, AcpRuntimeSession, AcpSessionOpenOptions>
{
  readonly runtimeId = ACP_RUNTIME_ID;

  private readonly agentsById: Map<string, AcpAgentConfig | ResolvedAcpAgentConfig>;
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

  invalidate(agentId?: string): void {
    this.catalogCache.invalidate(agentId);
  }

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
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {}),
      ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
      ...(options.resume !== undefined ? { resume: options.resume } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      policy: options.permissionPolicy ?? this.policy,
      ...(options.toolPermissionPolicy !== undefined
        ? { toolPermissionPolicy: options.toolPermissionPolicy }
        : {}),
      onRecord: options.events.onRecord,
    });
  }
}

export type { InputImage };
