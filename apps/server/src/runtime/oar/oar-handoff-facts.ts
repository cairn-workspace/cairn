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
  reason: HandoffResumeReason;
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

function toolCallIdOf(entry: Record<string, unknown>): string | null {
  for (const key of ['callId', 'call_id', 'toolCallId', 'id']) {
    const val = entry[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return null;
}

/** A tool's input; some runtimes record it as JSON text. */
function toolInputOf(entry: Record<string, unknown>): Record<string, unknown> | null {
  let input = entry.input;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

function toolHintOf(
  entry: Record<string, unknown>,
  inputObj: Record<string, unknown> | null,
): string {
  for (const key of ['summary', 'title']) {
    const val = entry[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  if (inputObj !== null) {
    for (const key of ['toolSummary', 'Path', 'path', 'CommandLine', 'command', 'query']) {
      const val = inputObj[key];
      if (typeof val === 'string' && val.trim() !== '') return val.trim();
    }
  }
  return '';
}

function coalesceHandoffRecords(records: readonly StreamRecord[]): StreamRecord[] {
  const merged: StreamRecord[] = [];
  const toolIndexByCallId = new Map<string, number>();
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
    if (record.kind === 'tool' && typeof record.payload === 'object' && record.payload !== null) {
      const entry = record.payload as Record<string, unknown>;
      const callId = toolCallIdOf(entry);
      const inputObj = toolInputOf(entry);
      const rawName =
        typeof entry.tool === 'string' && entry.tool.trim() !== ''
          ? entry.tool.trim()
          : typeof entry.name === 'string' && entry.name.trim() !== ''
            ? entry.name.trim()
            : typeof entry.toolName === 'string' && entry.toolName.trim() !== ''
              ? entry.toolName.trim()
              : '';
      const hint = toolHintOf(entry, inputObj);
      const resultStatus =
        entry.result === 'ok' || entry.result === 'failed'
          ? entry.result
          : entry.stage === 'ended' &&
              typeof entry.status === 'string' &&
              entry.status.trim() !== ''
            ? entry.status.trim()
            : '';
      if (callId !== null) {
        const key = `${record.runEpoch}:${callId}`;
        const existingIdx = toolIndexByCallId.get(key);
        if (existingIdx !== undefined) {
          const existing = merged[existingIdx];
          if (
            existing !== undefined &&
            typeof existing.payload === 'object' &&
            existing.payload !== null
          ) {
            const prevEntry = existing.payload as Record<string, unknown>;
            merged[existingIdx] = {
              ...existing,
              payload: {
                ...prevEntry,
                ...(rawName !== '' ? { tool: rawName } : {}),
                ...(hint !== '' &&
                !(typeof prevEntry.summary === 'string' && prevEntry.summary.trim() !== '')
                  ? { summary: hint }
                  : {}),
                ...(resultStatus !== '' ? { result: resultStatus } : {}),
              },
            };
            continue;
          }
        }
        toolIndexByCallId.set(key, merged.length);
        merged.push({
          ...record,
          payload: {
            ...entry,
            ...(rawName !== '' ? { tool: rawName } : {}),
            ...(hint !== '' ? { summary: hint } : {}),
            ...(resultStatus !== '' ? { result: resultStatus } : {}),
          },
        });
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
      const inputObj = toolInputOf(entry);
      const rawName =
        typeof entry.tool === 'string' && entry.tool.trim() !== ''
          ? entry.tool.trim()
          : typeof entry.name === 'string' && entry.name.trim() !== ''
            ? entry.name.trim()
            : typeof entry.toolName === 'string' && entry.toolName.trim() !== ''
              ? entry.toolName.trim()
              : '';
      const hint = toolHintOf(entry, inputObj);
      const outcome =
        entry.result === 'ok' || entry.result === 'failed'
          ? entry.result
          : typeof entry.result === 'string' && entry.result.trim() !== ''
            ? entry.result.trim()
            : '';
      if (rawName === '' || rawName === 'tool') {
        if (hint === '') return null;
      }
      const name = rawName !== '' ? rawName : 'tool';
      const detail = hint !== '' ? `: ${hint}` : '';
      const suffix = outcome !== '' ? ` (${outcome})` : '';
      return clip(`tool ${name}${detail}${suffix}`, maxChars);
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
    reason: HandoffResumeReason;
  },
): Promise<HandoffFacts> {
  const metadata = deps.store.readSessionMetadata(input.sessionId);
  const records = deps.store.readAll(input.sessionId);
  const firstUser = records.find((record) => record.kind === 'user');
  const linkedTodoRow = input.linkedTodoRow;
  const reason = input.reason;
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
  const mergedRecords = coalesceHandoffRecords(records);
  const rawStepLines = mergedRecords
    .map((record) => stepLineOf(record, TAIL_LINE_MAX_CHARS))
    .filter((line): line is string => line !== null);
  const rawSummaryLines = mergedRecords
    .map((record) => stepLineOf(record, FALLBACK_TRANSCRIPT_LINE_MAX_CHARS))
    .filter((line): line is string => line !== null);
  const stepBudget = HANDOFF_SECTION_BUDGETS[1]?.max ?? 8_000;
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
  let diffStat = DIFF_NOT_READ;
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
  if (reason === 'rate_limited') {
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
    reason,
  };
}

function handoffFramingFor(reason: HandoffResumeReason): {
  readonly intro: string;
  readonly outro: string;
  readonly includeStopReason: boolean;
} {
  switch (reason) {
    case 'rate_limited':
      return {
        intro:
          'You are resuming an existing task in this exact workspace. The previous run was parked by provider rate limiting.',
        outro:
          'Continue the task from here. Do not redo completed steps; report any new rate limit honestly.',
        includeStopReason: true,
      };
    case 'account_changed':
      return {
        intro:
          'You are resuming an existing task in this exact workspace after switching accounts onto a fresh session context.',
        outro: 'Continue the task from here. Do not redo completed steps.',
        includeStopReason: false,
      };
    case 'followup_resume':
      return {
        intro:
          'You are resuming an existing task in this exact workspace on a fresh session context.',
        outro: 'Continue the task from here. Do not redo completed steps.',
        includeStopReason: false,
      };
    case 'compaction':
      return {
        intro:
          'You are resuming an existing task in this exact workspace after context compaction onto a fresh session context.',
        outro: 'Continue the task from here. Do not redo completed steps.',
        includeStopReason: false,
      };
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

/** The changes are on the runner, so the next run reads them itself. */
export const DIFF_NOT_READ =
  '(not read: run `git status` and `git diff --stat` in the workspace before anything else)';

export function deterministicHandoffBrief(facts: HandoffFacts): string {
  const framing = handoffFramingFor(facts.reason);
  const [goalBudget, stepsBudget, diffBudget, errorBudget] = fairSectionBudgets(
    HANDOFF_SECTION_BUDGETS,
    HANDOFF_BRIEF_MAX_CHARS - HANDOFF_BRIEF_SCAFFOLD_CHARS,
  );
  const tailText =
    facts.stepLines.length > 0 ? facts.stepLines.join('\n') : '(no prior steps recorded)';
  const goal = historyExcerpt(facts.goal, goalBudget ?? 0, 'goal clipped');
  const steps = historyExcerpt(tailText, stepsBudget ?? 0, 'steps clipped');
  const diff = historyExcerpt(facts.diffStat, diffBudget ?? 0, 'diff clipped');
  const lines = [
    framing.intro,
    '',
    `Task goal: ${goal}`,
    '',
    'Recent progress (append-only stream tail):',
    steps,
    '',
    'Workspace changes so far (`git diff --stat`):',
    diff,
  ];
  if (framing.includeStopReason) {
    const errorLine = historyExcerpt(facts.rateLimitLine, errorBudget ?? 0, 'error clipped');
    lines.push('', `Why the previous run stopped: ${errorLine}`);
  }
  lines.push('', framing.outro);
  return lines.join('\n').slice(0, HANDOFF_BRIEF_MAX_CHARS);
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
