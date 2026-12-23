export const OAR_QUESTION_SESSION_PREFIX = 'oar-question-session:';
export const OAR_SESSION_PREFIX = 'oar-session:';
export const OAR_APPROVAL_REQUEST_PREFIX = 'oar-approval-request:';
export const QUESTION_ANSWER_FOLLOWUP_PREFIX = 'question-answer-';
export const QUESTION_CANCEL_FOLLOWUP_PREFIX = 'question-cancel-';
export const WATCH_PROVENANCE_PREFIX = 'watch:';
export const TURN_ERROR_ID_PREFIX = 'chief-err-';

export function oarSessionCreator(sessionId: string): string {
  return `${OAR_SESSION_PREFIX}${sessionId}`;
}

export function turnErrorId(stepId: string): string {
  return `${TURN_ERROR_ID_PREFIX}${stepId}`;
}
