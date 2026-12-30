import { randomBytes } from 'node:crypto';
import { JMESPathError, search as jmespathSearch } from '@aws-lambda-powertools/jmespath';
import { TOOL_NAMES } from '@cairn/shared';

export const DEFAULT_MAX_RESULT_BYTES = 8 * 1024;
export const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SAMPLE_MAX_BYTES = 2 * 1024;
export const QUERY_RESULT_TOOL_NAME = TOOL_NAMES.queryResult;

export interface McpResultGateOptions {
  /** Maximum UTF-8 byte size for inline `tools/call` text responses (default 8192). */
  readonly maxResultBytes?: number;
  /** Maximum total UTF-8 byte size retained in the per-session LRU cache (default 64MB). */
  readonly maxCacheBytes?: number;
  /** Maximum UTF-8 byte size of the `sample` field in truncated previews (default 2048). */
  readonly maxSampleBytes?: number;
}

export interface StoredMcpResult {
  readonly resultId: string;
  readonly toolName: string;
  readonly text: string;
  readonly parsedJson: unknown;
  readonly format: 'json' | 'text';
  readonly bytes: number;
  readonly createdAt: number;
}

export interface GatedResultOutput {
  readonly gated: boolean;
  readonly text: string;
  readonly resultId?: string;
}

export interface QueryResultArgs {
  readonly resultId: string;
  readonly jmespath?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly contains?: string;
  readonly caseSensitive?: boolean;
  readonly offset?: number;
}

export class McpResultGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpResultGateError';
  }
}

export interface QueryResultToolDescriptor {
  readonly name: typeof QUERY_RESULT_TOOL_NAME;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: { readonly readOnlyHint: true };
  readonly alwaysLoad: true;
}

/**
 * Slices `text` to at most `maxBytes` UTF-8 bytes without splitting a multi-byte
 * codepoint or surrogate pair.
 */
export function utf8SliceByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function summarizePrimitiveOrCollection(value: unknown, depth: number, maxDepth: number): unknown {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  if (Array.isArray(value)) {
    if (depth >= maxDepth) return `array(${value.length})`;
    return {
      type: 'array',
      length: value.length,
      itemShape:
        value.length > 0 ? summarizePrimitiveOrCollection(value[0], depth + 1, maxDepth) : 'empty',
    };
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (depth >= maxDepth) return `object(${entries.length} keys)`;
  const maxKeys = 20;
  const shape: Record<string, unknown> = {};
  for (const [key, entryValue] of entries.slice(0, maxKeys)) {
    shape[key] = summarizePrimitiveOrCollection(entryValue, depth + 1, maxDepth);
  }
  if (entries.length > maxKeys) {
    shape['...'] = `+${entries.length - maxKeys} more keys`;
  }
  return shape;
}

/** Produces a 3-level JSON shape summary or `{ lineCount }` for plain text. */
export function summarizeResultShape(
  text: string,
  parsedJson: unknown,
  format: 'json' | 'text',
): unknown {
  if (format === 'json') {
    return summarizePrimitiveOrCollection(parsedJson, 0, 3);
  }
  return { lineCount: text === '' ? 0 : text.split(/\r?\n/).length };
}

function tryParseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false };
  const first = trimmed[0];
  if (
    first === undefined ||
    (first !== '{' && first !== '[' && first !== '"' && first !== '-' && !/[0-9tfn]/.test(first))
  ) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function formatQueryOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'null';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const JMESPATH_SLICE_RE = /^(.+)\[\s*-?\d*\s*:\s*-?\d*(?:\s*:\s*-?\d*)?\s*\]$/;
const JMESPATH_ROOT_KEY_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:$|\.|\[)/;
const QUERY_BREAKER_THRESHOLD = 3;

function buildTruncatedQueryEnvelope(
  resultId: string,
  maxResultBytes: number,
  totalBytes: number,
  baseOffset: number,
  sample: string,
): {
  readonly truncated: true;
  readonly resultId: string;
  readonly totalBytes: number;
  readonly offset: number;
  readonly nextOffset: number;
  readonly sample: string;
  readonly hint: string;
} {
  const nextOffset = baseOffset + sample.length;
  return {
    truncated: true,
    resultId,
    totalBytes,
    offset: baseOffset,
    nextOffset,
    sample,
    hint: `Query output exceeded ${maxResultBytes} bytes; call ${QUERY_RESULT_TOOL_NAME} with resultId "${resultId}" and offset ${nextOffset} (keeping the same jmespath/filters) to read the next chunk.`,
  };
}

