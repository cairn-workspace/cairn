import { type CompactionRole, redactSecrets } from '@cairn/shared';
import { historyExcerpt } from '../coordinator/handoff-text.js';

/**
 * Role-neutral compaction decisions shared by Coordinator and Worker.
 * There is deliberately no three-tier `direct` / `resume_then_idle_compact` /
 * `summary` split here: compaction timing comes from `compactionThresholdsForRole`
 * and handoff summarization always uses one summary channel with one fallback.
 */
export type RoleCompactionTrigger = 'context_threshold' | 'idle_pre_ttl' | 'account_switch';

export function decideRoleCompactionRoute(input: {
  readonly role: CompactionRole;
  readonly trigger: RoleCompactionTrigger;
  readonly currentExhausted: boolean;
  readonly nativeCompactAvailable: boolean;
  readonly manualCompactionSupported: boolean;
}): 'native' | 'handoff' {
  if (input.trigger === 'account_switch') return 'handoff';
  if (!input.currentExhausted && input.nativeCompactAvailable && input.manualCompactionSupported) {
    return 'native';
  }
  return 'handoff';
}

/**
 * Single Brief composer for shadow compaction, idle compaction, account switch,
 * and manual handoff. Preserves `Original task request:` and appends incremental
 * turns that arrived while a shadow summary was being prepared.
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

  const appendIncremental = (base: string): string => {
    if (incrementalRaw === null) return base.slice(0, maxChars);
    const remaining = maxChars - base.length - 2;
    if (remaining <= 40) return `${base.slice(0, maxChars - 1)}…`;
    const inc = historyExcerpt(incrementalRaw, remaining, 'incremental turns');
    return `${base}\n\n${inc}`.slice(0, maxChars);
  };

  const raw =
    typeof input.rawSummaryText === 'string'
      ? String(redactSecrets(input.rawSummaryText).value ?? '').trim()
      : '';
  if (raw === '') {
    return { brief: appendIncremental(input.fallbackBrief), summaryKind: 'deterministic' };
  }

  const redactedGoal =
    input.goal === '(no goal recorded)' ? '' : String(redactSecrets(input.goal).value ?? '').trim();
  const goalBlock =
    redactedGoal !== '' && !raw.includes(redactedGoal)
      ? historyExcerpt(redactedGoal, Math.min(redactedGoal.length, 4_000), 'goal clipped')
      : '';
  const header = goalBlock !== '' ? 'Original task request:\n' : '';
  const divider = goalBlock !== '' ? '\n\nHandoff summary:\n' : '';
  const incBudget = incrementalRaw !== null ? Math.min(6_000, Math.floor(maxChars * 0.35)) : 0;
  const summaryBudget = Math.max(
    1,
    maxChars -
      header.length -
      goalBlock.length -
      divider.length -
      (incBudget > 0 ? incBudget + 2 : 0),
  );
  const cleaned = historyExcerpt(raw, summaryBudget, 'summary clipped');
  const base = `${header}${goalBlock}${divider}${cleaned}`;
  return { brief: appendIncremental(base), summaryKind: 'native' };
}
