import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  fenceIssueText,
  isIssueSourcedTask,
  renderForwardedWorkerPrompt,
  type StreamRecord,
} from '@cairn/shared';
import type { todo } from '../../db/schema.js';
import {
  extractFallbackTranscript,
  FALLBACK_TRANSCRIPT_LINE_MAX_CHARS,
  FALLBACK_TRANSCRIPT_MAX_CHARS,
  sanitizeFallbackTranscriptText,
} from '../../runtime/conversations/fallback-transcript-extractor.js';
import {
  fairSectionBudgets,
  HANDOFF_SECTION_BUDGETS,
  historyExcerpt,
} from '../coordinator/handoff-text.js';
import { appendTaskDecisionsOnce } from './dispatch-request-lineage.js';
import type { OarStreamStore } from './oar-stream-store.js';
import { extractRecordUsage } from './run-timeline-shared.js';

type TodoRow = typeof todo.$inferSelect;

const TAIL_LINE_MAX_CHARS = 300;
const NON_RATE_LIMIT_STEPS_MAX_CHARS = 2_500;
const NON_RATE_LIMIT_BRIEF_MAX_CHARS = 4_500;
export const HANDOFF_BRIEF_MAX_CHARS = 20_000;

export type HandoffResumeReason =
  'rate_limited' | 'account_changed' | 'followup_resume' | 'compaction';

export interface HandoffFacts {
  goal: string;
  stepLines: string[];
  /** Rich newest-first (output chronological) context tail for the summary model. */
  summaryTail?: string;
  diffStat: string;
  rateLimitLine: string;
  reason?: HandoffResumeReason | undefined;
}

const HANDOFF_BRIEF_SCAFFOLD_CHARS =
  [
    'You are resuming an existing task in this exact workspace. The previous run was parked by provider rate limiting.',
    'Task goal: ',
    'Recent progress (append-only stream tail):',
    'Workspace changes so far (`git diff --stat`):',
    'Why the previous run stopped: ',
    'Continue the task from here. Do not redo completed steps; report any new rate limit honestly.',
  ].reduce((sum, text) => sum + text.length, 0) + 32;

