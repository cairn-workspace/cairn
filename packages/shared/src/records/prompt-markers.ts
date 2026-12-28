import { findBracketLinks } from '../linear-text.js';
import { chiefThreadTitle } from './chief.js';

export const TRANSCRIPT_PROMPT_ROW_ID_PREFIX = 'user-';

export function orchestratedTodoIdOf(prompt: string | null): string | null {
  const [request] = findBracketLinks(
    prompt ?? '',
    {
      opener: /(?:^|\n)编排请求：\[/,
      labelEnd: /\]/,
      head: '](todo:',
      targetEnd: /[)\s]/,
    },
    (label, target) => label !== '' && target !== '',
  );
  return request?.target ?? null;
}

export function orchestrateThreadTitle(title: string): string {
  return chiefThreadTitle(title);
}

export function legacyOrchestrateThreadTitle(seqNum: number): string {
  return chiefThreadTitle(`开始任务 #${seqNum}`);
}

/**
 * Minimal continuation prompt sent on a native direct resume of an automated quota-switch epoch:
 * the native session already holds the full conversation history, so re-sending the handoff Brief
 * would duplicate context and re-warm prompt cache on the new account.
 */
export const RESUMED_HANDOFF_CONTINUE_PROMPT =
  'Continue the current task from this resumed session context. Keep following the established goal and constraints; do not re-summarize prior work or redo completed steps. If blocked by a new error, report it honestly.';
