import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HARNESS_AUTO_UPDATE_DISABLE_ENV,
  type HarnessRuntime,
  type MachineOarWorkerCredentialRequest,
  type MachineOarWorkerCredentialResponse,
} from '@cairn/shared';
import { isLoopbackUrl } from '@cairn/shared/loopback';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import { hasEnvKey, readEnvValue } from '@cairn/shared/shell-env';
import {
  CLAUDE_STRIPPED_ENV_KEYS,
  CODEBUDDY_STRIPPED_ENV_KEYS,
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
  readonly platform?: NodeJS.Platform;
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
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodPosixSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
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
  const platform = options.platform ?? process.platform;
  return async (input) => {
    const dispatched = input.dispatchedEnv ?? {};
    if (input.runtime !== 'pi') {
      const env: Record<string, string> = { ...HARNESS_AUTO_UPDATE_DISABLE_ENV };
      if (input.runtime === 'claude') {
        for (const key of CLAUDE_STRIPPED_ENV_KEYS) {
          env[key] = '';
        }
      }
      if (input.runtime === 'codebuddy') {
        for (const key of CODEBUDDY_STRIPPED_ENV_KEYS) {
          if (!hasEnvKey(dispatched, key, platform)) {
            env[key] = '';
          }
        }
      }
      if (input.runtime === 'opencode') {
        if (!hasEnvKey(dispatched, 'OPENCODE_AUTH_CONTENT', platform)) {
          env.OPENCODE_AUTH_CONTENT = '';
        }
        const noProxy = mergeNoProxy(
          readEnvValue(dispatched, 'NO_PROXY', platform) ??
            process.env.no_proxy ??
            readEnvValue(process.env, 'NO_PROXY', platform),
        );
        env.NO_PROXY = noProxy;
        env.no_proxy = noProxy;
      }
      if (input.runtime === 'antigravity') {
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      }
      if (options.accounts !== undefined && isRunnerAccountVendor(input.runtime)) {
        const resolved = options.accounts.resolveLaunchEnv(input.runtime, input.accountId);
        if (resolved !== null) {
          Object.assign(env, resolved.env);
        }
      }
      return env;
    }

    // Preserve an explicit user env secret grant that points PI_CODING_AGENT_DIR
    // somewhere other than the server-materialized OAR_PI_AGENT_DIR.
    const grantedPiDir = readEnvValue(dispatched, 'PI_CODING_AGENT_DIR', platform);
    const dispatchedOarDir = readEnvValue(dispatched, 'OAR_PI_AGENT_DIR', platform);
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

    const providers = { ...piAgent.providers };
    const auth = { ...piAgent.auth };

    const sessionDir = join(options.home, 'pi-agent', input.sessionId);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    chmodPosixSync(sessionDir, 0o700);
    writePrivateJsonAtomic(join(sessionDir, 'models.json'), {
      providers,
    });
    writePrivateJsonAtomic(join(sessionDir, 'auth.json'), auth);

    const env: Record<string, string> = {
      ...HARNESS_AUTO_UPDATE_DISABLE_ENV,
      PI_CODING_AGENT_DIR: sessionDir,
      OAR_PI_AGENT_DIR: sessionDir,
    };
    if (hasLoopbackProvider(providers)) {
      env.NO_PROXY = mergeNoProxy(process.env.no_proxy ?? process.env.NO_PROXY);
      env.no_proxy = env.NO_PROXY;
    }
    return env;
  };
}
