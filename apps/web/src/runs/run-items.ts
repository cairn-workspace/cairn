import {
  devinSweVariant,
  ownerWordsOfWorkerPrompt,
  parseModelKey,
  RUN_PROBLEM_STATUSES,
  type RunListRow,
  type RunTrace,
  type RunTraceItem,
  type RunUsage,
} from '@cairn/shared';
import { modelNameFor } from '../components/model-name.js';
import { dateTimeFormat } from '../lib/date-format.js';

export function modelLabel(raw: string): string {
  const { provider, modelId } = parseModelKey(raw);
  return (provider === null || provider === 'devin') && devinSweVariant(modelId) !== null
    ? modelNameFor({ modelId })
    : raw;
}

export function oneLine(value: unknown): string {
  return fullText(value).replace(/\s+/g, ' ').trim();
}

export function fullText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((part) => typeof part?.text === 'string'))
    return value.map((part) => part.text as string).join('\n');
  return JSON.stringify(value, null, 2);
}

export type TraceScope =
  | { kind: 'coordinator'; threadId: string | null }
  | { kind: 'task'; todoId: string };
export function toolTarget(name: string, args: unknown): string {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return name;
  const fields = args as Record<string, unknown>;
  const hint = ['command', 'path', 'query', 'url', 'pattern', 'file_path', 'title', 'message']
    .map((key) => fields[key])
    .find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return hint === undefined ? name : `${name} ${oneLine(hint).slice(0, 60)}`;
}

export function durationText(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)} ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(safe / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    if (minutes > 0) return `${hours}h ${minutes}m`;
    return `${hours}h`;
  }
  if (seconds > 0) return `${minutes}m ${seconds}s`;
  return `${minutes}m`;
}

export type TriggerFilter = 'all' | 'sent' | 'wake';

export function isProblemItem(item: RunTraceItem): boolean {
  return item.kind === 'error' || item.kind === 'stopped' || (item.kind === 'tool' && item.isError);
}

export function isWaitTool(item: RunTraceItem): boolean {
  return item.kind === 'tool' && /(^|_)ask_user$/.test(item.name);
}

export function promptDisplayText(text: string): string {
  return ownerWordsOfWorkerPrompt(text.replace(/^\[wake:\w+\][^\n]*\n?/, ''));
}

function notifiedMessage(item: RunTraceItem): string | null {
  if (item.kind !== 'tool' || item.name !== 'notify_user') return null;
  const args = item.arguments;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const message = (args as Record<string, unknown>).message;
  return typeof message === 'string' && message.trim() !== '' ? message.trim() : null;
}

export function ledgerItems(trace: RunTrace): RunTraceItem[] {
  const items = [...trace.items].sort((a, b) => a.at - b.at);
  const notified = new Set(items.map(notifiedMessage).filter((m): m is string => m !== null));
  return items.filter(
    (item) => !((item.kind === 'reply' || item.kind === 'note') && notified.has(item.text.trim())),
  );
}

export function defaultItem(items: readonly RunTraceItem[]): RunTraceItem | undefined {
  return (
    items.find(isProblemItem) ??
    items.find((item) => notifiedMessage(item) !== null) ??
    items.findLast((item) => item.kind === 'reply') ??
    items[0]
  );
}

export type TraceLane = 'input' | 'model' | 'tool';

export interface TraceSpan {
  id: string;
  lane: TraceLane;
  start: number;
  end: number;
}

export function spanOf(item: RunTraceItem): TraceSpan {
  const lane: TraceLane =
    item.kind === 'tool'
      ? 'tool'
      : item.kind === 'user' || item.kind === 'prompt' || item.kind === 'wake'
        ? 'input'
        : 'model';
  if (item.kind === 'tool')
    return { id: item.id, lane, start: item.at, end: Math.max(item.at, item.endedAt ?? item.at) };
  if (item.kind === 'model') {
    const start = item.startedAt ?? item.at;
    return { id: item.id, lane, start, end: Math.max(start, item.endedAt ?? start) };
  }
  return { id: item.id, lane, start: item.at, end: item.at };
}

export function placeSpans(
  items: readonly RunTraceItem[],
  actual: boolean,
): { span: TraceSpan; left: number; width: number }[] {
  const spans = items.map(spanOf);
  if (!actual)
    return spans.map((span, index) => ({
      span,
      left: index / spans.length,
      width: span.end > span.start ? 1 / spans.length : 0,
    }));
  const t0 = Math.min(...spans.map((span) => span.start));
  const t1 = Math.max(...spans.map((span) => span.end));
  const total = Math.max(1, t1 - t0);
  return spans.map((span) => ({
    span,
    left: (span.start - t0) / total,
    width: (span.end - span.start) / total,
  }));
}

