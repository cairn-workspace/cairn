export const QUIET_NOOP_MARKER = '<noop/>';

export type QuietNoopClassification =
  | { kind: 'noop'; suppress: true; illegal: false }
  | { kind: 'illegal_noop'; suppress: false; illegal: true }
  | { kind: 'not_noop'; suppress: false; illegal: false };

const STRIP_INVISIBLE_EDGE_RE = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/g;

/**
 * Classify the exact quiet-ending marker. The marker is only valid when it is
 * the whole final answer of a background/automation turn; prose around it is
 * user-visible text, and a direct user turn must never be suppressed.
 */
export function classifyQuietNoop(input: {
  text: string;
  isDirectUserTurn: boolean;
}): QuietNoopClassification {
  if (input.text.replace(STRIP_INVISIBLE_EDGE_RE, '') !== QUIET_NOOP_MARKER) {
    return { kind: 'not_noop', suppress: false, illegal: false };
  }
  if (input.isDirectUserTurn) {
    return { kind: 'illegal_noop', suppress: false, illegal: true };
  }
  return { kind: 'noop', suppress: true, illegal: false };
}
