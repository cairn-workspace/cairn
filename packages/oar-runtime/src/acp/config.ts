import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ACP_AUTO_DETECT_PRESETS,
  type AcpAgentConfig,
  type AcpAgentSource,
  type AcpConfig,
  type AcpPublicRegistryPreset,
  acpAgentConfigSchema,
  acpConfigSchema,
  DOUBAO_ACP_AGENT_ID,
} from '@cairn/shared';
import { resolveDoubaoBinary } from '../harnesses/doubao-binary.js';
import { resolveAcpSpawnCommand } from './platform.js';

export { type AcpAgentConfig, type AcpConfig, acpAgentConfigSchema, acpConfigSchema };

export type ResolvedAcpAgentConfig = AcpAgentConfig & {
  readonly source: AcpAgentSource;
};

export function acpConfigPath(cairnHome: string): string {
  return join(cairnHome, 'acp.json');
}

export class AcpConfigError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`the ACP agent config at ${path} is invalid: ${reason}`);
    this.name = 'AcpConfigError';
  }
}

export function parseAcpConfig(raw: string, path: string): AcpConfig {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    throw new AcpConfigError(
      path,
      `not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const parsed = acpConfigSchema.safeParse(document);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = issue === undefined ? 'unknown location' : issue.path.join('.') || 'root';
    throw new AcpConfigError(path, `${at}: ${issue?.message ?? 'failed validation'}`);
  }
  const ids = new Set(parsed.data.agents.map((agent) => agent.id));
  if (ids.size !== parsed.data.agents.length) {
    throw new AcpConfigError(path, 'duplicate agent ids are not allowed');
  }
  return parsed.data;
}

export function loadAcpConfig(path: string): AcpConfig {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { agents: [] };
    }
    throw error;
  }
  return parseAcpConfig(raw, path);
}

export function acpConfigVersion(path: string): string | null {
  try {
    const stats = statSync(path);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return null;
  }
}

export function saveAcpConfig(path: string, config: AcpConfig): AcpConfig {
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const validated = parseAcpConfig(serialized, path);
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, serialized, 'utf8');
  renameSync(tmpPath, path);
  return validated;
}

export function upsertAcpAgent(path: string, agent: AcpAgentConfig): AcpConfig {
  const validatedAgent = acpAgentConfigSchema.parse(agent);
  const current = loadAcpConfig(path);
  const nextAgents = [
    ...current.agents.filter((entry) => entry.id !== validatedAgent.id),
    validatedAgent,
  ];
  const nextDisabled = (current.disabledPresetIds ?? []).filter((id) => id !== validatedAgent.id);
  return saveAcpConfig(path, {
    agents: nextAgents,
    ...(nextDisabled.length > 0 ? { disabledPresetIds: nextDisabled } : {}),
  });
}

export function removeAcpAgent(path: string, agentId: string): AcpConfig {
  const current = loadAcpConfig(path);
  const nextAgents = current.agents.filter((entry) => entry.id !== agentId);
  const isAutoPreset = ACP_AUTO_DETECT_PRESETS.some((preset) => preset.id === agentId);
  const disabledSet = new Set(current.disabledPresetIds ?? []);
  if (isAutoPreset) disabledSet.add(agentId);
  const nextDisabled = [...disabledSet];
  return saveAcpConfig(path, {
    agents: nextAgents,
    ...(nextDisabled.length > 0 ? { disabledPresetIds: nextDisabled } : {}),
  });
}

export interface ResolveEffectiveAcpAgentsOptions {
  readonly autoDetect?: boolean;
  readonly autoDetectPresets?: readonly AcpPublicRegistryPreset[];
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly resolveCommand?: (command: string, args: readonly string[]) => string | null;
}

export function resolveAutoDetectPresetCommand(
  preset: Pick<AcpPublicRegistryPreset, 'id' | 'command' | 'args'>,
  opts: Omit<ResolveEffectiveAcpAgentsOptions, 'autoDetect' | 'autoDetectPresets'> = {},
): string | null {
  if (opts.resolveCommand) return opts.resolveCommand(preset.command, preset.args);
  const location = {
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  };
  if (preset.id === DOUBAO_ACP_AGENT_ID) return resolveDoubaoBinary(location);
  return resolveAcpSpawnCommand(preset.command, preset.args, location)?.resolvedPath ?? null;
}

export function resolveEffectiveAcpAgents(
  config: AcpConfig,
  opts: ResolveEffectiveAcpAgentsOptions = {},
): ResolvedAcpAgentConfig[] {
  const configured: ResolvedAcpAgentConfig[] = config.agents.map((agent) => ({
    ...agent,
    source: 'config',
  }));
  if (opts.autoDetect === false) return configured;

  const configuredIds = new Set(config.agents.map((agent) => agent.id));
  const disabledIds = new Set(config.disabledPresetIds ?? []);
  const presets = opts.autoDetectPresets ?? ACP_AUTO_DETECT_PRESETS;
  const resolved: ResolvedAcpAgentConfig[] = [...configured];

  for (const preset of presets) {
    if (configuredIds.has(preset.id) || disabledIds.has(preset.id)) continue;
    const found = resolveAutoDetectPresetCommand(preset, opts);
    if (found === null) continue;
    resolved.push({
      id: preset.id,
      name: preset.name,
      command: preset.id === DOUBAO_ACP_AGENT_ID ? found : preset.command,
      args: [...preset.args],
      ...(preset.env !== undefined ? { env: { ...preset.env } } : {}),
      source: 'auto',
    });
  }

  return resolved;
}
