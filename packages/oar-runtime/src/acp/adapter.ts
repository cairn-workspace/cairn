import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname } from 'node:path';
import { promisify } from 'node:util';
import type { InputImage, McpServer } from '@botiverse/oar';
import {
  type AcpAgentSource,
  type AcpAuthState,
  DOUBAO_ACP_AGENT_ID,
  isAcpHistoryOnlySessionError,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@cairn/shared';
import { SessionNotFoundError, UnsupportedOptionError } from '../runtimes.js';
import {
  type AcpAgentCapabilitiesSummary,
  AcpAgentCatalog,
  type AcpAgentCatalogEntry,
  type AcpAgentInfo,
  type AcpCatalogConfigOption,
  type AcpCatalogModel,
  type AcpCatalogModeState,
  type AcpCatalogSnapshot,
} from './catalog.js';
import type { AcpAgentConfig, ResolvedAcpAgentConfig } from './config.js';
import { resolveAcpSpawnCommand } from './platform.js';
import {
  ACP_RPC_ERROR_CODE,
  type AcpIncomingRequest,
  AcpProcess,
  AcpRequestRejectError,
  acpChildEnv,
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
  mapAcpPromptUsage,
  mapAcpQuestion,
  mapAcpSessionOpened,
  mapAcpTurnEnded,
  mapAcpUnsupportedClientMethod,
  selectAcpPermissionOption,
  stringAt,
} from './translate.js';

export const ACP_RUNTIME_ID = 'acp';
export const ACP_PROTOCOL_VERSION = 1;
export const ACP_PROBE_TIMEOUT_MS = 15_000;

const ACP_METHOD = {
  initialize: 'initialize',
  sessionNew: 'session/new',
  sessionLoad: 'session/load',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionSetModel: 'session/set_model',
  sessionSetConfigOption: 'session/set_config_option',
  requestPermission: 'session/request_permission',
} as const;

const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

const ACP_CLIENT_INFO = {
  name: 'cairn',
  version: '0.1.0',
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

const ACP_ASK_USER_METHODS = new Set<string>(['ask_user']);
const RESERVED_MCP_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);
const THOUGHT_LEVEL_OPTION_IDS = new Set([
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'thinking',
]);
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);
const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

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
  readonly events: AcpSessionEvents;
}

export interface AcpPromptImageInput {
  readonly path: string;
  readonly mediaType?: string;
  readonly data?: string;
}

export type AcpControlResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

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

function sourceOf(agent: AcpAgentConfig | ResolvedAcpAgentConfig): AcpAgentSource | undefined {
  return 'source' in agent ? agent.source : undefined;
}

function mergeAgentEnv(
  agentEnv: Readonly<Record<string, string>> | undefined,
  sessionEnv: Readonly<Record<string, string | null>> | undefined,
): Readonly<Record<string, string | null>> | undefined {
  if (agentEnv === undefined && sessionEnv === undefined) return undefined;
  return { ...(agentEnv ?? {}), ...(sessionEnv ?? {}) };
}

function isHttpServer(server: McpServer): server is Extract<McpServer, { readonly type: 'http' }> {
  return 'type' in server && server.type === 'http';
}

function envPairs(values: Readonly<Record<string, string>> | undefined) {
  return Object.entries(values ?? {}).map(([name, value]) => ({ name, value }));
}

function serializeAcpMcpServers(
  servers: readonly McpServer[] | undefined,
  httpSupported: boolean,
): Record<string, unknown>[] {
  if (servers === undefined || servers.length === 0) return [];
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const server of servers) {
    const name = server.name.trim();
    if (name === '' || RESERVED_MCP_NAMES.has(name)) {
      throw new UnsupportedOptionError(
        'mcpServers',
        `invalid MCP server name ${JSON.stringify(server.name)}`,
      );
    }
    if (seen.has(name)) {
      throw new UnsupportedOptionError(
        'mcpServers',
        `duplicate MCP server name ${JSON.stringify(name)}`,
      );
    }
    seen.add(name);
    if (isHttpServer(server)) {
      if (!httpSupported) {
        throw new UnsupportedOptionError(
          'mcpServers',
          `the ACP agent initialize declares no mcpCapabilities.http (${JSON.stringify(name)})`,
        );
      }
      out.push({
        type: 'http',
        name,
        url: server.url,
        headers: envPairs(server.headers),
      });
    } else {
      out.push({
        name,
        command: server.command,
        args: [...(server.args ?? [])],
        env: envPairs(server.env),
      });
    }
  }
  return out;
}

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
  sawTurnUsageTokens: boolean;
}

