import { parseModelKey } from '../models/model-display.js';
import { ENV_VARS } from '../ui-tokens/brand.js';
import { parseAttachmentTokenLines } from './attachment-token.js';
import { previewedResultId, TOOL_RESULT_LINE_CHARS } from './tool-result.js';

export const TOOL_RESULT_KEEP_FULL = 3;
export const TOOL_RESULT_MAX_CHARS = 1024;
export const TOOL_OUTPUT_MAX_BYTES = 32_768;
export const ANTHROPIC_SHORT_TTL_MS = 5 * 60_000;
export const ANTHROPIC_LONG_TTL_MS = 60 * 60_000;
export const OPENAI_DEFAULT_TTL_MS = 30 * 60_000;

const OPENAI_30M_MODEL = /^gpt-(5\.([6-9]|\d{2,})|([6-9]|\d{2,}))([.-]|$)/;

const TOOL_RESULT_EXEMPT = new Set([
  'read_history',
  'search_history',
  'find_thread',
  'read_thread',
]);

export type CacheRetentionTier = 'short' | 'long';

export interface TurnUsageSnapshot {
  createdAt: number;
  cacheRead: number;
  input: number;
  contextTokens: number | null;
  model: string;
}

export interface SlimTextBlock {
  type: 'text';
  text: string;
}

export interface SlimImageBlock {
  type: 'image';
  data?: string;
  mimeType?: string;
  attachmentId?: string;
  id?: string;
  url?: string;
}

export interface SlimMessage {
  role: string;
  content?: unknown;
  toolName?: string;
}

export function resolveCacheRetentionTier(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): CacheRetentionTier {
  return env[ENV_VARS.piCacheRetention] === 'short' ? 'short' : 'long';
}

export function cacheTtlMsFor(
  tier: CacheRetentionTier,
  model: string | null | undefined,
  cacheWrite: { total?: number; oneHour?: number; api?: string } = {},
): number | null {
  const id = model ?? '';
  const slash = id.indexOf('/');
  const providerId = slash > 0 ? id.slice(0, slash) : '';
  const modelId = id.slice(slash + 1);
  const total = cacheWrite.total ?? 0;
  const oneHour = cacheWrite.oneHour ?? 0;
  if (providerId === 'anthropic') {
    return tier === 'long' ? ANTHROPIC_LONG_TTL_MS : ANTHROPIC_SHORT_TTL_MS;
  }
  if (providerId === 'openai') {
    return OPENAI_30M_MODEL.test(modelId) ? OPENAI_DEFAULT_TTL_MS : null;
  }
  if (providerId === 'claude-code') {
    if (oneHour > 0) return ANTHROPIC_LONG_TTL_MS;
    return total > 0 ? ANTHROPIC_SHORT_TTL_MS : null;
  }
  if (cacheWrite.api === 'anthropic-messages') {
    if (oneHour > 0) return ANTHROPIC_LONG_TTL_MS;
    return tier === 'long' ? ANTHROPIC_LONG_TTL_MS : ANTHROPIC_SHORT_TTL_MS;
  }
  return null;
}

export function volatileReuseMsFor(
  model: string | null | undefined,
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
  options?: { api?: string; cacheWrite?: { total?: number; oneHour?: number } },
): number {
  const ttl = cacheTtlMsFor(resolveCacheRetentionTier(env), model, {
    ...options?.cacheWrite,
    ...(options?.api === undefined ? {} : { api: options.api }),
  });
  return ttl ?? ANTHROPIC_SHORT_TTL_MS;
}

export type ContextResume = 'warm' | 'cold' | 'idle';

export function contextResumeOf(args: {
  lastUsage: TurnUsageSnapshot | null;
  activeModel?: string | null;
}): ContextResume {
  if (args.lastUsage === null) return 'idle';
  return isColdResume(args) ? 'cold' : 'warm';
}

export function resumeExpiresAtOf(args: {
  resume: ContextResume;
  retentionMs: number | null;
  lastUsageCreatedAt: number;
}): number | null {
  return args.resume === 'warm' && args.retentionMs !== null
    ? args.lastUsageCreatedAt + args.retentionMs
    : null;
}

