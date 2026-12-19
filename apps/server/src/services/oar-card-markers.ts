import type { AskUserQuestionContent } from '@cairn/shared';

/** Markers a running task's card carries in `askedFor`, written by oar-control-plane-hooks. */
export const OAR_QUESTION_SESSION_PREFIX = 'oar-question-session:';
export const OAR_APPROVAL_SESSION_PREFIX = 'oar-session:';
export const OAR_APPROVAL_REQUEST_PREFIX = 'oar-approval-request:';
export const QUESTION_ANSWER_FOLLOWUP_PREFIX = 'question-answer-';
export const QUESTION_CANCEL_FOLLOWUP_PREFIX = 'question-cancel-';

/** The session a task card belongs to, so card lifecycle follows the task, not the conversation. */
export function oarCardSessionIdOf(content: AskUserQuestionContent): string | null {
  // The server appends its binding last; a worker-supplied entry must never win.
  for (const marker of [...(content.askedFor ?? [])].reverse()) {
    for (const prefix of [OAR_QUESTION_SESSION_PREFIX, OAR_APPROVAL_SESSION_PREFIX]) {
      if (marker.startsWith(prefix)) return marker.slice(prefix.length);
    }
  }
  return null;
}

/** Values a worker may not put in `askedFor`: they name the binding and settle the card. */
export function isReservedCardMarker(marker: string): boolean {
  return (
    marker.startsWith(OAR_QUESTION_SESSION_PREFIX) ||
    marker.startsWith(OAR_APPROVAL_SESSION_PREFIX) ||
    marker.startsWith(OAR_APPROVAL_REQUEST_PREFIX)
  );
}

export function isOarWorkerCard(content: AskUserQuestionContent): boolean {
  return (content.askedFor ?? []).some((marker) => isReservedCardMarker(marker));
}

/** `askedFor` values that point at one session's cards. */
export function oarSessionMarkers(sessionId: string): string[] {
  return [
    `${OAR_QUESTION_SESSION_PREFIX}${sessionId}`,
    `${OAR_APPROVAL_SESSION_PREFIX}${sessionId}`,
  ];
}