function capQueryOutput(
  resultId: string,
  text: string,
  maxResultBytes: number,
  baseOffset = 0,
  totalFilteredBytes = Buffer.byteLength(text, 'utf8'),
): string {
  const remainingBytes = Buffer.byteLength(text, 'utf8');
  if (remainingBytes <= maxResultBytes) return text;
  const maxNextOffsetDigits = String(baseOffset + text.length).length;
  const skeleton = JSON.stringify({
    ...buildTruncatedQueryEnvelope(resultId, maxResultBytes, totalFilteredBytes, baseOffset, ''),
    nextOffset: Number('9'.repeat(maxNextOffsetDigits)),
  });
  const sampleByteBudget = Math.max(16, maxResultBytes - Buffer.byteLength(skeleton, 'utf8') - 24);
  let sample = utf8SliceByBytes(text, sampleByteBudget);
  let serialized = JSON.stringify(
    buildTruncatedQueryEnvelope(resultId, maxResultBytes, totalFilteredBytes, baseOffset, sample),
  );
  if (Buffer.byteLength(serialized, 'utf8') > maxResultBytes) {
    let lo = 0;
    let hi = sample.length;
    let best = '';
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      let safeMid = mid;
      if (safeMid > 0 && safeMid < sample.length) {
        const code = sample.charCodeAt(safeMid);
        const prev = sample.charCodeAt(safeMid - 1);
        if (prev >= 0xd800 && prev <= 0xdbff && code >= 0xdc00 && code <= 0xdfff) {
          safeMid -= 1;
        }
      }
      const candidate = sample.slice(0, safeMid);
      const attempt = JSON.stringify(
        buildTruncatedQueryEnvelope(
          resultId,
          maxResultBytes,
          totalFilteredBytes,
          baseOffset,
          candidate,
        ),
      );
      if (Buffer.byteLength(attempt, 'utf8') <= maxResultBytes) {
        best = candidate;
        serialized = attempt;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    sample = best;
    serialized = JSON.stringify(
      buildTruncatedQueryEnvelope(resultId, maxResultBytes, totalFilteredBytes, baseOffset, sample),
    );
  }
  return serialized;
}

function jmespathNullDiagnostic(
  resultId: string,
  expr: string,
  parsedJson: unknown,
): string | null {
  const trimmed = expr.trim();
  const sliceMatch = JMESPATH_SLICE_RE.exec(trimmed);
  if (sliceMatch?.[1] !== undefined) {
    const baseExpr = sliceMatch[1].trim();
    try {
      const baseVal = jmespathSearch(baseExpr, parsedJson as never);
      if (typeof baseVal === 'string') {
        return `jmespath "${trimmed}" evaluated to null because JMESPath [start:end] only slices arrays, not strings ("${baseExpr}" is a string of ${Buffer.byteLength(baseVal, 'utf8')} bytes). Call ${QUERY_RESULT_TOOL_NAME} with { resultId: "${resultId}", jmespath: ${JSON.stringify(baseExpr)}, offset: 0 } to read it in chunks.`;
      }
    } catch {
      return null;
    }
  }
  if (parsedJson !== null && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
    const keyMatch = JMESPATH_ROOT_KEY_RE.exec(trimmed);
    const rootKey = keyMatch?.[1];
    if (rootKey !== undefined && !Object.hasOwn(parsedJson, rootKey)) {
      const available = Object.keys(parsedJson as Record<string, unknown>).slice(0, 15);
      return `jmespath "${trimmed}" evaluated to null because key "${rootKey}" does not exist. Available top-level keys: ${available.join(', ')}.`;
    }
  }
  return null;
}

function suggestFieldRecipe(resultId: string, entry: StoredMcpResult): string {
  if (entry.format !== 'json') {
    return `{ resultId: "${resultId}", startLine: 1, offset: 0 }`;
  }
  if (
    entry.parsedJson !== null &&
    typeof entry.parsedJson === 'object' &&
    !Array.isArray(entry.parsedJson)
  ) {
    const firstKey = Object.keys(entry.parsedJson as Record<string, unknown>)[0];
    if (firstKey !== undefined) {
      return `{ resultId: "${resultId}", jmespath: ${JSON.stringify(firstKey)}, offset: 0 }`;
    }
  }
  return `{ resultId: "${resultId}", offset: 0 }`;
}

/**
 * Per-session 8KB MCP result gate backed by a byte-bounded LRU cache and
 * JMESPath / line-range `query_result` inspection.
 */
export class McpResultGate {
  readonly maxResultBytes: number;
  readonly maxCacheBytes: number;
  readonly maxSampleBytes: number;

  private readonly entries = new Map<string, StoredMcpResult>();
  private readonly queryState = new Map<
    string,
    { streak: number; lastKey: string | null; lastWasNull: boolean }
  >();
  private currentCacheBytes = 0;

  constructor(options: McpResultGateOptions = {}) {
    this.maxResultBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.maxSampleBytes = options.maxSampleBytes ?? DEFAULT_SAMPLE_MAX_BYTES;
  }

  get size(): number {
    return this.entries.size;
  }

  get cachedBytes(): number {
    return this.currentCacheBytes;
  }

  has(resultId: string): boolean {
    return this.entries.has(resultId);
  }

  get(resultId: string): StoredMcpResult | undefined {
    const existing = this.entries.get(resultId);
    if (existing === undefined) return undefined;
    // Refresh LRU recency by re-inserting at the tail.
    this.entries.delete(resultId);
    this.entries.set(resultId, existing);
    return existing;
  }

  /**
   * Gates a `tools/call` text output. Responses `<= maxResultBytes` pass through
   * unchanged; larger responses are stored in the LRU and replaced with a compact preview.
   */
  gate(toolName: string, text: string): GatedResultOutput {
    const totalBytes = Buffer.byteLength(text, 'utf8');
    if (totalBytes <= this.maxResultBytes) {
      return { gated: false, text };
    }

    const resultId = `res_${randomBytes(6).toString('hex')}`;
    const parsed = tryParseJson(text);
    const format: 'json' | 'text' = parsed.ok ? 'json' : 'text';
    const parsedJson = parsed.ok ? parsed.value : undefined;
    const shape = summarizeResultShape(text, parsedJson, format);
    const sample = utf8SliceByBytes(text, this.maxSampleBytes);

    const stored = this.store({
      resultId,
      toolName,
      text,
      parsedJson,
      format,
      bytes: totalBytes,
      createdAt: Date.now(),
    });

    if (!stored) {
      const envelope = {
        truncated: true,
        totalBytes,
        format,
        shape,
        sample,
        hint: `Result exceeded ${this.maxResultBytes} bytes (${totalBytes} bytes) and exceeded cache capacity (${this.maxCacheBytes} bytes maxCacheBytes), so it was truncated inline without a stored resultId.`,
      };
      return {
        gated: true,
        text: JSON.stringify(envelope),
      };
    }

    const envelope = {
      truncated: true,
      resultId,
      totalBytes,
      format,
      shape,
      sample,
      hint:
        format === 'json'
          ? `Result exceeded ${this.maxResultBytes} bytes (${totalBytes} bytes). Call ${QUERY_RESULT_TOOL_NAME} with resultId "${resultId}" and jmespath (or startLine/endLine/contains) to inspect.`
          : `Result exceeded ${this.maxResultBytes} bytes (${totalBytes} bytes). Call ${QUERY_RESULT_TOOL_NAME} with resultId "${resultId}" and startLine/endLine/contains to inspect.`,
    };
    return {
      gated: true,
      text: JSON.stringify(envelope),
      resultId,
    };
  }

  /** Queries a previously gated result by JMESPath or line/substring filters, capped at `maxResultBytes`. */
  query(args: QueryResultArgs): string {
    const resultId = args.resultId;
    if (typeof resultId !== 'string' || resultId.trim() === '') {
      throw new McpResultGateError(`${QUERY_RESULT_TOOL_NAME} requires a resultId`);
    }
    const entry = this.get(resultId);
    if (entry === undefined) {
      throw new McpResultGateError(`unknown or evicted resultId: ${resultId}`);
    }

    const state = this.queryState.get(resultId) ?? {
      streak: 0,
      lastKey: null,
      lastWasNull: false,
    };
    const progressKey = JSON.stringify([
      args.jmespath ?? '',
      args.startLine ?? null,
      args.endLine ?? null,
      args.contains ?? '',
      args.caseSensitive ?? false,
      args.offset ?? 0,
    ]);
    const tripBreaker = (cause: string): never => {
      const shapeSummary = JSON.stringify(
        summarizeResultShape(entry.text, entry.parsedJson, entry.format),
      );
      const recipe = suggestFieldRecipe(resultId, entry);
      throw new McpResultGateError(
        `[circuit_breaker] Stopped after ${state.streak} consecutive futile ${QUERY_RESULT_TOOL_NAME} calls on ${resultId} (${entry.format}, ${entry.bytes} bytes, shape: ${shapeSummary}). Last issue: ${cause}. Try ${recipe} or move on without repeating the failing query.`,
      );
    };
    const recordFailure = (message: string): never => {
      state.streak += 1;
      state.lastWasNull = true;
      state.lastKey = progressKey;
      this.queryState.set(resultId, state);
      if (state.streak >= QUERY_BREAKER_THRESHOLD) {
        tripBreaker(message);
      }
      throw new McpResultGateError(message);
    };

    let targetText = entry.text;
    if (args.jmespath !== undefined && args.jmespath.trim() !== '') {
      if (entry.format !== 'json') {
        recordFailure(
          `result ${resultId} is text, not JSON; use startLine/endLine/contains instead of jmespath`,
        );
      }
      let queried: unknown;
      try {
        queried = jmespathSearch(args.jmespath, entry.parsedJson as never);
      } catch (error) {
        const message =
          error instanceof JMESPathError || error instanceof Error ? error.message : String(error);
        recordFailure(`invalid jmespath expression: ${message}`);
      }
      if (queried === null || queried === undefined) {
        const diagnostic = jmespathNullDiagnostic(resultId, args.jmespath, entry.parsedJson);
        if (diagnostic !== null) {
          recordFailure(diagnostic);
        }
      }
      targetText = formatQueryOutput(queried);
    }

    let filteredText = targetText;
    if (
      args.startLine !== undefined ||
      args.endLine !== undefined ||
      (args.contains !== undefined && args.contains !== '')
    ) {
      let lines = targetText.split(/\r?\n/);
      if (args.startLine !== undefined || args.endLine !== undefined) {
        const start = Math.max(1, Math.floor(args.startLine ?? 1));
        const end = Math.max(start, Math.floor(args.endLine ?? lines.length));
        lines = lines.slice(start - 1, end);
      }
      if (args.contains !== undefined && args.contains !== '') {
        const needle = args.caseSensitive === true ? args.contains : args.contains.toLowerCase();
        lines = lines.filter((line) => {
          const haystack = args.caseSensitive === true ? line : line.toLowerCase();
          return haystack.includes(needle);
        });
      }
      filteredText = lines.join('\n');
    }

    const rawOffset = args.offset !== undefined ? Math.max(0, Math.floor(args.offset)) : 0;
    let safeOffset = Math.min(rawOffset, filteredText.length);
    if (safeOffset > 0 && safeOffset < filteredText.length) {
      const code = filteredText.charCodeAt(safeOffset);
      const prev = filteredText.charCodeAt(safeOffset - 1);
      if (prev >= 0xd800 && prev <= 0xdbff && code >= 0xdc00 && code <= 0xdfff) {
        safeOffset -= 1;
      }
    }
    const remainingText = safeOffset >= filteredText.length ? '' : filteredText.slice(safeOffset);
    const totalFilteredBytes = Buffer.byteLength(filteredText, 'utf8');
    const output = capQueryOutput(
      resultId,
      remainingText,
      this.maxResultBytes,
      safeOffset,
      totalFilteredBytes,
    );

    const isNullOutput = output === 'null';
    if (progressKey === state.lastKey) {
      state.streak += 1;
    } else if (isNullOutput && state.lastWasNull) {
      state.streak += 1;
    } else if (isNullOutput) {
      state.streak = 1;
    } else {
      state.streak = 0;
    }
    state.lastKey = progressKey;
    state.lastWasNull = isNullOutput;
    this.queryState.set(resultId, state);
    if (state.streak >= QUERY_BREAKER_THRESHOLD) {
      tripBreaker(isNullOutput ? 'query evaluated to null' : 'repeated identical query parameters');
    }
    return output;
  }

  private store(entry: StoredMcpResult): boolean {
    if (entry.bytes > this.maxCacheBytes) {
      return false;
    }
    const existing = this.entries.get(entry.resultId);
    if (existing !== undefined) {
      this.currentCacheBytes -= existing.bytes;
      this.entries.delete(entry.resultId);
      this.queryState.delete(entry.resultId);
    }
    while (this.currentCacheBytes + entry.bytes > this.maxCacheBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      this.queryState.delete(oldestKey);
      if (oldest !== undefined) {
        this.currentCacheBytes -= oldest.bytes;
      }
    }
    this.entries.set(entry.resultId, entry);
    this.currentCacheBytes += entry.bytes;
    return true;
  }
}

export const QUERY_RESULT_TOOL_DESCRIPTOR: QueryResultToolDescriptor = {
  name: QUERY_RESULT_TOOL_NAME,
  description:
    'Inspect or filter a truncated MCP tool result by resultId using JMESPath (for JSON), line/substring filters, and offset chunking.',
  inputSchema: {
    type: 'object',
    properties: {
      resultId: {
        type: 'string',
        description: 'The resultId returned in a truncated tool preview.',
      },
      jmespath: {
        type: 'string',
        description: 'Optional JMESPath expression to evaluate against JSON results.',
      },
      startLine: {
        type: 'number',
        description: 'Optional 1-based start line number.',
      },
      endLine: {
        type: 'number',
        description: 'Optional 1-based inclusive end line number.',
      },
      contains: {
        type: 'string',
        description: 'Optional substring filter applied to lines.',
      },
      caseSensitive: {
        type: 'boolean',
        description: 'Whether contains matching is case-sensitive (default false).',
      },
      offset: {
        type: 'number',
        description:
          'Optional 0-based character offset returned as nextOffset to read subsequent chunks.',
      },
    },
    required: ['resultId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
  alwaysLoad: true,
};
