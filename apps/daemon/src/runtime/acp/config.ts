import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/**
 * One generic ACP agent entry in the per-machine `~/.cairn/acp.json` config
 * (`{ agents: AcpAgentConfig[] }`). Long-tail ACP agents (e.g. `freehand acp`,
 * community agents) are launched as stdio subprocesses with this spec.
 */
export const acpAgentConfigSchema = z.object({
  /** Stable identifier used by sessions and the catalog cache. */
  id: z.string().min(1).max(100),
  /** Human-readable label shown on the host stream. */
  name: z.string().min(1).max(200),
  /** Executable to spawn (resolved through `PATH` when not absolute). */
  command: z.string().min(1).max(4096),
  /** Fixed argument vector passed to `command`. */
  args: z.array(z.string().max(4096)).max(100).optional(),
  /** Extra environment variables layered over the daemon environment. */
  env: z.record(z.string(), z.string()).optional(),
});
export type AcpAgentConfig = z.infer<typeof acpAgentConfigSchema>;

export const acpConfigSchema = z.object({
  agents: z.array(acpAgentConfigSchema).max(100),
});
export type AcpConfig = z.infer<typeof acpConfigSchema>;

/** The config file lives at `<cairnHome>/acp.json` next to the other per-machine state. */
export function acpConfigPath(cairnHome: string): string {
  return join(cairnHome, 'acp.json');
}

/** A config parse/validation failure carries the file path so callers can point at the culprit. */
export class AcpConfigError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`the ACP agent config at ${path} is invalid: ${reason}`);
    this.name = 'AcpConfigError';
  }
}

/**
 * Validate a raw config document atomically: malformed configs throw instead of
 * dropping entries, and duplicate agent ids are rejected up front (the catalog
 * and session open both key on `id`).
 */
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

/** Load and validate `acp.json`; a missing file is an empty registry, a broken one is an error. */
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

/**
 * Version token of the config source (`mtime:size`). The catalog compares this
 * token between `catalog()` calls and clears its probe cache when it changes,
 * so editing the config file invalidates discovery without a restart.
 */
export function acpConfigVersion(path: string): string | null {
  try {
    const stats = statSync(path);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return null;
  }
}

/** Atomically validate and persist `<cairnHome>/acp.json`. */
export function saveAcpConfig(path: string, config: AcpConfig): AcpConfig {
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const validated = parseAcpConfig(serialized, path);
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, serialized, 'utf8');
  renameSync(tmpPath, path);
  return validated;
}

/** Add or update one ACP agent in `<cairnHome>/acp.json` by `id`. */
export function upsertAcpAgent(path: string, agent: AcpAgentConfig): AcpConfig {
  const validatedAgent = acpAgentConfigSchema.parse(agent);
  const current = loadAcpConfig(path);
  const nextAgents = [
    ...current.agents.filter((entry) => entry.id !== validatedAgent.id),
    validatedAgent,
  ];
  return saveAcpConfig(path, { agents: nextAgents });
}

/** Remove one ACP agent from `<cairnHome>/acp.json` by `id`. */
export function removeAcpAgent(path: string, agentId: string): AcpConfig {
  const current = loadAcpConfig(path);
  const nextAgents = current.agents.filter((entry) => entry.id !== agentId);
  return saveAcpConfig(path, { agents: nextAgents });
}
