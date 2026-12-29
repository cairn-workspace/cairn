import { redactSecrets, type StreamRecord } from '@cairn/shared';

export interface BtwHistoryTurn {
  readonly question: string;
  readonly answer: string;
}

export type BtwDeltaCallback = (delta: string) => void;

export interface BtwContextWindow {
  readonly maxTurns: number;
  readonly maxChars: number;
  readonly totalTurns: number;
}

export interface TranscriptSnapshot {
  readonly text: string;
  readonly truncated: boolean;
  readonly window: BtwContextWindow;
}

export const MAX_TRANSCRIPT_TURNS = 24;
export const MAX_TRANSCRIPT_CHARS = 24_000;
export const MAX_BTW_HISTORY_TURNS = 12;

function payloadText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(payloadText).join('');
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['text', 'content', 'message']) {
      const text = payloadText(record[key]);
      if (text !== '') return text;
    }
  }
  return '';
}

function sanitizeTranscriptChunk(raw: unknown): string {
  const text = payloadText(raw).trim();
  if (text === '') return '';
  return String(redactSecrets(text).value ?? '').trim();
}

export function sanitizeBtwHistory(history?: readonly BtwHistoryTurn[]): readonly BtwHistoryTurn[] {
  if (!history || history.length === 0) return [];
  const cleaned: BtwHistoryTurn[] = [];
  for (const item of history.slice(-MAX_BTW_HISTORY_TURNS)) {
    const question = sanitizeTranscriptChunk(item.question);
    const answer = sanitizeTranscriptChunk(item.answer);
    if (question === '' || answer === '') continue;
    cleaned.push({ question, answer });
  }
  return cleaned;
}

export function formatHistoryBlock(history: readonly BtwHistoryTurn[]): string {
  if (history.length === 0) return '';
  return history.map((item) => `User: ${item.question}\nAssistant: ${item.answer}`).join('\n');
}

export function formatNativeQuestionWithHistory(
  question: string,
  history: readonly BtwHistoryTurn[],
): string {
  if (history.length === 0) return question;
  return `[Prior side-chat Q&A]\n${formatHistoryBlock(history)}\n\nFollow-up question:\n${question}`;
}

export function formatIsolatedPrompt(
  transcript: string,
  history: readonly BtwHistoryTurn[],
  question: string,
): string {
  const sections: string[] = [];
  if (transcript.trim() !== '') {
    sections.push(`Conversation snapshot (read-only):\n${transcript}`);
  }
  if (history.length > 0) {
    sections.push(`Prior side-chat Q&A:\n${formatHistoryBlock(history)}`);
  }
  sections.push(`Side question:\n${question}`);
  return sections.join('\n\n');
}

export function formatTranscriptSnapshot(
  entries: ReadonlyArray<{ role: string; text: string }>,
): TranscriptSnapshot {
  const totalTurns = entries.length;
  const recent = entries.slice(-MAX_TRANSCRIPT_TURNS);
  const lines: string[] = [];
  let budget = MAX_TRANSCRIPT_CHARS;
  let clippedByBudget = false;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const entry = recent[i];
    if (!entry) continue;
    const line = `${entry.role}: ${entry.text}`;
    if (line.length > budget) {
      clippedByBudget = true;
      if (lines.length === 0) {
        lines.unshift(line.slice(0, Math.max(0, budget)));
      }
      break;
    }
    lines.unshift(line);
    budget -= line.length + 1;
  }
  return {
    text: lines.join('\n'),
    truncated: totalTurns > MAX_TRANSCRIPT_TURNS || clippedByBudget,
    window: {
      maxTurns: MAX_TRANSCRIPT_TURNS,
      maxChars: MAX_TRANSCRIPT_CHARS,
      totalTurns,
    },
  };
}

export function transcriptSnapshotFromOarRecords(
  records: readonly StreamRecord[],
): TranscriptSnapshot {
  const entries: Array<{ role: string; text: string }> = [];
  for (const record of records) {
    if (record.kind !== 'user' && record.kind !== 'assistant') continue;
    const text = sanitizeTranscriptChunk(record.payload);
    if (text === '') continue;
    entries.push({ role: record.kind === 'user' ? 'User' : 'Assistant', text });
  }
  return formatTranscriptSnapshot(entries);
}

export function transcriptSnapshotFromMessageRows(
  rows: ReadonlyArray<{ role: string; content: unknown }>,
  header?: string,
): TranscriptSnapshot {
  const entries: Array<{ role: string; text: string }> = [];
  if (header && header.trim() !== '') {
    entries.push({ role: 'Task', text: String(redactSecrets(header.trim()).value ?? '') });
  }
  for (const row of rows) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const text = sanitizeTranscriptChunk(row.content);
    if (text === '') continue;
    entries.push({ role: row.role === 'user' ? 'User' : 'Assistant', text });
  }
  return formatTranscriptSnapshot(entries);
}

export function emitAnswerChunks(answer: string, onDelta?: BtwDeltaCallback): void {
  if (!onDelta || answer === '') return;
  const chunkSize = 64;
  for (let i = 0; i < answer.length; i += chunkSize) {
    onDelta(answer.slice(i, i + chunkSize));
  }
}
