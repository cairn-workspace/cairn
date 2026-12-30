import { compactAtForModel } from '../models/agent-backend.js';
import { ANTHROPIC_LONG_TTL_MS } from '../protocol/cold-slim.js';

/**
 * Single public compaction threshold source for both Coordinator and Worker.
 * Roles differ only in the numbers below; callers must not hardcode per-role
 * ratios elsewhere.
 */
export type CompactionRole = 'coordinator' | 'worker';

export const COMPACTION_RESERVE_TOKENS = 16_384;
export const MIN_COMPACTION_MARGIN_TOKENS = 32_768;

export const COORDINATOR_SHADOW_CONTEXT_RATIO = 0.68;
export const WORKER_SHADOW_CONTEXT_RATIO = 0.7;
export const WORKER_BACKGROUND_CONTEXT_RATIO = 0.8;

export const PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS = 60_000;
export const PRE_TTL_IDLE_COMPACT_MIN_TTL_MS = ANTHROPIC_LONG_TTL_MS;
export const PRE_TTL_IDLE_COMPACT_LEAD_MS = 6 * 60_000;

export interface CompactionRoleThresholdOverrides {
  readonly shadowRatio?: number;
  readonly backgroundRatio?: number;
  readonly idlePreTtlEnabled?: boolean;
  readonly idlePreTtlMinContextTokens?: number;
  readonly idlePreTtlLeadMs?: number;
}

export interface RoleIdlePreTtlThresholds {
  readonly enabled: boolean;
  readonly minTtlMs: number;
  readonly minContextTokens: number;
  readonly leadMs: number;
}

export interface RoleCompactionThresholds {
  readonly role: CompactionRole;
  readonly contextWindow: number;
  readonly blockingAt: number;
  /** Background / native compaction ceiling used by the role. */
  readonly backgroundAt: number;
  /** Shadow pre-compaction trigger for the role. */
  readonly shadowAt: number;
  readonly idlePreTtl: RoleIdlePreTtlThresholds;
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
  const idlePreTtl: RoleIdlePreTtlThresholds = {
    enabled: overrides?.idlePreTtlEnabled ?? true,
    minTtlMs: PRE_TTL_IDLE_COMPACT_MIN_TTL_MS,
    minContextTokens:
      overrides?.idlePreTtlMinContextTokens ?? PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS,
    leadMs: overrides?.idlePreTtlLeadMs ?? PRE_TTL_IDLE_COMPACT_LEAD_MS,
  };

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
    return { role, contextWindow, blockingAt, backgroundAt, shadowAt, idlePreTtl };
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
  return { role, contextWindow: w, blockingAt, backgroundAt, shadowAt, idlePreTtl };
}
