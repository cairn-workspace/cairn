import { homedir } from 'node:os';
import { join } from 'node:path';
import { BRAND, ENV_VARS, type RunUsage, redactSecrets } from '@cairn/shared';

export type PlainObject = Record<string, unknown>;

export const ZERO_RUN_USAGE: RunUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export function streamsDirOf(env: NodeJS.ProcessEnv = process.env): string {
  return join(env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName), 'streams');
}

export function plainObject(value: unknown): PlainObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as PlainObject)
    : null;
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function firstStringField(object: PlainObject, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = nonEmptyString(object[key]);
    if (value !== null) return value;
  }
  return null;
}

export function firstNumberField(object: PlainObject, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = finiteNumber(object[key]);
    if (value !== null) return value;
  }
  return null;
}

export function redactAndClip(text: string, maxChars: number): string {
  const redacted = String(redactSecrets(text).value);
  const chars = Array.from(redacted);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : redacted;
}

export function redactAndCapValue(
  raw: unknown,
  capChars: number | null,
): { value: unknown; cut: boolean } {
  const value = redactSecrets(raw ?? null).value;
  if (capChars === null || value === null) return { value, cut: false };
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length <= capChars) return { value, cut: false };
  return { value: text.slice(0, capChars), cut: true };
}

export function parseToolCallBlock(content: unknown): PlainObject | null {
  const block = plainObject(content);
  if (block === null || block.kind !== 'toolcall') return null;
  return plainObject(block.call);
}

export function toolIsErrorFromPayload(payload: PlainObject): boolean {
  if (payload.isError === true || payload.is_error === true) return true;
  if (payload.result === 'failed') return true;
  const exitCode = firstNumberField(payload, ['exitCode', 'exit_code']);
  if (exitCode !== null && exitCode !== 0) return true;
  const error = payload.error;
  return error !== undefined && error !== null && error !== false && error !== '';
}

export function extractUsageFields(value: PlainObject): RunUsage | null {
  const input = firstNumberField(value, [
    'input',
    'inputTokens',
    'input_tokens',
    'promptTokens',
    'prompt_tokens',
  ]);
  const output = firstNumberField(value, [
    'output',
    'outputTokens',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const cacheRead = firstNumberField(value, [
    'cacheRead',
    'cache_read',
    'cacheReadTokens',
    'cache_read_input_tokens',
  ]);
  const cacheWrite = firstNumberField(value, [
    'cacheWrite',
    'cache_write',
    'cacheWriteTokens',
    'cache_write_input_tokens',
  ]);
  if (input === null && output === null && cacheRead === null && cacheWrite === null) return null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
  };
}
