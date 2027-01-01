import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  ENV_VARS,
  WORKSPACE_HOOK_TIMEOUT_MS,
  WORKSPACE_MARKERS,
  WORKSPACES_DIR_GUARD_CANON,
} from '@cairn/shared';
import { z } from 'zod';
import { resolveDaemonDiskPaths } from './paths.js';
import { loadMachineJson, statePaths } from './state.js';

export const daemonConfigSchema = z.object({
  serverUrl: z.string(),
  fallbackServerUrls: z.array(z.string()).optional(),
  apiKey: z.string().optional(),
  teamId: z.string().optional(),
  name: z.string(),
  home: z.string(),
  workspacesDir: z.string(),
  foreground: z.boolean(),
  skillsDir: z.string(),
  hookTimeoutMs: z.number().int().positive(),
});
export type DaemonConfig = z.infer<typeof daemonConfigSchema>;

export interface DaemonConfigInput {
  serverUrl?: string;
  fallbackServerUrls?: string[];
  apiKey?: string;
  teamId?: string;
  name?: string;
  home?: string;
  workspacesDir?: string;
  foreground?: boolean;
  skillsDir?: string;
  hookTimeoutMs?: number;
}

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

export class WorkspacesDirError extends Error {
  constructor(dir: string) {
    super(`workspaces dir parent does not exist: ${dirname(dir)} (${WORKSPACES_DIR_GUARD_CANON})`);
    this.name = 'WorkspacesDirError';
  }
}

export function loadDaemonConfig(
  input: DaemonConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): DaemonConfig {
  const { cairnHome: home, workspacesDir } = resolveDaemonDiskPaths({
    env,
    home: homedir(),
    ...(input.home !== undefined ? { explicitHome: input.home } : {}),
    ...(input.workspacesDir !== undefined ? { workspacesDir: input.workspacesDir } : {}),
  });
  const explicit = input.workspacesDir !== undefined;
  if (explicit && !existsSync(dirname(workspacesDir))) {
    throw new WorkspacesDirError(workspacesDir);
  }
  const apiKey = input.apiKey ?? env[ENV_VARS.apiKey];
  const teamId = input.teamId;
  const savedMachine = loadMachineJson(statePaths(home));
  const explicitServerUrl = (input.serverUrl ?? env[ENV_VARS.server])?.replace(/\/+$/, '');
  const repointOverride =
    explicitServerUrl !== undefined &&
    savedMachine?.repointedFrom !== undefined &&
    savedMachine.repointedFrom.replace(/\/+$/, '') === explicitServerUrl
      ? savedMachine.serverUrl
      : undefined;
  const serverUrl = (
    repointOverride ??
    explicitServerUrl ??
    savedMachine?.serverUrl ??
    DEFAULT_SERVER_URL
  ).replace(/\/+$/, '');
  const rawFallbacks = input.fallbackServerUrls ?? savedMachine?.fallbackServerUrls ?? [];
  const fallbackServerUrls = [
    ...new Set(
      rawFallbacks
        .map((url) => url.trim().replace(/\/+$/, ''))
        .filter((url) => url !== '' && url !== serverUrl),
    ),
  ].slice(0, 8);
  const skillsDir = resolve(
    input.skillsDir ?? join(homedir(), WORKSPACE_MARKERS.agentsDir, 'skills'),
  );
  const hookTimeoutRaw = input.hookTimeoutMs ?? env[ENV_VARS.hookTimeoutMs];
  const hookTimeoutParsed = Number(hookTimeoutRaw);
  const hookTimeoutMs =
    input.hookTimeoutMs ??
    (Number.isInteger(hookTimeoutParsed) && hookTimeoutParsed > 0
      ? hookTimeoutParsed
      : WORKSPACE_HOOK_TIMEOUT_MS);
  return daemonConfigSchema.parse({
    serverUrl,
    ...(fallbackServerUrls.length > 0 ? { fallbackServerUrls } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    name: input.name ?? hostname(),
    home,
    workspacesDir,
    foreground: input.foreground ?? false,
    skillsDir,
    hookTimeoutMs,
  });
}