export function isColdResume(args: {
  lastUsage: TurnUsageSnapshot | null;
  activeModel?: string | null;
}): boolean {
  if (args.lastUsage === null) return false;
  const active = args.activeModel?.trim() ?? '';
  if (active === '') return false;
  const last = args.lastUsage.model.trim();
  if (last === active) return false;
  const parsedLast = parseModelKey(last);
  const parsedActive = parseModelKey(active);
  if (parsedLast.provider !== null && parsedActive.provider !== null) return true;
  return parsedLast.modelId !== parsedActive.modelId;
}

function isContentBlockArray(content: unknown): content is ReadonlyArray<{ type?: unknown }> {
  return Array.isArray(content);
}

export function slimMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!isContentBlockArray(content)) return '';
  return content
    .flatMap((block) =>
      block.type === 'text' && 'text' in block && typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('\n');
}

function withToolResultText<T extends SlimMessage>(message: T, text: string): T {
  const rest = isContentBlockArray(message.content)
    ? message.content.filter((block) => block.type !== 'text')
    : [];
  return {
    ...message,
    content: [{ type: 'text', text }, ...rest],
  };
}

function turnStartOf(messages: readonly SlimMessage[]): number {
  const latest = messages.findLastIndex((message) => message.role === 'user');
  return latest < 0 ? messages.length : latest;
}

export function truncateOldToolResults<T extends SlimMessage>(
  messages: readonly T[],
  options?: { keepFull?: number; maxChars?: number; includeCurrentTurn?: boolean },
): T[] {
  const keepFull = options?.keepFull ?? TOOL_RESULT_KEEP_FULL;
  const maxChars = options?.maxChars ?? TOOL_RESULT_MAX_CHARS;
  const toolIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'toolResult') toolIndexes.push(i);
  }
  const keep = new Set(toolIndexes.slice(-keepFull));
  const turnStart = options?.includeCurrentTurn === true ? messages.length : turnStartOf(messages);
  return messages.map((message, index) => {
    if (message.role !== 'toolResult' || index >= turnStart) return message;
    if (message.toolName !== undefined && TOOL_RESULT_EXEMPT.has(message.toolName)) return message;
    const text = slimMessageText(message.content);
    const storedId = previewedResultId(text);
    if (storedId !== null) {
      const firstLine = (text.split('\n', 1)[0] ?? '').slice(0, TOOL_RESULT_LINE_CHARS);
      return withToolResultText(
        message,
        `[${message.toolName ?? 'tool'}: ${firstLine} — result:${storedId}]`,
      );
    }
    if (keep.has(index)) return message;
    if (text.length <= maxChars) return message;
    return withToolResultText(
      message,
      `${text.slice(0, maxChars)}\n[read; shortened from ${text.length} characters]`,
    );
  });
}

export function imageOmissionNote(attachmentId: string | null, attachmentKey?: string): string {
  if (attachmentId !== null && attachmentId !== '') {
    const key =
      attachmentKey === undefined || attachmentKey === '' ? '' : ` (attachment:${attachmentKey})`;
    return `[Image omitted after use; attachmentId ${attachmentId}${key}. Use the attachment tool or read_history to reopen.]`;
  }
  return '[Image omitted after use; no attachmentId in this message. Use read_history if needed.]';
}

function attachmentRefsFromContent(content: ReadonlyArray<{ type?: unknown }>): {
  attachmentId: string;
  key: string;
}[] {
  const refs: { attachmentId: string; key: string }[] = [];
  for (const block of content) {
    if (block.type !== 'text' || !('text' in block) || typeof block.text !== 'string') continue;
    for (const ref of parseAttachmentTokenLines(block.text)) {
      refs.push({ attachmentId: ref.attachmentId, key: ref.key });
    }
  }
  return refs;
}

function idFromImageBlock(block: Record<string, unknown>): {
  attachmentId: string;
  key?: string;
} | null {
  if (typeof block.attachmentId === 'string' && block.attachmentId !== '') {
    return { attachmentId: block.attachmentId };
  }
  if (typeof block.id === 'string' && block.id !== '') {
    return { attachmentId: block.id };
  }
  if (typeof block.url === 'string' && block.url !== '') {
    const base = block.url.split(/[\\/]/).at(-1)?.split('?')[0] ?? '';
    if (base !== '') return { attachmentId: base };
  }
  return null;
}

