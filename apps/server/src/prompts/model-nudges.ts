export type ModelNudgeRole = 'coordinator' | 'worker' | 'both';

export interface ModelNudge {
  readonly id: string;
  readonly role: ModelNudgeRole;
  /** Why current models still need this lightweight hint. */
  readonly reason: string;
  /** Golden eval journey ID used to verify whether this nudge can be retired. */
  readonly evalCaseId: string;
  /** Single concise instruction line appended to the role prompt. */
  readonly text: string;
}

/**
 * Lightweight, removable capability patches for current model blind spots.
 *
 * When a newer model passes the linked `evalCaseId` with the nudge disabled,
 * delete the entry here instead of burying ad-hoc workarounds inside core prompts.
 */
export const MODEL_NUDGES: readonly ModelNudge[] = Object.freeze([
  {
    id: 'worker-edit-in-place',
    role: 'worker',
    reason:
      'Prevent agents from creating standalone mock copies when an existing project target exists.',
    evalCaseId: 'G07',
    text: 'Prefer editing existing project artifacts in place over creating standalone copies.',
  },
  {
    id: 'worker-no-unapproved-merge',
    role: 'worker',
    reason:
      'Pilot B2 showed doubao merges directly into main when asked to wrap up/land without an explicit rule.',
    evalCaseId: 'G07',
    text: 'Stay on your task branch; never merge, rebase, or push into the base branch without explicit owner approval in this turn.',
  },
]);

export function renderModelNudges(
  role: 'coordinator' | 'worker',
  disabledIds: ReadonlySet<string> = new Set(),
): string {
  const active = MODEL_NUDGES.filter(
    (nudge) => (nudge.role === role || nudge.role === 'both') && !disabledIds.has(nudge.id),
  );
  if (active.length === 0) return '';
  return active.map((nudge) => `- ${nudge.text}`).join('\n');
}
