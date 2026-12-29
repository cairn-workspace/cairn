export { BRIEF_MARKER_BEGIN, BRIEF_MARKER_END } from '../brief-markers.js';
export { QUIET_NOOP_MARKER } from '../noop.js';
export { findHistoryMarker } from '../records/history-marker.js';
export {
  legacyOrchestrateThreadTitle,
  orchestratedTodoIdOf,
  orchestrateThreadTitle,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
} from '../records/prompt-markers.js';

export const OAR_QUESTION_SESSION_PREFIX = 'oar-question-session:';
export const OAR_SESSION_PREFIX = 'oar-session:';
export const OAR_APPROVAL_REQUEST_PREFIX = 'oar-approval-request:';
export const QUESTION_ANSWER_FOLLOWUP_PREFIX = 'question-answer-';
export const QUESTION_CANCEL_FOLLOWUP_PREFIX = 'question-cancel-';
export const WATCH_PROVENANCE_PREFIX = 'watch:';
export const TURN_ERROR_ID_PREFIX = 'chief-err-';

export const WAKE_PROMPT_PREFIX = '[wake:';
export const WAKE_HEADER_RE = /^\[wake:(\w+)\]/;
export const WAKE_MARKER_PREFIX_RE = /^\[wake:\w+\]\s*/;
export const WAKE_EVENT_HEADER_RE = /^\[wake:(\w+)\](?:[ \t]+provenance=(\S+)[ \t]*\n?|\s*)/;
export const WAKE_PROVENANCE_LINE_RE = /^\[wake:\w+\] provenance=(\S+)\n/;
export const IM_WAKE_PROVENANCE_RE = /^\[wake:\w+\] provenance=im:/;
export const MAIL_WAKE_PROVENANCE_RE = /^\[wake:\w+\] provenance=mail:\S+/;
export const WATCH_WAKE_HEADER_RE = /^\[wake:(settle|failed)\]\s+provenance=(watch:[^\s\n]+)\n/;

export const HAND_BACK_LABEL = 'HAND_BACK';
export const HAND_BACK_FOLLOW_UP_LABEL = 'HAND_BACK_FOLLOW_UP';
export const HAND_BACK_SCOPE_LABEL = 'HAND_BACK_SCOPE';
export const HAND_BACK_LABELS = [
  HAND_BACK_LABEL,
  HAND_BACK_FOLLOW_UP_LABEL,
  HAND_BACK_SCOPE_LABEL,
] as const;

export const NEEDS_OWNER_LABEL = 'NEEDS_OWNER';

export const RUNNER_OFFLINE_NOTICE_PREFIX = 'runner-offline-';

export const ACTION_PROPOSAL_CARD_MARKER = 'action-proposal:';

export const WORKER_ARTIFACT_CHECK_HEADER = '[artifact check]';

export function oarSessionCreator(sessionId: string): string {
  return `${OAR_SESSION_PREFIX}${sessionId}`;
}

export function turnErrorId(stepId: string): string {
  return `${TURN_ERROR_ID_PREFIX}${stepId}`;
}
