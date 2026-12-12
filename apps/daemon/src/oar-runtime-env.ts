import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  HarnessRuntime,
  MachineOarWorkerCredentialRequest,
  MachineOarWorkerCredentialResponse,
} from '@cairn/shared';
import {
  CLAUDE_STRIPPED_ENV_KEYS,
  isRunnerAccountVendor,
  type RunnerAccountsManager,
} from './runtime/oar/runner-accounts.js';

export type FetchOarWorkerCredential = (
  input: MachineOarWorkerCredentialRequest,
) => Promise<MachineOarWorkerCredentialResponse>;

export interface RuntimeEnvResolverOptions {
  readonly home: string;
  readonly userHome?: string;
  readonly fetchCredential: FetchOarWorkerCredential;
  readonly accounts?: RunnerAccountsManager;
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore missing or unreadable local Pi config files.
  }
  return {};
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function mergeNoProxy(existing: string | undefined): string {
  const entries = new Set(
    (existing ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  );
  entries.add('127.0.0.1');
  entries.add('localhost');
  return [...entries].join(',');
}

function hasLoopbackProvider(providers: Record<string, unknown>): boolean {
  for (const value of Object.values(providers)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const baseUrl = (value as { baseUrl?: unknown }).baseUrl;
    if (typeof baseUrl === 'string' && isLoopbackUrl(baseUrl)) return true;
  }
  return false;
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

function mergeProviderRecords(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [providerId, value] of Object.entries(overlay)) {
    const existing = merged[providerId];
    if (
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      merged[providerId] = {
        ...(existing as Record<string, unknown>),
        ...(value as Record<string, unknown>),
      };
    } else {
      merged[providerId] = value;
    }
  }
  return merged;
}

function sanitizeAuth(
  auth: Record<string, unknown>,
  allowedProviderIds: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [providerId, entry] of Object.entries(auth)) {
    const isApiKey =
      entry !== null &&
      typeof entry === 'object' &&
      (entry as { type?: unknown }).type === 'api_key';
    // Keep local OAuth entries; strip disallowed api_key entries.
    if (isApiKey && !allowedProviderIds.has(providerId)) continue;
    out[providerId] = entry;
  }
  return out;
}

function stripDisallowedProviderApiKeys(
  providers: Record<string, unknown>,
  allowedProviderIds: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [providerId, value] of Object.entries(providers)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      out[providerId] = value;
      continue;
    }
    const record = value as Record<string, unknown>;
    if (!allowedProviderIds.has(providerId) && 'apiKey' in record) {
      const { apiKey: _key, ...rest } = record;
      out[providerId] = rest;
    } else {
      out[providerId] = record;
    }
  }
  return out;
}

export function cleanupPiAgentDir(home: string, sessionId: string): void {
  rmSync(join(home, 'pi-agent', sessionId), { recursive: true, force: true });
}

/**
 * Resolve runtime env for a worker session. For Pi, the runner materializes a
 * session-scoped agent dir on its own disk from DB-provided credentials merged
 * with local host Pi config, so the server never needs to pass a server-host path.
 */
export function createRuntimeEnvResolver(
  options: RuntimeEnvResolverOptions,
): (input: {
  runtime: HarnessRuntime;
  accountId: string | undefined;
  sessionId: string;
  runEpoch: number;
  dispatchedEnv?: Readonly<Record<string, string>>;
}) => Promise<Readonly<Record<string, string>>> {
  return async (input) => {
    if (input.runtime !== 'pi') {
      const env: Record<string, string> = {};
      if (input.runtime === 'claude') {
        for (const key of CLAUDE_STRIPPED_ENV_KEYS) {
          env[key] = '';
        }
      }
      if (input.runtime === 'opencode') {
        if (input.dispatchedEnv?.OPENCODE_AUTH_CONTENT === undefined) {
          env.OPENCODE_AUTH_CONTENT = '';
        }
        const noProxy = mergeNoProxy(input.dispatchedEnv?.NO_PROXY ?? process.env.NO_PROXY);
        env.NO_PROXY = noProxy;
        env.no_proxy = noProxy;
      }
      if (options.accounts !== undefined && isRunnerAccountVendor(input.runtime)) {
        const resolved = options.accounts.resolveLaunchEnv(input.runtime, input.accountId);
        Object.assign(env, resolved.env);
      }
      return env;
    }

    const dispatched = input.dispatchedEnv ?? {};
    // Preserve an explicit user env secret grant that points PI_CODING_AGENT_DIR
    // somewhere other than the server-materialized OAR_PI_AGENT_DIR.
    const grantedPiDir = dispatched.PI_CODING_AGENT_DIR;
    const dispatchedOarDir = dispatched.OAR_PI_AGENT_DIR;
    if (
      typeof grantedPiDir === 'string' &&
      grantedPiDir.trim() !== '' &&
      grantedPiDir !== dispatchedOarDir
    ) {
      return {};
    }

    const credential = await options.fetchCredential({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      requestId: `cred-${input.sessionId}-${input.runEpoch}`,
    });
    const piAgent = credential.piAgent;
    if (piAgent === undefined) return {};

    const allowed = new Set(piAgent.allowedProviderIds);
    const userHome = options.userHome ?? homedir();
    const localDirs = [join(options.home, 'homes', 'pi'), join(userHome, '.pi', 'agent')];

    let mergedModels: Record<string, unknown> = {};
    let mergedProviders: Record<string, unknown> = {};
    let mergedAuth: Record<string, unknown> = {};

    for (const dir of localDirs) {
      const models = readJsonRecord(join(dir, 'models.json'));
      const providers =
        models.providers !== null &&
        typeof models.providers === 'object' &&
        !Array.isArray(models.providers)
          ? (models.providers as Record<string, unknown>)
          : {};
      mergedModels = { ...mergedModels, ...models };
      mergedProviders = mergeProviderRecords(mergedProviders, providers);
      const auth = readJsonRecord(join(dir, 'auth.json'));
      mergedAuth = { ...mergedAuth, ...auth };
    }

    mergedAuth = sanitizeAuth(mergedAuth, allowed);
    mergedProviders = stripDisallowedProviderApiKeys(mergedProviders, allowed);

    // Apply DB-provided credential material (authoritative for allowed keys).
    mergedProviders = mergeProviderRecords(mergedProviders, piAgent.providers);
    mergedAuth = { ...mergedAuth, ...piAgent.auth };

    const sessionDir = join(options.home, 'pi-agent', input.sessionId);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    chmodSync(sessionDir, 0o700);
    writePrivateJsonAtomic(join(sessionDir, 'models.json'), {
      ...mergedModels,
      providers: mergedProviders,
    });
    writePrivateJsonAtomic(join(sessionDir, 'auth.json'), mergedAuth);

    const env: Record<string, string> = {
      PI_CODING_AGENT_DIR: sessionDir,
      OAR_PI_AGENT_DIR: sessionDir,
    };
    if (hasLoopbackProvider(mergedProviders)) {
      env.NO_PROXY = mergeNoProxy(process.env.NO_PROXY);
    }
    return env;
  };
}
