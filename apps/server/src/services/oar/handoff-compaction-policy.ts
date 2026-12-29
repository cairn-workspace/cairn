import { SHADOW_COMPACTION_CONTEXT_RATIO } from '../coordinator/shadow-compaction.js';
import type { OarStreamStore } from './oar-stream-store.js';
import { extractRecordUsage } from './run-timeline-shared.js';

const ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 500_000;
const DIRECT_BRIEF_CONTEXT_PCT = 50;
const SUMMARY_HANDOFF_CONTEXT_PCT = Math.round(SHADOW_COMPACTION_CONTEXT_RATIO * 100);

export type HandoffCompactionTier = 'direct' | 'resume_then_idle_compact' | 'summary';

export interface HandoffContextEstimate {
  readonly contextTokens: number | null;
  readonly contextWindow: number | null;
}

/**
 * Latest observed context occupancy of the session (not historical peak, so a session that already
 * compacted down is not mistaken for a full window). Window falls back to the Antigravity 500K default.
 */
export function estimateSessionContextForHandoff(
  store: Pick<OarStreamStore, 'readAll'>,
  sessionId: string,
): HandoffContextEstimate {
  const records = store.readAll(sessionId);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (record === undefined) continue;
    const usage = extractRecordUsage(record);
    const tokens = usage.contextTokens;
    if (tokens !== null && Number.isFinite(tokens) && tokens >= 0) {
      const w = usage.contextWindow;
      return {
        contextTokens: tokens,
        contextWindow: w !== null && Number.isFinite(w) && w > 0 ? w : null,
      };
    }
  }
  return { contextTokens: null, contextWindow: null };
}

/**
 * Antigravity 500K three-tier policy (thresholds scale with a larger reported window):
 *   below half of W: direct — deterministic Brief immediately, no LLM summary call.
 *   half to shadow threshold: resume_then_idle_compact — deterministic Brief on the healthy account
 *     now; post-compaction belongs to the healthy new session's own compactionWindow/shadow
 *     compaction, never pre-compacting on the exhausted old account (Antigravity manualCompaction
 *     is unsupported, so no manual compact RPC is promised).
 *   at or above shadow threshold: summary — compaction-model summary on the server summary channel,
 *     with deterministic fallback on null, empty, or thrown error.
 * Unknown contextTokens (no measured usage yet) use summary when a summarizer is configured, never
 * assuming a small session; only a measured non-negative count below half of W uses direct.
 * Non-Antigravity runtimes keep their configured summary-vs-deterministic policy.
 */
export function selectHandoffCompactionTier(
  runtime: string | null | undefined,
  contextTokens: number | null,
  contextWindow: number | null,
): HandoffCompactionTier {
  if (runtime !== 'antigravity') return 'summary';
  if (contextTokens === null || !Number.isFinite(contextTokens) || contextTokens < 0)
    return 'summary';
  const w =
    contextWindow !== null && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW;
  if (contextTokens * 100 < w * DIRECT_BRIEF_CONTEXT_PCT) return 'direct';
  if (contextTokens * 100 < w * SUMMARY_HANDOFF_CONTEXT_PCT) return 'resume_then_idle_compact';
  return 'summary';
}
