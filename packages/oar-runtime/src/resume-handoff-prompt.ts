/**
 * Minimal continuation prompt sent on a native direct resume of an automated quota-switch epoch:
 * the native session already holds the full conversation history, so re-sending the handoff Brief
 * would duplicate context and re-warm prompt cache on the new account.
 */
export const RESUMED_HANDOFF_CONTINUE_PROMPT =
  'Continue the current task from this resumed session context. Keep following the established goal and constraints; do not re-summarize prior work or redo completed steps. If blocked by a new error, report it honestly.';
