import { type CompactionRole, redactSecrets } from '@cairn/shared';
import { historyExcerpt } from '../coordinator/handoff-text.js';
import {
  formatShadowIncrementalTurns,
  INCREMENTAL_TURNS_FOOTER,
  INCREMENTAL_TURNS_HEADER,
  MAX_INCREMENTAL_BLOCK_CHARS,
  type ShadowIncrementalTurn,
} from './shadow-compaction.js';

/**
 * Role-neutral compaction decisions shared by Coordinator and Worker.
 * There is deliberately no three-tier `direct` / `resume_then_idle_compact` /
 * `summary` split here: compaction timing comes from `compactionThresholdsForRole`
 * and handoff summarization always uses one summary channel with one fallback.
 */
export type RoleCompactionTrigger = 'context_threshold' | 'idle_pre_ttl' | 'account_switch';

export function decideRoleCompactionRoute(_input: {
  readonly role: CompactionRole;
  readonly trigger: RoleCompactionTrigger;
  readonly currentExhausted: boolean;
  readonly nativeCompactAvailable: boolean;
  readonly manualCompactionSupported: boolean;
}): 'handoff' {
  return 'handoff';
}

function fitIncrementalText(incrementalRaw: string, budget: number): string {
  if (budget <= 0) return '';
  if (incrementalRaw.length <= budget) return incrementalRaw;
  const headerPrefix = `${INCREMENTAL_TURNS_HEADER}\n`;
  const footerSuffix = `\n${INCREMENTAL_TURNS_FOOTER}`;
  const envelopeLen = headerPrefix.length + footerSuffix.length;
  if (
    incrementalRaw.startsWith(headerPrefix) &&
    incrementalRaw.endsWith(footerSuffix) &&
    budget > envelopeLen + 8
  ) {
    const inner = incrementalRaw.slice(
      headerPrefix.length,
      incrementalRaw.length - footerSuffix.length,
    );
    const trimmedInner = historyExcerpt(inner, budget - envelopeLen, 'incremental turns');
    return `${headerPrefix}${trimmedInner}${footerSuffix}`;
  }
  return historyExcerpt(incrementalRaw, budget, 'incremental turns');
}

/**
 * Single Brief composer for shadow compaction, idle compaction, account switch,
 * and manual handoff. Preserves `Original task request:` and reserves budget
 * for incremental turns first so newest turns spoken during compaction are never dropped.
 */
export function composeRoleHandoffBrief(input: {
  readonly goal: string;
  readonly rawSummaryText?: string | null | undefined;
  readonly fallbackBrief: string;
  readonly incrementalTurnsText?: string | null | undefined;
  readonly maxChars: number;
}): { readonly brief: string; readonly summaryKind: 'native' | 'deterministic' } {
  const maxChars = Math.max(1, input.maxChars);
  const incrementalRaw =
    input.incrementalTurnsText !== null &&
    input.incrementalTurnsText !== undefined &&
    input.incrementalTurnsText.trim() !== ''
      ? input.incrementalTurnsText.trim()
      : null;

  const incCap = Math.min(6_000, Math.max(1, Math.floor(maxChars * 0.35)));
  const incPart =
    incrementalRaw !== null && maxChars > 4
      ? fitIncrementalText(incrementalRaw, Math.min(incrementalRaw.length, incCap))
      : null;
  const baseMaxChars =
    incPart !== null && incPart !== '' ? Math.max(1, maxChars - incPart.length - 2) : maxChars;
  const joinWithIncremental = (base: string): string => {
    const boundedBase =
      base.length <= baseMaxChars ? base : historyExcerpt(base, baseMaxChars, 'brief clipped');
    return incPart !== null && incPart !== '' ? `${boundedBase}\n\n${incPart}` : boundedBase;
  };

  const raw =
    typeof input.rawSummaryText === 'string'
      ? String(redactSecrets(input.rawSummaryText).value ?? '').trim()
      : '';
  if (raw === '') {
    return { brief: joinWithIncremental(input.fallbackBrief), summaryKind: 'deterministic' };
  }

  const redactedGoal =
    input.goal === '(no goal recorded)' ? '' : String(redactSecrets(input.goal).value ?? '').trim();
  const goalBlock =
    redactedGoal !== '' && !raw.includes(redactedGoal)
      ? historyExcerpt(redactedGoal, Math.min(redactedGoal.length, 4_000), 'goal clipped')
      : '';
  const header = goalBlock !== '' ? 'Original task request:\n' : '';
  const divider = goalBlock !== '' ? '\n\nHandoff summary:\n' : '';
  const summaryBudget = Math.max(
    1,
    baseMaxChars - header.length - goalBlock.length - divider.length,
  );
  const cleaned = historyExcerpt(raw, summaryBudget, 'summary clipped');
  const base = `${header}${goalBlock}${divider}${cleaned}`;
  return { brief: joinWithIncremental(base), summaryKind: 'native' };
}

/**
 * Appends incremental turns at apply time (after preparation completes) so turns
 * that finish while a slot waits in `ready` are never lost. Reserves space for
 * newest incremental turns first and trims older brief text while keeping the
 * `Original task request:` head intact.
 */
export function appendIncrementalTurnsToBrief(
  baseBrief: string,
  turns: readonly ShadowIncrementalTurn[],
  maxChars: number,
): string {
  const safeMax = Math.max(1, maxChars);
  const incCap = Math.min(
    MAX_INCREMENTAL_BLOCK_CHARS,
    Math.max(80, Math.floor(safeMax * 0.35)),
    Math.max(0, safeMax - 3),
  );
  const block = formatShadowIncrementalTurns(turns, incCap);
  if (!block || block.trim() === '') {
    return baseBrief.length <= safeMax
      ? baseBrief
      : historyExcerpt(baseBrief, safeMax, 'brief clipped');
  }
  if (baseBrief.length + 2 + block.length <= safeMax) {
    return `${baseBrief}\n\n${block}`;
  }
  const baseBudget = Math.max(1, safeMax - block.length - 2);
  const trimmedBase = historyExcerpt(baseBrief, baseBudget, 'brief clipped');
  return `${trimmedBase}\n\n${block}`;
}
