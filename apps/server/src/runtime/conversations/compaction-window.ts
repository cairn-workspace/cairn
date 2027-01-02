import {
  type CompactionRole,
  cacheTtlMsFor,
  compactionThresholdsForRole,
  resolveCacheRetentionTier,
} from '@cairn/shared';

export interface CompactionWindow {
  blockingAt: number;
  backgroundAt: number;
}

export function compactionWindow(
  contextWindow: number,
  modelId?: string | null,
  role: CompactionRole = 'coordinator',
): CompactionWindow {
  const t = compactionThresholdsForRole(role, contextWindow, { modelId });
  return { blockingAt: t.blockingAt, backgroundAt: t.backgroundAt };
}

export function modelCacheTtlMs(input: {
  readonly model: string | null | undefined;
  readonly fallbackModel?: string | null | undefined;
  readonly cacheWrite?: number | null;
  readonly cacheWrite1h?: number | null;
  readonly env?: Record<string, string | undefined>;
}): number | null {
  const model = input.model ?? input.fallbackModel ?? '';
  const slash = model.indexOf('/');
  const providerId = slash > 0 ? model.slice(0, slash) : '';
  const api = providerId.startsWith('anthropic') ? 'anthropic-messages' : undefined;
  return cacheTtlMsFor(resolveCacheRetentionTier(input.env), model, {
    total: input.cacheWrite ?? 0,
    oneHour: input.cacheWrite1h ?? 0,
    ...(api !== undefined ? { api } : {}),
  });
}
