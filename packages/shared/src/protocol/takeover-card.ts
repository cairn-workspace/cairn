import { unwrapCairnToolCall } from '../tools/tool-call.js';
import { toolResultText } from '../tools/tool-result.js';
import { COMPUTER_HANDOFF_TIMEOUT_MS, TAKEOVER_HANDED_BACK } from './computer-tool-constants.js';
import { TOOL_NAMES } from './tool-names.js';

export type TakeoverOutcome = 'waiting' | 'handed-back' | 'not-done';

export interface TakeoverCardContent {
  id: string;
  reason: string;
  startedAt: number | null;
  endedAt: number | null;
  outcome: TakeoverOutcome;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function takeoverCardOf(content: unknown, id = ''): TakeoverCardContent | null {
  const root = asObject(content);
  if (root === null || root.kind !== 'toolcall') return null;
  const rawCall = asObject(root.call);
  if (rawCall === null || typeof rawCall.name !== 'string') return null;
  const unwrapped = unwrapCairnToolCall({
    name: rawCall.name,
    arguments: rawCall.arguments,
  });
  if (unwrapped.name !== TOOL_NAMES.requestTakeover) return null;
  const args = asObject(unwrapped.arguments);
  const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
  const startedAt = typeof rawCall.startedAt === 'number' ? rawCall.startedAt : null;
  const endedAt = typeof rawCall.endedAt === 'number' ? rawCall.endedAt : null;
  const isError = rawCall.isError === true;
  const finished = rawCall.result !== undefined || endedAt !== null || isError;
  const resultText = toolResultText(rawCall.result) ?? '';
  const handedBack = finished && !isError && resultText.includes(TAKEOVER_HANDED_BACK);
  return {
    id,
    reason,
    startedAt,
    endedAt,
    outcome: !finished ? 'waiting' : handedBack ? 'handed-back' : 'not-done',
  };
}

export function takeoverMinutesLeft(startedAt: number | null, now: number): number | null {
  if (startedAt === null) return null;
  return Math.max(0, Math.ceil((startedAt + COMPUTER_HANDOFF_TIMEOUT_MS - now) / 60_000));
}

export function takeoverComputer<
  T extends { readonly kind: string; readonly handoffReason?: string | null },
>(computers: readonly T[]): T | null {
  const own = computers.filter((computer) => computer.kind !== 'machine');
  return (
    own.find((computer) => computer.handoffReason != null) ??
    own.find((computer) => computer.kind !== 'browser') ??
    own[0] ??
    null
  );
}
