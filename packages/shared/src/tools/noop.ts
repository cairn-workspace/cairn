export const QUIET_NOOP_MARKER = '<noop/>';

export type QuietNoopClassification =
  | { kind: 'noop'; suppress: true; illegal: false }
  | { kind: 'illegal_noop'; suppress: false; illegal: true }
  | { kind: 'not_noop'; suppress: false; illegal: false };

const INVISIBLE_EDGE_CHAR_RE = /^[\s\u200B-\u200D\u2060\uFEFF]$/;

function stripInvisibleEdges(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && INVISIBLE_EDGE_CHAR_RE.test(text[start] ?? '')) start += 1;
  while (end > start && INVISIBLE_EDGE_CHAR_RE.test(text[end - 1] ?? '')) end -= 1;
  return text.slice(start, end);
}

/**
 * Classify the exact quiet-ending marker. The marker is only valid when it is
 * the whole final answer of a background/automation turn; prose around it is
 * user-visible text, and a direct user turn must never be suppressed.
 */
export function classifyQuietNoop(input: {
  text: string;
  isDirectUserTurn: boolean;
}): QuietNoopClassification {
  if (stripInvisibleEdges(input.text) !== QUIET_NOOP_MARKER) {
    return { kind: 'not_noop', suppress: false, illegal: false };
  }
  if (input.isDirectUserTurn) {
    return { kind: 'illegal_noop', suppress: false, illegal: true };
  }
  return { kind: 'noop', suppress: true, illegal: false };
}