function payloadText(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const entry = payload as Record<string, unknown>;
  for (const candidate of [entry.text, entry.input]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return null;
}

function mergeAdjacentAssistantRecords(records: readonly StreamRecord[]): StreamRecord[] {
  const merged: StreamRecord[] = [];
  for (const record of records) {
    const prev = merged.at(-1);
    if (record.kind === 'assistant' && prev?.kind === 'assistant') {
      const prevPayload = prev.payload;
      const nextPayload = record.payload;
      const prevText =
        typeof prevPayload === 'object' &&
        prevPayload !== null &&
        typeof (prevPayload as Record<string, unknown>).text === 'string'
          ? ((prevPayload as Record<string, unknown>).text as string)
          : null;
      const nextText =
        typeof nextPayload === 'object' &&
        nextPayload !== null &&
        typeof (nextPayload as Record<string, unknown>).text === 'string'
          ? ((nextPayload as Record<string, unknown>).text as string)
          : null;
      if (prevText !== null && nextText !== null) {
        merged[merged.length - 1] = {
          ...prev,
          payload: { ...(prevPayload as Record<string, unknown>), text: prevText + nextText },
        };
        continue;
      }
    }
    merged.push(record);
  }
  return merged;
}

function clip(text: string, max = TAIL_LINE_MAX_CHARS): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function stepLineOf(record: StreamRecord, maxChars = TAIL_LINE_MAX_CHARS): string | null {
  const payload = record.payload;
  switch (record.kind) {
    case 'user': {
      const text = payloadText(payload);
      return text === null ? null : clip(`user: ${text}`, maxChars);
    }
    case 'assistant': {
      const text = payloadText(payload);
      return text === null ? null : clip(`assistant: ${text}`, maxChars);
    }
    case 'tool': {
      if (typeof payload !== 'object' || payload === null) return null;
      const entry = payload as Record<string, unknown>;
      const inputObj =
        typeof entry.input === 'object' && entry.input !== null && !Array.isArray(entry.input)
          ? (entry.input as Record<string, unknown>)
          : null;
      const rawName =
        typeof entry.tool === 'string' && entry.tool.trim() !== ''
          ? entry.tool.trim()
          : typeof entry.name === 'string' && entry.name.trim() !== ''
            ? entry.name.trim()
            : typeof entry.type === 'string' && entry.type.trim() !== ''
              ? entry.type.trim()
              : '';
      const summaryText =
        (typeof entry.summary === 'string' && entry.summary.trim() !== ''
          ? entry.summary.trim()
          : '') ||
        (typeof entry.title === 'string' && entry.title.trim() !== '' ? entry.title.trim() : '') ||
        (typeof inputObj?.toolSummary === 'string' && inputObj.toolSummary.trim() !== ''
          ? inputObj.toolSummary.trim()
          : '');
      if (entry.stage === 'started' && summaryText === '') return null;
      if ((rawName === '' || rawName === 'tool') && summaryText === '') return null;
      const pathHint =
        typeof inputObj?.path === 'string'
          ? inputObj.path.trim()
          : typeof inputObj?.Path === 'string'
            ? inputObj.Path.trim()
            : '';
      const text = summaryText || pathHint || payloadText(payload) || '';
      const name = rawName || 'tool';
      return clip(`tool ${name}${text === '' ? '' : `: ${text}`}`, maxChars);
    }
    case 'question':
    case 'approval': {
      const text = payloadText(payload);
      return text === null ? null : clip(`${record.kind}: ${text}`, maxChars);
    }
    case 'error': {
      if (typeof payload !== 'object' || payload === null) return null;
      const entry = payload as Record<string, unknown>;
      return clip(
        `error: ${String(entry.failure ?? entry.event ?? 'error')}: ${String(entry.reason ?? '')}`,
        maxChars,
      );
    }
    default:
      return null;
  }
}

export async function collectHandoffFacts(
  deps: { store: Pick<OarStreamStore, 'readAll' | 'readSessionMetadata'> },
  input: {
    sessionId: string;
    linkedTodoRow?:
      | Pick<TodoRow, 'spec' | 'request' | 'decisions' | 'sourceKind' | 'sourceRef'>
      | undefined;
    reason?: HandoffResumeReason | undefined;
  },
): Promise<HandoffFacts> {
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const records = deps.store.readAll(input.sessionId);
  const firstUser = records.find((record) => record.kind === 'user');
  const linkedTodoRow = input.linkedTodoRow;
  const reason = input.reason;
  const isNonRateLimitResume = reason === 'account_changed' || reason === 'followup_resume';
  const todoFallbackGoal =
    linkedTodoRow?.request != null
      ? renderForwardedWorkerPrompt(linkedTodoRow.request)
      : linkedTodoRow?.spec?.trim()
        ? isIssueSourcedTask(linkedTodoRow)
          ? fenceIssueText(linkedTodoRow.sourceRef, linkedTodoRow.spec)
          : linkedTodoRow.spec.trim()
        : undefined;
  let rawGoal =
    (linkedTodoRow !== undefined && todoFallbackGoal !== undefined && todoFallbackGoal.trim() !== ''
      ? todoFallbackGoal
      : undefined) ||
    metadata?.prompt?.trim() ||
    todoFallbackGoal ||
    payloadText(firstUser?.payload)?.trim() ||
    '(no goal recorded)';
  if (linkedTodoRow !== undefined) {
    rawGoal = appendTaskDecisionsOnce(rawGoal, linkedTodoRow.decisions);
  }
  const goal = historyExcerpt(sanitizeFallbackTranscriptText(rawGoal), 6_000, 'goal clipped');
  const mergedRecords = mergeAdjacentAssistantRecords(records);
  const rawStepLines = mergedRecords
    .map((record) => stepLineOf(record, TAIL_LINE_MAX_CHARS))
    .filter((line): line is string => line !== null);
  const rawSummaryLines = mergedRecords
    .map((record) => stepLineOf(record, FALLBACK_TRANSCRIPT_LINE_MAX_CHARS))
    .filter((line): line is string => line !== null);
  const stepBudget = isNonRateLimitResume
    ? NON_RATE_LIMIT_STEPS_MAX_CHARS
    : (HANDOFF_SECTION_BUDGETS[1]?.max ?? 8_000);
  const stepLines = extractFallbackTranscript({
    lines: rawStepLines,
    maxChars: stepBudget,
    maxLineChars: TAIL_LINE_MAX_CHARS,
    collapseWhitespace: true,
    preserveGoalOnOverflow: false,
  }).lines;
  const summaryTail = extractFallbackTranscript({
    lines: rawSummaryLines,
    goal,
    maxChars: FALLBACK_TRANSCRIPT_MAX_CHARS,
    maxLineChars: FALLBACK_TRANSCRIPT_LINE_MAX_CHARS,
    collapseWhitespace: true,
    preserveGoalOnOverflow: true,
  }).text;
  let diffStat = '(diff unavailable: the worktree lives on the runner)';
  const localPath =
    metadata?.workspace?.repoKind === 'local' ? metadata.workspace.localPath : undefined;
  if (localPath !== undefined && existsSync(localPath)) {
    try {
      const out = execFileSync('git', ['diff', '--stat'], {
        cwd: localPath,
        encoding: 'utf8',
        timeout: 2_000,
      }).trim();
      if (out !== '') diffStat = out;
    } catch {}
  }
  let rateLimitLine = '';
  if (!isNonRateLimitResume) {
    const latestEpoch = records.reduce(
      (max, rec) => Math.max(rec.runEpoch, max),
      Number.NEGATIVE_INFINITY,
    );
    const reversed = [...records].reverse();
    const lastError =
      reversed.find((record) => record.kind === 'error' && record.runEpoch === latestEpoch) ??
      reversed.find((record) => record.kind === 'error');
    rateLimitLine = clip(
      sanitizeFallbackTranscriptText(
        typeof lastError?.payload === 'object' && lastError.payload !== null
          ? `rate limited: ${String((lastError.payload as Record<string, unknown>).reason ?? '')}`
          : 'rate limited (error line unavailable)',
      ),
    );
  }
  return {
    goal,
    stepLines,
    summaryTail,
    diffStat,
    rateLimitLine,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function deterministicHandoffBrief(facts: HandoffFacts): string {
  const tailText =
    facts.stepLines.length > 0 ? facts.stepLines.join('\n') : '(no prior steps recorded)';
  if (facts.reason === 'account_changed' || facts.reason === 'followup_resume') {
    const goal = historyExcerpt(facts.goal, 1_800, 'goal clipped');
    const steps = historyExcerpt(tailText, 2_200, 'steps clipped');
    const diff = historyExcerpt(facts.diffStat, 250, 'diff clipped');
    return [
      'You are resuming an existing task in this exact workspace on a fresh session context.',
      '',
      `Task goal: ${goal}`,
      '',
      'Recent progress (append-only stream tail):',
      steps,
      '',
      'Workspace changes so far (`git diff --stat`):',
      diff,
      '',
      'Continue the task from here. Do not redo completed steps.',
    ]
      .join('\n')
      .slice(0, NON_RATE_LIMIT_BRIEF_MAX_CHARS);
  }
  const [goalBudget, stepsBudget, diffBudget, errorBudget] = fairSectionBudgets(
    HANDOFF_SECTION_BUDGETS,
    HANDOFF_BRIEF_MAX_CHARS - HANDOFF_BRIEF_SCAFFOLD_CHARS,
  );
  const goal = historyExcerpt(facts.goal, goalBudget ?? 0, 'goal clipped');
  const steps = historyExcerpt(tailText, stepsBudget ?? 0, 'steps clipped');
  const diff = historyExcerpt(facts.diffStat, diffBudget ?? 0, 'diff clipped');
  const errorLine = historyExcerpt(facts.rateLimitLine, errorBudget ?? 0, 'error clipped');
  return [
    'You are resuming an existing task in this exact workspace. The previous run was parked by provider rate limiting.',
    '',
    `Task goal: ${goal}`,
    '',
    'Recent progress (append-only stream tail):',
    steps,
    '',
    'Workspace changes so far (`git diff --stat`):',
    diff,
    '',
    `Why the previous run stopped: ${errorLine}`,
    '',
    'Continue the task from here. Do not redo completed steps; report any new rate limit honestly.',
  ]
    .join('\n')
    .slice(0, HANDOFF_BRIEF_MAX_CHARS);
}

/**
 * Computes the most recent turn's per-turn cache read/write tokens (deltas on
 * cumulative OAR `payload.tokens`, matching Coordinator `session-lifecycle.ts`)
 * alongside latest context occupancy and model. Used by Worker pre-TTL idle
 * compaction so TTL and warm-cache checks match Coordinator exactly.
 */
export function estimateLastTurnCacheUsage(
  store: Pick<OarStreamStore, 'readAll'>,
  sessionId: string,
): {
  readonly contextTokens: number | null;
  readonly contextWindow: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
  readonly model: string | null;
} {
  let contextTokens: number | null = null;
  let contextWindow: number | null = null;
  let model: string | null = null;
  let prevCr = 0;
  let prevCw = 0;
  let prevCw1h = 0;
  let lastTurn: { cacheRead: number | null; cacheWrite: number; cacheWrite1h: number } | null =
    null;

  const records = store.readAll(sessionId);
  for (const record of records) {
    const usage = extractRecordUsage(record);
    if (usage.contextTokens !== null && Number.isFinite(usage.contextTokens)) {
      contextTokens = usage.contextTokens;
      contextWindow =
        usage.contextWindow !== null && usage.contextWindow > 0 ? usage.contextWindow : null;
    }
    if (usage.model !== null) model = usage.model;

    const rawPayload =
      typeof record.payload === 'object' && record.payload !== null
        ? (record.payload as Record<string, unknown>)
        : null;
    const rawTokens =
      rawPayload !== null &&
      typeof rawPayload.tokens === 'object' &&
      rawPayload.tokens !== null &&
      !Array.isArray(rawPayload.tokens)
        ? (rawPayload.tokens as Record<string, unknown>)
        : null;
    if (rawTokens !== null) {
      const totCr = typeof rawTokens.cacheRead === 'number' ? rawTokens.cacheRead : 0;
      const totCw = typeof rawTokens.cacheWrite === 'number' ? rawTokens.cacheWrite : 0;
      const totCw1h = typeof rawTokens.cacheWrite1h === 'number' ? rawTokens.cacheWrite1h : 0;
      const deltaCr = totCr >= prevCr ? totCr - prevCr : totCr;
      const deltaCw = totCw >= prevCw ? totCw - prevCw : totCw;
      const deltaCw1h = totCw1h >= prevCw1h ? totCw1h - prevCw1h : totCw1h;
      prevCr = totCr;
      prevCw = totCw;
      prevCw1h = totCw1h;
      lastTurn = { cacheRead: deltaCr, cacheWrite: deltaCw, cacheWrite1h: deltaCw1h };
    } else if (usage.perCall !== null) {
      lastTurn = {
        cacheRead: usage.perCall.cacheRead ?? null,
        cacheWrite: usage.perCall.cacheWrite ?? 0,
        cacheWrite1h: 0,
      };
    }
  }

  return {
    contextTokens,
    contextWindow,
    cacheRead: lastTurn?.cacheRead ?? null,
    cacheWrite: lastTurn?.cacheWrite ?? 0,
    cacheWrite1h: lastTurn?.cacheWrite1h ?? 0,
    model,
  };
}
