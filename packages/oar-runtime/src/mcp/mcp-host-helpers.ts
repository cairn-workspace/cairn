import type { ToolAnnotations } from '@modelcontextprotocol/server';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { CAIRN_MCP_SERVER_NAME } from '../prompt/skills/index.js';
import type { QueryResultArgs } from './mcp-result-gate.js';

export const HOST_TOOLS_BRIDGE_NAME = CAIRN_MCP_SERVER_NAME;
export const HOST_TOOLS_BRIDGE_VERSION = '0.1.0';

export interface HostToolDefinition {
  readonly name: string;
  readonly description?: string;
  /** JSON Schema object the bridge validates a call's arguments against. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: ToolAnnotations;
  /** When true, Claude Code keeps this tool loaded (`anthropic/alwaysLoad`) and non-Claude deferred mode keeps it in `tools/list`. */
  readonly alwaysLoad?: boolean;
  readonly invoke: (arguments_: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>;
}

export interface HostResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly text: string;
}

export interface HostToolsSessionAcl {
  /** When set, only tools whose names appear in this set are listed and callable. */
  readonly allowedTools?: ReadonlySet<string>;
  /** When true, only tools with `annotations.readOnlyHint === true` are listed and callable. */
  readonly readOnly?: boolean;
  /** When set, `get_secret` calls are restricted to secret names in this set. */
  readonly allowedSecretNames?: ReadonlySet<string>;
}

export type HostToolContentBlock =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export type ValidationResult =
  | { readonly ok: true; readonly arguments: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

export function toolText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * A host tool may return `{ __mcpContent: [...] }` to emit MCP content blocks
 * (for example a text summary plus an image) instead of one JSON text block.
 * Only text and image blocks are passed through; anything malformed falls back
 * to the normal JSON-string path so the result gate still applies.
 */
export function passthroughContent(value: unknown): HostToolContentBlock[] | null {
  if (!isRecord(value)) return null;
  const blocks = value.__mcpContent;
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  const out: HostToolContentBlock[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) return null;
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text });
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      out.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    } else {
      return null;
    }
  }
  return out;
}

function formatAcceptedArguments(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[],
): string {
  const requiredSet = new Set(required);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const key of Object.keys(properties)) {
    seen.add(key);
    names.push(requiredSet.has(key) ? `${key} (required)` : key);
  }
  for (const key of required) {
    if (!seen.has(key)) {
      names.push(`${key} (required)`);
    }
  }
  return names.length === 0 ? 'takes no arguments' : `accepted arguments: ${names.join(', ')}`;
}

export function validateToolArguments(
  toolName: string,
  schema: Readonly<Record<string, unknown>>,
  raw: unknown,
): ValidationResult {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  const acceptedHint = formatAcceptedArguments(properties, required);
  if (!isRecord(raw)) {
    return {
      ok: false,
      message: `tool ${toolName} requires an object arguments payload; ${acceptedHint}`,
    };
  }
  for (const key of required) {
    if (!(key in raw) || raw[key] === undefined) {
      return {
        ok: false,
        message: `tool ${toolName} is missing required argument ${key}; ${acceptedHint}`,
      };
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(raw)) {
      if (!(key in properties)) {
        return {
          ok: false,
          message: `tool ${toolName} received undeclared argument ${key}; ${acceptedHint}`,
        };
      }
    }
  }
  return { ok: true, arguments: raw };
}

export function isToolPermitted(
  tool: HostToolDefinition,
  acl: HostToolsSessionAcl | undefined,
): boolean {
  if (acl === undefined) return true;
  if (acl.allowedTools !== undefined && !acl.allowedTools.has(tool.name)) return false;
  if (acl.readOnly === true && tool.annotations?.readOnlyHint !== true) return false;
  return true;
}

export function assertSecretAcl(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  acl: HostToolsSessionAcl | undefined,
): void {
  if (toolName !== 'get_secret' || acl?.allowedSecretNames === undefined) return;
  const secretName =
    typeof args.name === 'string'
      ? args.name
      : typeof args.secret === 'string'
        ? args.secret
        : typeof args.key === 'string'
          ? args.key
          : undefined;
  if (secretName === undefined || !acl.allowedSecretNames.has(secretName)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `secret ${secretName ?? '<unspecified>'} is not permitted for this session`,
    );
  }
}

