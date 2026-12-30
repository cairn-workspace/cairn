import { redactSecrets } from '@cairn/shared';

export const FALLBACK_TRANSCRIPT_MAX_CHARS = 120_000;
export const FALLBACK_TRANSCRIPT_LINE_MAX_CHARS = 1_200;
export const FALLBACK_GOAL_MAX_CHARS = 6_000;

const TOOLCALL_LINE_RE = /^\[toolcall:[^\n]*\]$/gm;
const NOOP_RE = /<noop\s*\/>/gi;

export function sanitizeFallbackTranscriptText(text: string): string {
  const redacted = String(redactSecrets(text).value ?? '');
  return redacted
    .replace(TOOLCALL_LINE_RE, '')
    .replace(NOOP_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clipFallbackLine(text: string, maxChars: number, collapseWhitespace: boolean): string {
  const normalized = collapseWhitespace ? text.replace(/\s+/g, ' ').trim() : text.trim();
  if (maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;
  if (maxChars === 1) return normalized.slice(0, 1);
  return `${normalized.slice(0, maxChars - 1)}…`;
}

function selectNewestWithinBudget(
  lines: readonly string[],
  maxChars: number,
): { lines: string[]; truncated: boolean } {
  if (maxChars <= 0 || lines.length === 0) {
    return { lines: [], truncated: lines.length > 0 };
  }
  const out: string[] = [];
  let remaining = maxChars;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? '';
    const needed = out.length === 0 ? line.length : line.length + 1;
    if (out.length > 0 && needed > remaining) {
      return { lines: out.reverse(), truncated: true };
    }
    const kept = line.length > remaining ? clipFallbackLine(line, remaining, false) : line;
    out.push(kept);
    remaining -= out.length === 1 ? kept.length : kept.length + 1;
    if (remaining <= 0 && i > 0) {
      return { lines: out.reverse(), truncated: true };
    }
  }
  return { lines: out.reverse(), truncated: false };
}

export interface ExtractFallbackTranscriptInput {
  lines: readonly string[];
  goal?: string | undefined;
  maxChars?: number | undefined;
  maxLineChars?: number | undefined;
  collapseWhitespace?: boolean | undefined;
  preserveGoalOnOverflow?: boolean | undefined;
}

export interface ExtractedFallbackTranscript {
  lines: string[];
  text: string;
  truncated: boolean;
  preservedGoal: string | null;
}

export function extractFallbackTranscript(
  input: ExtractFallbackTranscriptInput,
): ExtractedFallbackTranscript {
  const maxChars = Math.max(0, input.maxChars ?? FALLBACK_TRANSCRIPT_MAX_CHARS);
  const maxLineChars = Math.max(1, input.maxLineChars ?? FALLBACK_TRANSCRIPT_LINE_MAX_CHARS);
  const collapseWhitespace = input.collapseWhitespace ?? false;
  const preserveGoalOnOverflow = input.preserveGoalOnOverflow ?? true;

  const prepared: string[] = [];
  for (const raw of input.lines) {
    const cleaned = sanitizeFallbackTranscriptText(raw);
    if (cleaned === '') continue;
    const clipped = clipFallbackLine(cleaned, maxLineChars, collapseWhitespace);
    if (clipped !== '') prepared.push(clipped);
  }

  const initial = selectNewestWithinBudget(prepared, maxChars);
  if (!initial.truncated || !preserveGoalOnOverflow) {
    return {
      lines: initial.lines,
      text: initial.lines.join('\n'),
      truncated: initial.truncated,
      preservedGoal: null,
    };
  }

  const rawGoal = input.goal !== undefined ? sanitizeFallbackTranscriptText(input.goal) : '';
  const goalCap = Math.min(FALLBACK_GOAL_MAX_CHARS, Math.max(1, Math.floor(maxChars * 0.25)));
  const goalCandidate =
    rawGoal !== ''
      ? clipFallbackLine(`Original goal: ${rawGoal}`, goalCap, collapseWhitespace)
      : (prepared[0] ?? '');

  if (goalCandidate === '' || initial.lines.some((line) => line.includes(goalCandidate))) {
    return {
      lines: initial.lines,
      text: initial.lines.join('\n'),
      truncated: true,
      preservedGoal: goalCandidate !== '' ? goalCandidate : null,
    };
  }

  const tailBudget = maxChars - goalCandidate.length - 1;
  if (tailBudget <= 0) {
    const clippedGoal = clipFallbackLine(goalCandidate, maxChars, collapseWhitespace);
    return {
      lines: clippedGoal === '' ? [] : [clippedGoal],
      text: clippedGoal,
      truncated: true,
      preservedGoal: clippedGoal === '' ? null : clippedGoal,
    };
  }

  const tail = selectNewestWithinBudget(prepared, tailBudget);
  const combined = [goalCandidate, ...tail.lines];
  return {
    lines: combined,
    text: combined.join('\n'),
    truncated: true,
    preservedGoal: goalCandidate,
  };
}
