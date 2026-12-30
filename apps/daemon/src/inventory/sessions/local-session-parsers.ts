import { basename } from 'node:path';

export type LocalSessionSource = 'claude' | 'codex' | 'gemini' | 'opencode' | 'antigravity';

export interface ParsedLocalSession {
  readonly source: LocalSessionSource;
  readonly sessionId: string;
  readonly title: string;
  readonly projectCwd: string;
  readonly updatedAt: number;
  readonly summaryExcerpt: string;
  readonly searchableText: string;
}

const MAX_TITLE_CHARS = 120;
const MAX_EXCERPT_CHARS = 240;
const MAX_TEXT_CHARS = 24_000;
const MAX_PART_CHARS = 2_000;
const NOISE_TYPES: Readonly<Record<string, true>> = Object.freeze({
  tool_use: true,
  tool_result: true,
  function_call: true,
  function_call_output: true,
  custom_tool_call: true,
  custom_tool_call_output: true,
  reasoning: true,
  thinking: true,
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseTimestamp(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return fallbackMs;
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function extractContentText(value: unknown): string {
  if (typeof value === 'string') return clipText(value, MAX_PART_CHARS);
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const cleaned = clipText(item, MAX_PART_CHARS);
      if (cleaned !== '') parts.push(cleaned);
      continue;
    }
    const obj = asRecord(item);
    if (obj === null) continue;
    const itemType = asString(obj.type).toLowerCase();
    if (Object.hasOwn(NOISE_TYPES, itemType)) continue;
    const text = asString(obj.text) || asString(obj.output_text) || asString(obj.input_text);
    if (text !== '') parts.push(clipText(text, MAX_PART_CHARS));
  }
  return parts.join('\n').trim();
}

function parseJsonLines(raw: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = asRecord(parsed);
      if (obj !== null) rows.push(obj);
    } catch {}
  }
  return rows;
}

export function buildParsedSession(
  source: LocalSessionSource,
  filePath: string,
  fallbackMtimeMs: number,
  state: {
    sessionId: string;
    cwd: string;
    updatedAt: number;
    firstUserText: string;
    turns: string[];
  },
): ParsedLocalSession | null {
  const combined = state.turns.join('\n').trim();
  if (combined === '') return null;
  const sessionId =
    state.sessionId !== ''
      ? state.sessionId
      : basename(filePath).replace(/\.(jsonl\.zst|jsonl|json|db)$/i, '');
  const titleSource =
    state.firstUserText !== '' ? state.firstUserText : (state.turns[0] ?? sessionId);
  const excerptSource =
    state.turns.length > 1 ? (state.turns[state.turns.length - 1] ?? combined) : combined;
  return {
    source,
    sessionId,
    title: clipText(titleSource, MAX_TITLE_CHARS),
    projectCwd: state.cwd,
    updatedAt: state.updatedAt > 0 ? state.updatedAt : Math.round(fallbackMtimeMs),
    summaryExcerpt: clipText(excerptSource, MAX_EXCERPT_CHARS),
    searchableText: clipText(combined, MAX_TEXT_CHARS),
  };
}

function pushTurn(
  state: { firstUserText: string; turns: string[] },
  role: string,
  text: string,
): void {
  if (text === '') return;
  if (role === 'user' && state.firstUserText === '') state.firstUserText = text;
  if (state.turns.join('\n').length < MAX_TEXT_CHARS) state.turns.push(text);
}

export function parseClaudeSession(
  raw: string,
  filePath: string,
  fallbackMtimeMs: number,
): ParsedLocalSession | null {
  const state = { sessionId: '', cwd: '', updatedAt: 0, firstUserText: '', turns: [] as string[] };
  for (const row of parseJsonLines(raw)) {
    if (state.sessionId === '')
      state.sessionId = asString(row.sessionId) || asString(row.session_id);
    if (state.cwd === '') state.cwd = asString(row.cwd);
    const ts = parseTimestamp(row.timestamp, 0);
    if (ts > state.updatedAt) state.updatedAt = ts;
    const rowType = asString(row.type).toLowerCase();
    if (rowType !== 'user' && rowType !== 'assistant') continue;
    const message = asRecord(row.message);
    if (message === null) continue;
    const text = extractContentText(message.content);
    pushTurn(state, rowType, text);
  }
  return buildParsedSession('claude', filePath, fallbackMtimeMs, state);
}

