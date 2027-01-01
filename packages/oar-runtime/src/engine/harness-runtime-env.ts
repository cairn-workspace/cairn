import { HARNESS_AUTO_UPDATE_DISABLE_ENV, type HarnessRuntime } from '@cairn/shared';
import { hasEnvKey, readEnvValue } from '@cairn/shared/shell-env';
import { runtimeSecretEnvKeys } from '../harnesses/credentials.js';
import { resolveOarHarnessRuntime } from '../harnesses/harness-registry.js';
import { claudeRuntime } from '../harnesses/runtimes.js';

const CLAUDE_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(claudeRuntime);
const CODEBUDDY_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(
  resolveOarHarnessRuntime('codebuddy'),
);

export interface BuildHarnessRuntimeEnvInput {
  readonly runtime: HarnessRuntime | string;
  readonly dispatchedEnv?: Readonly<Record<string, string>> | undefined;
  readonly accountEnv?: Readonly<Record<string, string>> | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export function mergeLoopbackNoProxy(existing: string | undefined): string {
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

export function buildHarnessRuntimeEnv(input: BuildHarnessRuntimeEnvInput): Record<string, string> {
  const platform = input.platform ?? process.platform;
  const dispatched = input.dispatchedEnv ?? {};
  const baseEnv = input.baseEnv ?? process.env;
  const env: Record<string, string> = { ...HARNESS_AUTO_UPDATE_DISABLE_ENV };

  if (input.runtime === 'claude') {
    for (const key of CLAUDE_STRIPPED_ENV_KEYS) {
      env[key] = '';
    }
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  } else if (input.runtime === 'codebuddy') {
    for (const key of CODEBUDDY_STRIPPED_ENV_KEYS) {
      if (!hasEnvKey(dispatched, key, platform)) {
        env[key] = '';
      }
    }
    env.CODEBUDDY_DISABLE_AUTO_MEMORY = '1';
    env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY = '1';
    env.CODEBUDDY_DISABLE_CRON = '1';
  } else if (input.runtime === 'opencode') {
    if (!hasEnvKey(dispatched, 'OPENCODE_AUTH_CONTENT', platform)) {
      env.OPENCODE_AUTH_CONTENT = '';
    }
    const noProxy = mergeLoopbackNoProxy(
      readEnvValue(dispatched, 'NO_PROXY', platform) ??
        baseEnv.no_proxy ??
        readEnvValue(baseEnv, 'NO_PROXY', platform),
    );
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
    env.OPENCODE_CONFIG_CONTENT = mergeOpencodeConfigPermissions(
      readEnvValue(dispatched, 'OPENCODE_CONFIG_CONTENT', platform) ??
        readEnvValue(baseEnv, 'OPENCODE_CONFIG_CONTENT', platform),
      OPENCODE_OWNED_DENIED_PERMISSIONS,
    );
  } else if (input.runtime === 'antigravity') {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }

  if (input.accountEnv !== undefined) {
    Object.assign(env, input.accountEnv);
  }
  if (input.runtime === 'antigravity') {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}

/** Cairn owns reminders; an automation OpenCode keeps for itself is one the owner cannot see or stop. */
const OPENCODE_OWNED_DENIED_PERMISSIONS: Readonly<Record<string, 'deny'>> = Object.freeze({
  'automation*': 'deny',
});

export const OPENCODE_COORDINATOR_DENIED_PERMISSIONS: Readonly<Record<string, 'deny'>> =
  Object.freeze({
    ...OPENCODE_OWNED_DENIED_PERMISSIONS,
    bash: 'deny',
    shell: 'deny',
    execute: 'deny',
    external_directory: 'deny',
    edit: 'deny',
    write: 'deny',
    patch: 'deny',
    glob: 'deny',
    grep: 'deny',
    list: 'deny',
  });

export const OPENCODE_READ_ONLY_DENIED_PERMISSIONS: Readonly<Record<string, 'deny'>> =
  Object.freeze({
    ...OPENCODE_OWNED_DENIED_PERMISSIONS,
    bash: 'deny',
    shell: 'deny',
    execute: 'deny',
    edit: 'deny',
    write: 'deny',
    patch: 'deny',
  });

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mergeOpencodeConfigPermissions(
  existingContent: string | null | undefined,
  permissionOverrides: Readonly<Record<string, string>>,
): string {
  let base: Record<string, unknown> = {};
  if (typeof existingContent === 'string' && existingContent.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existingContent);
      if (isJsonRecord(parsed)) base = parsed;
    } catch {}
  }
  const existingPermission = isJsonRecord(base.permission) ? base.permission : {};
  return JSON.stringify({
    ...base,
    permission: {
      ...existingPermission,
      ...permissionOverrides,
    },
  });
}

export function withOpencodeToolPermissionPolicy<
  T extends { readonly env?: Readonly<Record<string, string | null>> },
>(
  options: T,
  permissionOverrides: Readonly<Record<string, string>>,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): T {
  const existing = options.env?.OPENCODE_CONFIG_CONTENT ?? baseEnv?.OPENCODE_CONFIG_CONTENT;
  return {
    ...options,
    env: {
      ...(options.env ?? {}),
      OPENCODE_CONFIG_CONTENT: mergeOpencodeConfigPermissions(existing, permissionOverrides),
    },
  };
}