export function traceWindow(items: readonly RunTraceItem[]): number {
  const spans = items.map(spanOf);
  if (spans.length === 0) return 0;
  return Math.max(...spans.map((span) => span.end)) - Math.min(...spans.map((span) => span.start));
}

export interface TraceStats {
  steps: number;
  tools: number;
  modelMs: number;
  toolMs: number;
  tokensPerSecond: number | null;
  tokens: number;
  cacheHit: number | null;
  usage: RunUsage;
}

export function traceStats(trace: RunTrace, items: readonly RunTraceItem[]): TraceStats {
  let modelMs = 0;
  let toolMs = 0;
  let timedOutput = 0;
  let timedMs = 0;
  for (const item of items) {
    const span = spanOf(item);
    if (item.kind === 'tool') toolMs += span.end - span.start;
    if (item.kind === 'model') {
      modelMs += span.end - span.start;
      if (item.usage !== null && span.end > span.start) {
        timedOutput += item.usage.output;
        timedMs += span.end - span.start;
      }
    }
  }
  const { usage } = trace;
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    steps: items.length,
    tools: items.filter((item) => item.kind === 'tool').length,
    modelMs,
    toolMs,
    tokensPerSecond: timedMs > 0 ? Math.round(timedOutput / (timedMs / 1000)) : null,
    tokens: prompt + usage.output,
    cacheHit: prompt > 0 ? Math.round((usage.cacheRead / prompt) * 100) : null,
    usage,
  };
}

export function stepTimeText(at: number, locale: string): string {
  const clock = dateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(at);
  return `${clock}.${String(Math.floor(at % 1000)).padStart(3, '0')}`;
}

export function formatRunHeader(at: number, locale: string): string {
  return dateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: locale === 'zh' ? 'numeric' : 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(at);
}

export function formatRunTime(at: number, locale: string, now = Date.now()): string {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return dateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    ...(sameDay ? {} : { month: locale === 'zh' ? 'numeric' : 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(at);
}

export function selectLedgerRuns(
  rows: readonly RunListRow[],
  scope: TraceScope,
  trigger: TriggerFilter,
  problems: boolean,
  search: string,
): RunListRow[] {
  const needle = search.trim().toLocaleLowerCase();
  return rows
    .filter(
      (row) =>
        (scope.kind === 'coordinator'
          ? scope.threadId !== null && row.kind === 'coordinator' && row.threadId === scope.threadId
          : row.kind === 'task') &&
        (trigger === 'all' || (trigger === 'wake' ? row.woke : !row.woke)) &&
        (!problems || RUN_PROBLEM_STATUSES.includes(row.status)) &&
        (!needle || row.firstLine.toLocaleLowerCase().includes(needle)),
    )
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}
export function scopedRunId(
  rows: readonly RunListRow[],
  scope: TraceScope,
  id: string | null,
): string | null {
  return id !== null && selectLedgerRuns(rows, scope, 'all', false, '').some((row) => row.id === id)
    ? id
    : null;
}

export type GroupedRunEntry =
  | { kind: 'run'; row: RunListRow }
  | { kind: 'wake-group'; id: string; rows: RunListRow[]; startAt: number; endAt: number };

export function groupQuietWakeRuns(
  rows: readonly RunListRow[],
  pinnedRunId: string | null,
): GroupedRunEntry[] {
  const out: GroupedRunEntry[] = [];
  let batch: RunListRow[] = [];
  const flush = () => {
    if (batch.length >= 2) {
      const first = batch[0];
      const last = batch.at(-1);
      if (first !== undefined && last !== undefined) {
        out.push({
          kind: 'wake-group',
          id: `wake-group-${first.id}`,
          rows: [...batch],
          startAt: Math.min(first.at, last.at),
          endAt: Math.max(first.at, last.at),
        });
      }
    } else {
      for (const row of batch) out.push({ kind: 'run', row });
    }
    batch = [];
  };
  for (const row of rows) {
    const collapsible =
      row.woke && row.quiet === true && row.status === 'done' && row.id !== pinnedRunId;
    if (collapsible) {
      batch.push(row);
    } else {
      flush();
      out.push({ kind: 'run', row });
    }
  }
  flush();
  return out;
}