export function parseCodexSession(
  raw: string,
  filePath: string,
  fallbackMtimeMs: number,
): ParsedLocalSession | null {
  const state = { sessionId: '', cwd: '', updatedAt: 0, firstUserText: '', turns: [] as string[] };
  for (const row of parseJsonLines(raw)) {
    const ts = parseTimestamp(row.timestamp, 0);
    if (ts > state.updatedAt) state.updatedAt = ts;
    const rowType = asString(row.type).toLowerCase();
    const payload = asRecord(row.payload);
    if (rowType === 'session_meta' && payload !== null) {
      if (state.sessionId === '') state.sessionId = asString(payload.id);
      if (state.cwd === '') state.cwd = asString(payload.cwd);
      continue;
    }
    if (rowType === 'event_msg' && payload !== null) {
      const eventType = asString(payload.type).toLowerCase();
      if (eventType === 'user_message') {
        pushTurn(state, 'user', extractContentText(payload.message ?? payload.text));
      } else if (eventType === 'agent_message') {
        pushTurn(state, 'assistant', extractContentText(payload.message ?? payload.text));
      }
      continue;
    }
    if (rowType === 'response_item' && payload !== null) {
      const payloadType = asString(payload.type).toLowerCase();
      if (payloadType !== 'message') continue;
      const role = asString(payload.role).toLowerCase();
      if (role !== 'user' && role !== 'assistant') continue;
      pushTurn(state, role, extractContentText(payload.content));
    }
  }
  return buildParsedSession('codex', filePath, fallbackMtimeMs, state);
}

function visitGeminiRow(
  row: Record<string, unknown>,
  state: {
    sessionId: string;
    cwd: string;
    updatedAt: number;
    firstUserText: string;
    turns: string[];
  },
): void {
  if (state.sessionId === '') state.sessionId = asString(row.sessionId) || asString(row.id);
  if (state.cwd === '') state.cwd = asString(row.cwd) || asString(row.projectCwd);
  const ts = parseTimestamp(row.updatedAt ?? row.timestamp ?? row.lastUpdated, 0);
  if (ts > state.updatedAt) state.updatedAt = ts;
  const role = asString(row.role ?? row.type).toLowerCase();
  const text =
    extractContentText(row.content) ||
    extractContentText(row.parts) ||
    extractContentText(row.text) ||
    extractContentText(row.message);
  if (
    text !== '' &&
    (role === 'user' || role === 'model' || role === 'assistant' || role === 'gemini')
  ) {
    pushTurn(state, role === 'user' ? 'user' : 'assistant', text);
  }
}

export function parseGeminiSession(
  raw: string,
  filePath: string,
  fallbackMtimeMs: number,
): ParsedLocalSession | null {
  const state = { sessionId: '', cwd: '', updatedAt: 0, firstUserText: '', turns: [] as string[] };
  if (filePath.toLowerCase().endsWith('.jsonl')) {
    for (const row of parseJsonLines(raw)) {
      visitGeminiRow(row, state);
    }
    return buildParsedSession('gemini', filePath, fallbackMtimeMs, state);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const obj = asRecord(item);
      if (obj !== null) visitGeminiRow(obj, state);
    }
    return buildParsedSession('gemini', filePath, fallbackMtimeMs, state);
  }
  const doc = asRecord(parsed);
  if (doc === null) return null;
  state.sessionId = asString(doc.sessionId) || asString(doc.id);
  state.cwd = asString(doc.cwd) || asString(doc.projectCwd);
  state.updatedAt = parseTimestamp(doc.updatedAt ?? doc.lastUpdated ?? doc.timestamp, 0);
  const list =
    (Array.isArray(doc.messages) ? doc.messages : null) ??
    (Array.isArray(doc.turns) ? doc.turns : null) ??
    (Array.isArray(doc.contents) ? doc.contents : null);
  if (list !== null) {
    for (const item of list) {
      const obj = asRecord(item);
      if (obj !== null) visitGeminiRow(obj, state);
    }
  } else {
    visitGeminiRow(doc, state);
  }
  return buildParsedSession('gemini', filePath, fallbackMtimeMs, state);
}

export function parseLocalSessionFile(
  source: LocalSessionSource,
  raw: string,
  filePath: string,
  fallbackMtimeMs: number,
): ParsedLocalSession | null {
  if (source === 'claude') return parseClaudeSession(raw, filePath, fallbackMtimeMs);
  if (source === 'codex') return parseCodexSession(raw, filePath, fallbackMtimeMs);
  return parseGeminiSession(raw, filePath, fallbackMtimeMs);
}
