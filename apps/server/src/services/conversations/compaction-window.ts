import {
  COMPACTION_RESERVE_TOKENS,
  type CompactionRole,
  type CompactionRoleThresholdOverrides,
  compactionThresholdsForRole,
  MIN_COMPACTION_MARGIN_TOKENS,
  PRE_TTL_IDLE_COMPACT_LEAD_MS,
  PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS,
  PRE_TTL_IDLE_COMPACT_MIN_TTL_MS,
} from '@cairn/shared';

export {
  COMPACTION_RESERVE_TOKENS,
  MIN_COMPACTION_MARGIN_TOKENS,
  PRE_TTL_IDLE_COMPACT_LEAD_MS,
  PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS,
  PRE_TTL_IDLE_COMPACT_MIN_TTL_MS,
};

export interface CompactionWindow {
  blockingAt: number;
  backgroundAt: number;
}

export interface PreTtlIdleCompactionDecision {
  readonly eligible: boolean;
  readonly delayMs: number | null;
  readonly reason:
    | 'eligible'
    | 'disabled'
    | 'ttl_not_1h'
    | 'below_context_floor'
    | 'no_warm_cache_hit';
}

export function compactionWindow(
  contextWindow: number,
  modelId?: string | null,
  role: CompactionRole = 'coordinator',
): CompactionWindow {
  const t = compactionThresholdsForRole(role, contextWindow, { modelId });
  return { blockingAt: t.blockingAt, backgroundAt: t.backgroundAt };
}

export function evaluatePreTtlIdleCompaction(input: {
  readonly ttlMs: number | null;
  readonly contextTokens: number | null | undefined;
  readonly cacheRead: number | null | undefined;
  readonly leadMs?: number;
  readonly role?: CompactionRole;
  readonly overrides?: CompactionRoleThresholdOverrides;
}): PreTtlIdleCompactionDecision {
  const idle = compactionThresholdsForRole(input.role ?? 'coordinator', 0, {
    ...(input.overrides !== undefined ? { overrides: input.overrides } : {}),
  }).idlePreTtl;
  if (!idle.enabled) {
    return { eligible: false, delayMs: null, reason: 'disabled' };
  }
  if (input.ttlMs === null || input.ttlMs < idle.minTtlMs) {
    return { eligible: false, delayMs: null, reason: 'ttl_not_1h' };
  }
  if (typeof input.contextTokens !== 'number' || input.contextTokens < idle.minContextTokens) {
    return { eligible: false, delayMs: null, reason: 'below_context_floor' };
  }
  if (typeof input.cacheRead !== 'number' || input.cacheRead <= 0) {
    return { eligible: false, delayMs: null, reason: 'no_warm_cache_hit' };
  }
  const leadMs = input.leadMs ?? idle.leadMs;
  return {
    eligible: true,
    delayMs: Math.max(0, input.ttlMs - leadMs),
    reason: 'eligible',
  };
}

/**
 * Shared pre-TTL idle timer arming used by both Coordinator and Worker. Both
 * roles call this single function with their role's thresholds.
 */
export function armRoleIdlePreTtlCompaction(input: {
  readonly role: CompactionRole;
  readonly ttlMs: number | null;
  readonly contextTokens: number | null | undefined;
  readonly cacheRead: number | null | undefined;
  readonly leadMs?: number;
  readonly delayOverrideMs?: number;
  readonly isStillIdle: () => boolean;
  readonly onFire: () => void;
}): {
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly decision: PreTtlIdleCompactionDecision;
} {
  const decision = evaluatePreTtlIdleCompaction({
    role: input.role,
    ttlMs: input.ttlMs,
    contextTokens: input.contextTokens,
    cacheRead: input.cacheRead,
    ...(input.leadMs !== undefined ? { leadMs: input.leadMs } : {}),
  });
  if (!decision.eligible || decision.delayMs === null) {
    return { timer: null, decision };
  }
  const delayMs = input.delayOverrideMs ?? decision.delayMs;
  const timer = setTimeout(() => {
    if (input.isStillIdle()) input.onFire();
  }, delayMs);
  timer.unref?.();
  return { timer, decision };
}
