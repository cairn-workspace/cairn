import type { AvailableInstallation } from '@botiverse/oar';
import { mapRuntimeModels, singleFlightRuntimeProbe } from '@cairn/oar-runtime';
import type { AccountState, OarRuntimeModel } from '@cairn/shared';
import { computeBinaryFingerprint, type ProviderCatalogCache } from '../provider-catalog-cache.js';
import type { RunnerAccountRuntime, RunnerAccountVendor, StateReason } from './types.js';

export type AntigravityModelProbeCache = Map<string, string>;

export function clearAntigravityModelProbeCache(
  cache: AntigravityModelProbeCache,
  accountId: string,
): void {
  const prefix = `${accountId}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

function antigravityBinaryFingerprint(installation: AvailableInstallation): string | undefined {
  const command = (installation as { command?: unknown }).command;
  const version = (installation as { version?: unknown }).version;
  return computeBinaryFingerprint(
    typeof command === 'string' ? command : undefined,
    typeof version === 'string' ? version : undefined,
  );
}

function shouldSkipAntigravityListModels(input: {
  readonly vendor: RunnerAccountVendor;
  readonly forceRefresh: boolean;
  readonly earlyIdentityChanged: boolean;
  readonly accountId: string;
  readonly identity: string | undefined;
  readonly installation: AvailableInstallation;
  readonly catalogCache: ProviderCatalogCache | undefined;
  readonly modelProbeCache: AntigravityModelProbeCache | undefined;
}): boolean {
  if (input.vendor !== 'antigravity') return false;
  if (input.forceRefresh || input.earlyIdentityChanged) return false;
  const fingerprint = antigravityBinaryFingerprint(input.installation);
  if (input.catalogCache !== undefined && fingerprint !== undefined) {
    const cached = input.catalogCache.get('antigravity', fingerprint);
    if (cached?.models !== undefined && cached.models.length > 0) {
      return true;
    }
  }
  if (input.modelProbeCache !== undefined) {
    const cacheKey = `${input.accountId}:${input.identity ?? ''}`;
    const cachedFingerprint = input.modelProbeCache.get(cacheKey);
    if (cachedFingerprint !== undefined && cachedFingerprint === (fingerprint ?? '')) {
      return true;
    }
  }
  return false;
}

export async function probeAccountModels(input: {
  readonly vendor: RunnerAccountVendor;
  readonly accountId: string;
  readonly identity: string | undefined;
  readonly forceRefresh: boolean;
  readonly earlyIdentityChanged: boolean;
  readonly runtime: RunnerAccountRuntime;
  readonly availableInst: AvailableInstallation | null;
  readonly probeEnv: Record<string, string>;
  readonly probeTimeoutMs: number;
  readonly catalogCache: ProviderCatalogCache | undefined;
  readonly modelProbeCache: AntigravityModelProbeCache | undefined;
  readonly isCurrentProbe: () => boolean;
  readonly state: AccountState;
  readonly reason: StateReason;
  readonly probeFailures: unknown[];
  readonly withTimeout: <T>(promise: Promise<T>, timeoutMs: number, fallback: T) => Promise<T>;
  readonly isAuthRejection: (error: unknown) => boolean;
  readonly failureReason: (error: unknown) => 'timeout' | 'network' | 'cli-crash';
}): Promise<{
  readonly state: AccountState;
  readonly reason: StateReason;
  readonly models?: OarRuntimeModel[];
}> {
  let state = input.state;
  let reason = input.reason;
  const listModelsFn = input.runtime.listModels;
  if (state !== 'signed-in' || input.availableInst === null || typeof listModelsFn !== 'function') {
    return { state, reason };
  }
  if (
    shouldSkipAntigravityListModels({
      vendor: input.vendor,
      forceRefresh: input.forceRefresh,
      earlyIdentityChanged: input.earlyIdentityChanged,
      accountId: input.accountId,
      identity: input.identity,
      installation: input.availableInst,
      catalogCache: input.catalogCache,
      modelProbeCache: input.modelProbeCache,
    })
  ) {
    return { state, reason };
  }
  const availableInst = input.availableInst;
  const cacheKey = `${input.accountId}:${input.identity ?? ''}`;
  const fingerprint =
    input.vendor === 'antigravity' ? (antigravityBinaryFingerprint(availableInst) ?? '') : '';
  const scopeKey =
    input.vendor === 'antigravity' && fingerprint !== ''
      ? `account:${input.accountId}:${fingerprint}`
      : `account:${input.accountId}`;
  const modelsRaw = await input.withTimeout(
    singleFlightRuntimeProbe(
      input.runtime,
      'listModels',
      () =>
        listModelsFn.call(input.runtime, availableInst, {
          env: input.probeEnv,
          timeoutMs: input.probeTimeoutMs,
        }),
      {
        scopeKey,
        forceRefresh: input.forceRefresh,
        maxInFlightMs: input.probeTimeoutMs,
      },
    ).catch((error: unknown) => {
      input.probeFailures.push(error);
      return input.isAuthRejection(error) ? { kind: 'unauthorized' as const } : null;
    }),
    input.probeTimeoutMs,
    null,
  );
  let models: OarRuntimeModel[] | undefined;
  if (modelsRaw !== null && modelsRaw !== undefined) {
    if (Array.isArray(modelsRaw)) {
      if (modelsRaw.length === 0) {
        state = 'signed-out';
        reason = 'empty-models';
        if (input.vendor === 'antigravity' && input.isCurrentProbe()) {
          input.modelProbeCache?.delete(cacheKey);
        }
      } else {
        const mapped = mapRuntimeModels(input.vendor, modelsRaw);
        if (mapped.length > 0) models = mapped;
        if (input.vendor === 'antigravity' && input.isCurrentProbe()) {
          input.modelProbeCache?.set(cacheKey, fingerprint);
        }
      }
    } else if (typeof modelsRaw === 'object' && 'kind' in modelsRaw) {
      const res = modelsRaw as { kind?: unknown; models?: unknown };
      if (res.kind === 'ok' && Array.isArray(res.models)) {
        if (res.models.length === 0) {
          state = 'signed-out';
          reason = 'empty-models';
          if (input.vendor === 'antigravity' && input.isCurrentProbe()) {
            input.modelProbeCache?.delete(cacheKey);
          }
        } else {
          const mapped = mapRuntimeModels(input.vendor, res.models);
          if (mapped.length > 0) models = mapped;
          if (input.vendor === 'antigravity' && input.isCurrentProbe()) {
            input.modelProbeCache?.set(cacheKey, fingerprint);
          }
        }
      } else if (res.kind === 'error') {
        state = 'unknown';
        reason = input.failureReason(new Error(JSON.stringify(res)));
        input.probeFailures.push(JSON.stringify(res));
      } else if (
        res.kind === 'auth_required' ||
        res.kind === 'unauthorized' ||
        res.kind === 'unauthenticated'
      ) {
        state = 'signed-out';
        reason = 'auth-rejected';
        input.probeFailures.push(JSON.stringify(res));
        if (input.vendor === 'antigravity' && input.isCurrentProbe()) {
          input.modelProbeCache?.delete(cacheKey);
        }
      }
    }
  }
  return models !== undefined ? { state, reason, models } : { state, reason };
}
