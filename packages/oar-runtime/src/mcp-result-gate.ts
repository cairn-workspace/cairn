import { randomBytes } from 'node:crypto';
import { JMESPathError, search as jmespathSearch } from '@aws-lambda-powertools/jmespath';

export const DEFAULT_MAX_RESULT_BYTES = 8 * 1024;
export const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SAMPLE_MAX_BYTES = 2 * 1024;
export const QUERY_RESULT_TOOL_NAME = 'query_result';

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
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  let decoded = buf.toString('utf8');
  while (decoded.endsWith('\uFFFD')) {
    decoded = decoded.slice(0, -1);
  }
  return decoded;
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

function capQueryOutput(resultId: string, text: string, maxResultBytes: number): string {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxResultBytes) return text;
  const overhead = 256;
  const sampleBudget = Math.max(64, maxResultBytes - overhead);
  const envelope = {
    truncated: true,
    resultId,
    totalBytes,
    sample: utf8SliceByBytes(text, sampleBudget),
    hint: `Query output exceeded ${maxResultBytes} bytes; narrow your jmespath or line range.`,
  };
  let serialized = JSON.stringify(envelope);
  if (Buffer.byteLength(serialized, 'utf8') > maxResultBytes) {
    const excess = Buffer.byteLength(serialized, 'utf8') - maxResultBytes;
    envelope.sample = utf8SliceByBytes(envelope.sample, Math.max(0, sampleBudget - excess - 16));
    serialized = JSON.stringify(envelope);
  }
  return serialized;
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

    if (args.jmespath !== undefined && args.jmespath.trim() !== '') {
      if (entry.format !== 'json') {
        throw new McpResultGateError(
          `result ${resultId} is text, not JSON; use startLine/endLine/contains instead of jmespath`,
        );
      }
      let queried: unknown;
      try {
        queried = jmespathSearch(args.jmespath, entry.parsedJson as never);
      } catch (error) {
        const message =
          error instanceof JMESPathError || error instanceof Error ? error.message : String(error);
        throw new McpResultGateError(`invalid jmespath expression: ${message}`);
      }
      return capQueryOutput(resultId, formatQueryOutput(queried), this.maxResultBytes);
    }

    let lines = entry.text.split(/\r?\n/);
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
    return capQueryOutput(resultId, lines.join('\n'), this.maxResultBytes);
  }

  private store(entry: StoredMcpResult): boolean {
    if (entry.bytes > this.maxCacheBytes) {
      return false;
    }
    const existing = this.entries.get(entry.resultId);
    if (existing !== undefined) {
      this.currentCacheBytes -= existing.bytes;
      this.entries.delete(entry.resultId);
    }
    while (this.currentCacheBytes + entry.bytes > this.maxCacheBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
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
    'Inspect or filter a truncated MCP tool result by resultId using JMESPath (for JSON) or line/substring filters.',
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
    },
    required: ['resultId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
  alwaysLoad: true,
};
