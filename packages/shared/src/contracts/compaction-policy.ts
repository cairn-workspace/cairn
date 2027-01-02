import { compactAtForModel } from '../models/agent-backend.js';

export type CompactionRole = 'coordinator' | 'worker';

export const COMPACTION_RESERVE_TOKENS = 16_384;
export const MIN_COMPACTION_MARGIN_TOKENS = 32_768;

export const COORDINATOR_SHADOW_CONTEXT_RATIO = 0.68;
export const WORKER_SHADOW_CONTEXT_RATIO = 0.7;
export const WORKER_BACKGROUND_CONTEXT_RATIO = 0.8;

export interface CompactionRoleThresholdOverrides {
  readonly shadowRatio?: number;
  readonly backgroundRatio?: number;
}

export interface RoleCompactionThresholds {
  readonly role: CompactionRole;
  readonly contextWindow: number;
  readonly blockingAt: number;
  readonly backgroundAt: number;
  readonly shadowAt: number;
}

function finiteRatio(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function compactionThresholdsForRole(
  role: CompactionRole,
  contextWindow: number,
  options?: {
    readonly modelId?: string | null;
    readonly overrides?: CompactionRoleThresholdOverrides;
  },
): RoleCompactionThresholds {
  const overrides = options?.overrides;

  if (role === 'coordinator') {
    const blockingAt = contextWindow - COMPACTION_RESERVE_TOKENS;
    const target = compactAtForModel({
      kind: 'coordinator',
      contextWindow,
      ...(options?.modelId !== undefined ? { modelId: options.modelId } : {}),
    });
    const backgroundAt = Math.min(
      target,
      Math.max(blockingAt - MIN_COMPACTION_MARGIN_TOKENS, Math.floor(blockingAt / 2)),
    );
    const ratio = finiteRatio(overrides?.shadowRatio, COORDINATOR_SHADOW_CONTEXT_RATIO, 0.05, 0.95);
    const shadowAt =
      !Number.isFinite(contextWindow) || contextWindow <= 0
        ? backgroundAt
        : Math.min(backgroundAt, Math.floor(contextWindow * ratio));
    return { role, contextWindow, blockingAt, backgroundAt, shadowAt };
  }

  const w = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
  const blockingAt = Math.max(0, w - COMPACTION_RESERVE_TOKENS);
  const shadowRatio = finiteRatio(overrides?.shadowRatio, WORKER_SHADOW_CONTEXT_RATIO, 0.05, 0.95);
  const backgroundRatio = finiteRatio(
    overrides?.backgroundRatio,
    WORKER_BACKGROUND_CONTEXT_RATIO,
    shadowRatio,
    1,
  );
  const shadowAt = Math.min(blockingAt, Math.floor(w * shadowRatio));
  const backgroundAt = Math.min(blockingAt, Math.max(shadowAt, Math.floor(w * backgroundRatio)));
  return { role, contextWindow: w, blockingAt, backgroundAt, shadowAt };
}
