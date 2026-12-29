/**
 * Single continuation prompt sent on a native `direct-resumed` session for both
 * quota-resume and quota-switch system continuations. Native session history is
 * already present, so full Briefs are not re-sent on native resume.
 */
export const SYSTEM_QUOTA_CONTINUE_PROMPT =
  'Continue the current task from this resumed session context. Keep following the established goal and constraints; do not re-summarize prior work or redo completed steps. If blocked by a new error, report it honestly.';
