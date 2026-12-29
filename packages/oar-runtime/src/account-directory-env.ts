import type { CredentialStore } from '@botiverse/oar';
import { readEnvValue } from '@cairn/shared/shell-env';
import {
  isOarHarnessRuntimeId,
  OAR_HARNESS_RUNTIME_IDS,
  resolveOarHarnessRuntime,
} from './harnesses/harness-registry.js';

export const XDG_DIRECTORY_ENVS: ReadonlySet<string> = new Set([
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]);

const XDG_ISOLATED_ENV_KEYS: readonly string[] = Object.freeze([
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CONFIG_HOME',
]);

function declaredDirectoryStoresFor(vendor: string): readonly CredentialStore[] {
  if (!isOarHarnessRuntimeId(vendor)) return [];
  const stores = resolveOarHarnessRuntime(vendor).credentials?.stores ?? [];
  return stores.filter(
    (store) => typeof store.directoryEnv === 'string' && store.directoryEnv.trim() !== '',
  );
}

export function accountDirectoryEnvFor(vendor: string): string | null {
  const first = declaredDirectoryStoresFor(vendor)[0]?.directoryEnv?.trim();
  return first && first !== '' ? first : null;
}

export function accountDirectoryEnvKeysFor(vendor: string): readonly string[] {
  const stores = declaredDirectoryStoresFor(vendor);
  if (stores.length === 0) return [];
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (key: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  };
  let usesXdg = false;
  for (const store of stores) {
    const key = store.directoryEnv?.trim();
    if (!key) continue;
    if (XDG_DIRECTORY_ENVS.has(key)) {
      usesXdg = true;
    } else {
      add(key);
    }
  }
  if (usesXdg) {
    for (const key of XDG_ISOLATED_ENV_KEYS) add(key);
  }
  return keys;
}

export function vendorHasAccountDirectoryEnv(vendor: string): boolean {
  return accountDirectoryEnvFor(vendor) !== null;
}

export function primaryStoreDotDirFor(
  vendor: string,
): { readonly hostDotDir: string; readonly nestedUnderAccountDir: boolean } | null {
  for (const store of declaredDirectoryStoresFor(vendor)) {
    if (store.kind === 'keychain' || store.relativeTo === 'cwd') continue;
    const def = store.defaultDirectory?.trim();
    if (def && def !== '.') {
      return { hostDotDir: def, nestedUnderAccountDir: false };
    }
    if (def === '.' && store.path) {
      const firstSegment = store.path.split(/[\\/]/)[0]?.trim();
      if (firstSegment && firstSegment !== '.') {
        return { hostDotDir: firstSegment, nestedUnderAccountDir: true };
      }
    }
  }
  return null;
}

let cachedAllDirectoryEnvKeys: readonly string[] | null = null;

function allDeclaredDirectoryEnvKeys(): readonly string[] {
  if (cachedAllDirectoryEnvKeys !== null) return cachedAllDirectoryEnvKeys;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const runtimeId of OAR_HARNESS_RUNTIME_IDS) {
    for (const key of accountDirectoryEnvKeysFor(runtimeId)) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  cachedAllDirectoryEnvKeys = Object.freeze(keys);
  return cachedAllDirectoryEnvKeys;
}

export function probeEnvScopeKeyFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  runtimeId?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env === undefined) return undefined;
  const candidateKeys =
    runtimeId !== undefined && accountDirectoryEnvKeysFor(runtimeId).length > 0
      ? accountDirectoryEnvKeysFor(runtimeId)
      : allDeclaredDirectoryEnvKeys();
  for (const key of candidateKeys) {
    const val = readEnvValue(env, key, platform);
    if (val !== undefined) return `env:${val}`;
  }
  return 'env:custom';
}
