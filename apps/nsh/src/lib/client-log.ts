import { sanitizeFeedbackPii } from "../../../../packages/shared/src/protocol/feedback";

const MAX_LINES = 40;
const MAX_LINE_CHARS = 800;
const lines: string[] = [];

export function noteClientFailure(text: string): void {
  lines.push(`[${new Date().toISOString()}] ${sanitizeFeedbackPii(text).trim().slice(0, MAX_LINE_CHARS)}`);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

export function getRecentClientLogLines(): string[] {
  return [...lines];
}
