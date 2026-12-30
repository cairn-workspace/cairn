import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import {
  type AcpAuthState,
  DOUBAO_ACP_AGENT_ID,
  isFreeModel,
  type ModelFreeMetadata,
  normalizeModelDisplayName,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@cairn/shared';
import type {
  AcpAgentCapabilitiesSummary,
  AcpAgentCatalogEntry,
  AcpAgentInfo,
  AcpCatalogConfigOption,
  AcpCatalogModel,
  AcpCatalogModeState,
} from './catalog.js';
import type { AcpAgentConfig, ResolvedAcpAgentConfig } from './config.js';
import { resolveAcpSpawnCommand } from './platform.js';
import { ACP_RPC_ERROR_CODE, AcpRequestRejectError, acpChildEnv } from './process.js';
import { isLooseRecord, type LooseRecord, looseAt, stringAt } from './translate.js';
import { AcpOpenError, messageOf, sourceOf } from './wire-helpers.js';

const THOUGHT_LEVEL_OPTION_IDS = new Set([
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'thinking',
]);
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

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

export function normalizeConfigOptions(rawList: unknown): AcpCatalogConfigOption[] {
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

export function findModelConfigOption(
  configOptions: readonly AcpCatalogConfigOption[],
): AcpCatalogConfigOption | undefined {
  return (
    configOptions.find((candidate) => candidate.category === 'model') ??
    configOptions.find((candidate) => candidate.id === 'model')
  );
}

export function findThoughtLevelConfigOption(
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

export function parseDoubaoModelListJson(stdout: string): AcpCatalogModel[] {
  try {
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

export async function doubaoCatalog(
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
    return parseDoubaoModelListJson(stdout);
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
    support: Pick<AcpCatalogModel, 'thinkingLevels' | 'thinkingDefault' | 'free'> = thinking,
    metadata?: ModelFreeMetadata,
  ) => {
    const id = idRaw?.trim().slice(0, 256) ?? '';
    if (id === '') return;
    const freeMeta: ModelFreeMetadata | undefined =
      metadata !== undefined
        ? metadata
        : support.free !== undefined
          ? { free: support.free }
          : undefined;
    const free = support.free === true || isFreeModel(id, nameRaw, freeMeta);
    const normalizedName = normalizeModelDisplayName(id, nameRaw, freeMeta).slice(0, 256) || id;
    const existing = byId.get(id);
    if (existing !== undefined) {
      if (free && existing.free !== true) {
        byId.set(id, { ...existing, name: normalizedName, free: true });
      }
      return;
    }
    byId.set(id, {
      ...support,
      id,
      name: normalizedName,
      ...(free ? { free: true } : {}),
    });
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
    add(
      stringAt(entry, 'modelId') ?? stringAt(entry, 'id'),
      stringAt(entry, 'name'),
      thinking,
      entry as ModelFreeMetadata,
    );
  }
  return [...byId.values()].slice(0, 500);
}

export function parseCapabilitiesSummary(init: LooseRecord): AcpAgentCapabilitiesSummary {
  const caps = looseAt(init, 'agentCapabilities');
  const mcpCaps = looseAt(caps, 'mcpCapabilities');
  const promptCaps = looseAt(caps, 'promptCapabilities');
  return {
    loadSession: caps?.loadSession === true,
    httpMcp: mcpCaps?.http === true,
    imagePrompt: promptCaps?.image === true,
  };
}

export function parseAgentInfo(init: LooseRecord): AcpAgentInfo | null {
  const agentInfoRaw = looseAt(init, 'agentInfo');
  if (agentInfoRaw === undefined) return null;
  const name = stringAt(agentInfoRaw, 'name');
  const version = stringAt(agentInfoRaw, 'version');
  if (name === undefined || version === undefined) return null;
  return { name, version };
}

export function entryFromHandshake(args: {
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

export function classifyAcpAuthState(args: {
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

export function resolveRequestedEffortValue(
  option: AcpCatalogConfigOption,
  requested: string,
): string {
  const trimmed = requested.trim();
  const choiceIds = new Set(option.choices.map((c) => c.id));
  if (trimmed === 'off' && !choiceIds.has('off') && choiceIds.has('none')) {
    return 'none';
  }
  return trimmed;
}
