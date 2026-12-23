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

export const WORKER_ARTIFACT_CHECK_HEADER = '[产物自检 DEBUGTRACE]';