function connectAcpAgent(args: {
  readonly agent: AcpAgentConfig;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly cwd: string;
  readonly policy: AcpPermissionPolicy;
  readonly shared: SharedSessionState;
  readonly onRecord: (part: AcpStreamRecordPart) => void;
}): AcpProcess {
  const runtimeSessionId = () => args.shared.sessionId;
  const mergedEnv = mergeAgentEnv(args.agent.env, args.env);
  return new AcpProcess(
    {
      command: args.agent.command,
      ...(args.agent.args !== undefined ? { args: args.agent.args } : {}),
      ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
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
        const record = mapAcpAgentNotification({
          method: notification.method,
          params: notification.params,
          agentId: args.agent.id,
          runtimeSessionId: runtimeSessionId() ?? 'unopened',
        });
        if (
          args.shared.turnInFlight &&
          record.kind === 'usage' &&
          isLooseRecord(record.payload) &&
          isLooseRecord(record.payload.tokens)
        ) {
          args.shared.sawTurnUsageTokens = true;
        }
        args.onRecord(record);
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
        const choiceId = stringAt(choice, 'value') ?? stringAt(choice, 'id');
        if (choiceId !== undefined && choiceId !== '') {
          const choiceName = stringAt(choice, 'name') ?? choiceId;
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

function normalizeConfigOptions(rawList: unknown): AcpCatalogConfigOption[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter(isLooseRecord)
    .map(normalizeConfigOption)
    .filter((option): option is AcpCatalogConfigOption => option !== null);
}

function normalizeThinkingLevelToken(raw: string | null | undefined): ThinkingLevel | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  const normalized = lower === 'none' ? 'off' : lower;
  return THINKING_LEVEL_SET.has(normalized) ? (normalized as ThinkingLevel) : null;
}

function findModelConfigOption(
  configOptions: readonly AcpCatalogConfigOption[],
): AcpCatalogConfigOption | undefined {
  return (
    configOptions.find((candidate) => candidate.category === 'model') ??
    configOptions.find((candidate) => candidate.id === 'model')
  );
}

function findThoughtLevelConfigOption(
  configOptions: readonly AcpCatalogConfigOption[],
): AcpCatalogConfigOption | undefined {
  return (
    configOptions.find((candidate) => candidate.category === 'thought_level') ??
    configOptions.find((candidate) => THOUGHT_LEVEL_OPTION_IDS.has(candidate.id))
  );
}

function thinkingSupport(choices: readonly unknown[], current: string | null | undefined) {
  const levels = new Set<ThinkingLevel>();
  for (const choice of choices) {
    if (typeof choice !== 'string') continue;
    const level = normalizeThinkingLevelToken(choice);
    if (level !== null) levels.add(level);
  }
  const thinkingDefault = normalizeThinkingLevelToken(current);
  return {
    ...(levels.size > 0 ? { thinkingLevels: [...levels] } : {}),
    ...(thinkingDefault !== null && (levels.size === 0 || levels.has(thinkingDefault))
      ? { thinkingDefault }
      : {}),
  };
}

async function doubaoCatalog(
  agent: AcpAgentConfig,
  cwd: string,
  timeout: number,
): Promise<AcpCatalogModel[]> {
  if (
    agent.id !== DOUBAO_ACP_AGENT_ID ||
    !/^doubao(?:\.exe|\.cmd)?$/i.test(basename(agent.command)) ||
    agent.args?.length !== 2 ||
    agent.args[0] !== 'acp' ||
    agent.args[1] !== 'serve'
  )
    return [];
  const env = acpChildEnv(agent.env);
  const command = resolveAcpSpawnCommand(agent.command, ['model', 'list', '--json'], { env });
  if (!command || command.shell) return [];
  try {
    const { stdout } = await promisify(execFile)(command.command, command.args, {
      cwd,
      env,
      timeout,
      windowsHide: true,
      encoding: 'utf8',
    });
    const output: unknown = JSON.parse(stdout);
    const result = isLooseRecord(output) ? looseAt(output, 'result') : undefined;
    if (result?.type !== 'model_list' || !Array.isArray(result.models)) return [];
    return result.models.filter(isLooseRecord).flatMap((row) => {
      const id = stringAt(row, 'id')?.trim();
      if (!id) return [];
      return [
        {
          id,
          name: stringAt(row, 'name') ?? id,
          ...thinkingSupport(
            Array.isArray(row.efforts) ? row.efforts : [],
            stringAt(row, 'default_effort'),
          ),
        },
      ];
    });
  } catch {
    return [];
  }
}

function extractCatalogModels(
  sessionRecord: LooseRecord,
  configOptions: readonly AcpCatalogConfigOption[],
  accountModels: readonly AcpCatalogModel[],
): AcpCatalogModel[] {
  const effort = findThoughtLevelConfigOption(configOptions);
  const thinking = thinkingSupport(
    effort?.choices.map((choice) => choice.id) ?? [],
    effort?.currentValue,
  );
  const byId = new Map<string, AcpCatalogModel>();
  const add = (
    idRaw: string | undefined,
    nameRaw: string | undefined,
    support: Pick<AcpCatalogModel, 'thinkingLevels' | 'thinkingDefault'> = thinking,
  ) => {
    const id = idRaw?.trim().slice(0, 256) ?? '';
    if (id === '' || byId.has(id)) return;
    const name = (nameRaw?.trim() || id).slice(0, 256);
    byId.set(id, { ...support, id, name });
  };
  for (const model of accountModels) add(model.id, model.name, model);
  const modelOption = findModelConfigOption(configOptions);
  for (const choice of modelOption?.choices ?? []) {
    add(choice.id, choice.name);
  }
  const modelsBlock = looseAt(sessionRecord, 'models');
  const availableModels = Array.isArray(modelsBlock?.availableModels)
    ? modelsBlock.availableModels
    : [];
  for (const entry of availableModels.filter(isLooseRecord)) {
    add(stringAt(entry, 'modelId') ?? stringAt(entry, 'id'), stringAt(entry, 'name'));
  }
  return [...byId.values()].slice(0, 500);
}

function parseCapabilitiesSummary(init: LooseRecord): AcpAgentCapabilitiesSummary {
  const caps = looseAt(init, 'agentCapabilities');
  const mcpCaps = looseAt(caps, 'mcpCapabilities');
  const promptCaps = looseAt(caps, 'promptCapabilities');
  return {
    loadSession: caps?.loadSession === true,
    httpMcp: mcpCaps?.http === true,
    imagePrompt: promptCaps?.image === true,
  };
}

function parseAgentInfo(init: LooseRecord): AcpAgentInfo | null {
  const agentInfoRaw = looseAt(init, 'agentInfo');
  if (agentInfoRaw === undefined) return null;
  const name = stringAt(agentInfoRaw, 'name');
  const version = stringAt(agentInfoRaw, 'version');
  if (name === undefined || version === undefined) return null;
  return { name, version };
}

function entryFromHandshake(args: {
  readonly agent: AcpAgentConfig | ResolvedAcpAgentConfig;
  readonly initialize: unknown;
  readonly newSession: unknown;
  readonly accountModels: readonly AcpCatalogModel[];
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
  const agentInfo = parseAgentInfo(init);
  const authMethodsRaw = Array.isArray(init.authMethods) ? init.authMethods : [];
  const authMethods = authMethodsRaw
    .filter(isLooseRecord)
    .map((method) => stringAt(method, 'id') ?? '')
    .filter((id) => id !== '');
  const configOptions = normalizeConfigOptions(newSession.configOptions);
  const models = extractCatalogModels(newSession, configOptions, args.accountModels);
  const source = sourceOf(args.agent);
  return {
    status: 'available',
    agentId: args.agent.id,
    name: args.agent.name,
    ...(source !== undefined ? { source } : {}),
    protocolVersion,
    agentInfo,
    capabilities: parseCapabilitiesSummary(init),
    authMethods,
    modes: normalizeModes(looseAt(newSession, 'modes')),
    configOptions,
    ...(models.length > 0 ? { models } : {}),
    probedAt: args.probedAt,
  };
}

function classifyAcpAuthState(args: {
  readonly error: unknown;
  readonly stderrTail: string;
  readonly sawInitialize: boolean;
  readonly authMethodsCount: number;
}): AcpAuthState | undefined {
  const rpcCode = args.error instanceof AcpRequestRejectError ? args.error.rpc.code : undefined;
  const combined = `${messageOf(args.error)}\n${args.stderrTail}`;
  if (/(?:keychain|seckeychain|user interaction is not allowed|钥匙串)/iu.test(combined)) {
    return 'keychain_locked';
  }
  if (
    /(?:not[\s_-]*logged[\s_-]*in|login[\s_-]*required|unauthenticated|unauthorized|auth_required|\b401\b|doubao\s+login|kiro(?:-cli)?\s+login|请先登录|未登录|需要登录)/iu.test(
      combined,
    ) ||
    rpcCode === ACP_RPC_ERROR_CODE.unanswerable
  ) {
    return 'not_logged_in';
  }
  if (/\b(?:enoent|not found|cannot find)\b/iu.test(combined)) {
    return undefined;
  }
  if (args.sawInitialize && args.authMethodsCount > 0) {
    return 'unknown';
  }
  return undefined;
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
  let proc: AcpProcess | undefined;
  let initInfo: Awaited<ReturnType<typeof initializeAcpProcess>> | undefined;
  try {
    proc = connectAcpAgent({
      agent,
      cwd,
      policy: 'allow_once',
      shared: {
        sessionId: undefined,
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
    const errorText =
      stderrTail.trim() !== '' && !detail.includes(stderrTail.trim())
        ? `${detail} (${stderrTail.trim().slice(0, 200)})`
        : detail;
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
    await proc?.dispose();
  }
}

function isSessionMissingRpcError(error: unknown): boolean {
  if (error instanceof AcpRequestRejectError) {
    if (error.rpc.code === ACP_RPC_ERROR_CODE.methodNotFound || error.rpc.code === -32002) {
      return true;
    }
    if (isLooseRecord(error.rpc.data) && error.rpc.data.reason === 'stop_unconfirmed') {
      return true;
    }
  }
  const message = messageOf(error);
  return (
    isAcpHistoryOnlySessionError(message) ||
    /session.*not found|unknown session|does not exist|no such session/i.test(message)
  );
}

function inferImageMimeType(path: string): string | null {
  return IMAGE_MIME_BY_EXT[extname(path).toLowerCase()] ?? null;
}

function toPromptContentBlocks(
  input: string,
  images: readonly AcpPromptImageInput[] | undefined,
): Array<
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
> {
  const blocks: Array<
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  > = [{ type: 'text', text: input }];
  for (const image of images ?? []) {
    const mimeType = image.mediaType ?? inferImageMimeType(image.path);
    if (mimeType === null) {
      throw new Error(`unsupported image extension: ${image.path}`);
    }
    const data = image.data ?? readFileSync(image.path).toString('base64');
    blocks.push({ type: 'image', data, mimeType });
  }
  return blocks;
}

function resolveRequestedEffortValue(option: AcpCatalogConfigOption, requested: string): string {
  const trimmed = requested.trim();
  const choiceIds = new Set(option.choices.map((c) => c.id));
  if (trimmed === 'off' && !choiceIds.has('off') && choiceIds.has('none')) {
    return 'none';
  }
  return trimmed;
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
}): Promise<AcpLiveSession> {
  const shared: SharedSessionState = {
    sessionId: undefined,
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
  });
  try {
    const init = await initializeAcpProcess(proc);
    const acpMcpServers = serializeAcpMcpServers(
      args.mcpServers,
      init.capabilities.httpMcp === true,
    );

    let sessionId: string | undefined;
    let configOptions: AcpCatalogConfigOption[] = [];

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
        const loaded = await proc.sendRequest(ACP_METHOD.sessionLoad, {
          sessionId: args.resume,
          cwd: args.cwd,
          mcpServers: acpMcpServers,
        });
        const loadedRecord = isLooseRecord(loaded) ? loaded : {};
        sessionId = stringAt(loadedRecord, 'sessionId') ?? args.resume;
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
      const created = await proc.sendRequest(ACP_METHOD.sessionNew, {
        cwd: args.cwd,
        mcpServers: acpMcpServers,
      });
      const createdRecord = isLooseRecord(created) ? created : {};
      sessionId = stringAt(createdRecord, 'sessionId');
      if (sessionId === undefined) {
        throw new AcpOpenError(
          'the ACP agent did not return a sessionId from session/new',
          proc.stderrTailForDiagnostics(),
        );
      }
      configOptions = normalizeConfigOptions(createdRecord.configOptions);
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
      onRecord: options.events.onRecord,
    });
  }
}

export type { InputImage };