function omitImageBlocks(content: ReadonlyArray<{ type?: unknown }>): unknown[] | null {
  const refs = attachmentRefsFromContent(content);
  let refIndex = 0;
  let replaced = false;
  const next = content.map((block) => {
    if (block.type !== 'image') return block;
    replaced = true;
    const fromBlock = idFromImageBlock(block as Record<string, unknown>);
    const ref = refs[refIndex++];
    const attachmentId = fromBlock?.attachmentId ?? ref?.attachmentId ?? null;
    const key = fromBlock?.key ?? ref?.key;
    return {
      type: 'text' as const,
      text: imageOmissionNote(attachmentId, key),
    };
  });
  return replaced ? next : null;
}

export function stripConsumedImages<T extends SlimMessage>(
  messages: readonly T[],
  options?: { keepRecentMessages?: number; includeCurrentTurn?: boolean },
): T[] {
  const keepRecent = options?.keepRecentMessages ?? 1;
  const baseCutoff = Math.max(0, messages.length - keepRecent);
  const cutoff =
    options?.includeCurrentTurn === true ? baseCutoff : Math.min(turnStartOf(messages), baseCutoff);
  return messages.map((message, index) => {
    if (index >= cutoff) return message;
    if (
      (message.role === 'user' || message.role === 'toolResult') &&
      isContentBlockArray(message.content)
    ) {
      const content = omitImageBlocks(message.content);
      return content === null ? message : { ...message, content };
    }
    return message;
  });
}

export function projectWarmMessages<T extends SlimMessage>(
  messages: readonly T[],
  options?: {
    keepFull?: number;
    maxChars?: number;
    keepRecentMessages?: number;
    includeCurrentTurn?: boolean;
  },
): T[] {
  const truncated = truncateOldToolResults(messages, {
    ...(options?.keepFull !== undefined ? { keepFull: options.keepFull } : {}),
    ...(options?.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    ...(options?.includeCurrentTurn !== undefined
      ? { includeCurrentTurn: options.includeCurrentTurn }
      : {}),
  });
  return stripConsumedImages(truncated, {
    keepRecentMessages: options?.keepRecentMessages ?? 2,
    ...(options?.includeCurrentTurn !== undefined
      ? { includeCurrentTurn: options.includeCurrentTurn }
      : {}),
  });
}

export function boundUtf8HeadTail(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  const totalBytes = encoder.encode(text).byteLength;
  if (totalBytes <= maxBytes) return text;
  const marker = (omittedBytes: number) => `\n...[truncated ${omittedBytes} bytes]...\n`;
  const maxMarkerBytes = encoder.encode(marker(totalBytes)).byteLength;
  if (maxBytes <= maxMarkerBytes + 8) {
    let end = Math.min(text.length, maxBytes);
    while (end > 0 && encoder.encode(text.slice(0, end)).byteLength > maxBytes) end -= 1;
    return text.slice(0, end);
  }
  const budget = maxBytes - maxMarkerBytes;
  const headBudget = Math.floor(budget * 0.7);
  const tailBudget = budget - headBudget;
  let headEnd = Math.min(text.length, headBudget);
  while (headEnd > 0 && encoder.encode(text.slice(0, headEnd)).byteLength > headBudget) {
    headEnd = Math.floor(headEnd * 0.9);
  }
  let tailStart = Math.max(headEnd, text.length - tailBudget);
  while (tailStart < text.length && encoder.encode(text.slice(tailStart)).byteLength > tailBudget) {
    tailStart = text.length - Math.floor((text.length - tailStart) * 0.9);
  }
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const keptBytes = encoder.encode(head).byteLength + encoder.encode(tail).byteLength;
  return `${head}${marker(Math.max(1, totalBytes - keptBytes))}${tail}`;
}

export function sharedPrefixLength(a: readonly string[], b: readonly string[]): number {
  let len = 0;
  while (len < a.length && len < b.length && a[len] === b[len]) len += 1;
  return len;
}

export function boundToolResultTextContent<T extends { type: string; text?: string }>(
  content: readonly T[],
  maxBytes = TOOL_OUTPUT_MAX_BYTES,
): (T | SlimTextBlock)[] | null {
  const textBlocks = content.filter(
    (block): block is T & { type: 'text'; text: string } =>
      block.type === 'text' && typeof block.text === 'string',
  );
  if (textBlocks.length === 0) return null;
  const joined = textBlocks.map((block) => block.text).join('\n');
  if (new TextEncoder().encode(joined).byteLength <= maxBytes) return null;
  const bounded = boundUtf8HeadTail(joined, maxBytes);
  const nonText = content.filter((block) => block.type !== 'text');
  return [{ type: 'text', text: bounded }, ...nonText];
}