export function parseQueryResultArgs(raw: Readonly<Record<string, unknown>>): QueryResultArgs {
  const { resultId, jmespath, startLine, endLine, contains, caseSensitive, offset } = raw;
  if (typeof resultId !== 'string' || resultId.trim() === '') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "resultId" must be a non-empty string',
    );
  }
  if (jmespath !== undefined && typeof jmespath !== 'string') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "jmespath" must be a string',
    );
  }
  if (startLine !== undefined && (typeof startLine !== 'number' || !Number.isFinite(startLine))) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "startLine" must be a finite number',
    );
  }
  if (endLine !== undefined && (typeof endLine !== 'number' || !Number.isFinite(endLine))) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "endLine" must be a finite number',
    );
  }
  if (contains !== undefined && typeof contains !== 'string') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "contains" must be a string',
    );
  }
  if (caseSensitive !== undefined && typeof caseSensitive !== 'boolean') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "caseSensitive" must be a boolean',
    );
  }
  if (
    offset !== undefined &&
    (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0)
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid arguments for query_result: "offset" must be a non-negative finite number',
    );
  }
  return {
    resultId,
    ...(jmespath !== undefined ? { jmespath } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(contains !== undefined ? { contains } : {}),
    ...(caseSensitive !== undefined ? { caseSensitive } : {}),
    ...(offset !== undefined ? { offset } : {}),
  };
}

export async function invokeWithBudget(
  toolName: string,
  invoke: () => unknown | Promise<unknown>,
  budgetMs: number | null | undefined,
): Promise<unknown> {
  if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) {
    return await invoke();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(invoke),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `tool ${toolName} exceeded the ${Math.round(budgetMs / 1000)}s runtime tool-call budget; split the work into smaller steps or check the result separately`,
            ),
          );
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function describeTools(tools: readonly HostToolDefinition[]): void {
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(tool.name)) {
      throw new Error(`host tool name is not MCP-safe: ${tool.name}`);
    }
    if (names.has(tool.name)) throw new Error(`duplicate host tool name: ${tool.name}`);
    names.add(tool.name);
  }
}

export function safeJsonStringify(value: unknown, fallback: string): string {
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

export function tryParseJsonStructure(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '' || (trimmed[0] !== '{' && trimmed[0] !== '[')) return text;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}

export function normalizeToolOutputForSandbox(output: unknown): unknown {
  const blocks = passthroughContent(output);
  if (blocks !== null) {
    const text = blocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    return tryParseJsonStructure(text);
  }
  if (typeof output === 'string') return tryParseJsonStructure(output);
  return output === undefined ? null : output;
}

export interface ParsedQuickJsError {
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export function parseQuickJsError(
  raw: unknown,
  wrapperPrefixLength: number,
  state: {
    timedOut: boolean;
    memoryExceeded: boolean;
    timeoutMs: number;
    memoryLimitBytes: number;
  },
): ParsedQuickJsError {
  if (state.memoryExceeded) {
    const mb = Math.round(state.memoryLimitBytes / (1024 * 1024));
    return { message: `Out of memory: exceeded ${mb}MB sandbox memory limit` };
  }
  if (isRecord(raw)) {
    const name = typeof raw.name === 'string' && raw.name !== '' ? raw.name : 'Error';
    const rawMsg = typeof raw.message === 'string' ? raw.message : String(raw);
    const stack = typeof raw.stack === 'string' ? raw.stack : '';
    if (
      state.timedOut ||
      (name === 'InternalError' && rawMsg.toLowerCase().includes('interrupted'))
    ) {
      return { message: `Execution timed out after ${state.timeoutMs}ms (interrupted)` };
    }
    let line = typeof raw.lineNumber === 'number' ? raw.lineNumber : undefined;
    let column: number | undefined;
    const loc = /codemode\.js:(\d+)(?::(\d+))?/.exec(stack);
    if (loc?.[1] !== undefined) {
      line = Number(loc[1]);
      if (loc[2] !== undefined) {
        const c = Number(loc[2]);
        column = line === 1 && c > wrapperPrefixLength ? c - wrapperPrefixLength : c;
      }
    }
    return {
      message: rawMsg.startsWith(`${name}:`) ? rawMsg : `${name}: ${rawMsg}`,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    };
  }
  const text = String(raw);
  return state.timedOut || text.toLowerCase().includes('interrupted')
    ? { message: `Execution timed out after ${state.timeoutMs}ms (interrupted)` }
    : { message: text };
}
