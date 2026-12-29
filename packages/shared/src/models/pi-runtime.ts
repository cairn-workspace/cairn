import type { ModelUsage } from './agent-backend.js';
import type { ProviderCompat } from './provider.js';

export interface PiCostTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface PiTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: PiCostTotals;
}

export function zeroPiUsage(): PiTokenUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export interface AssistantErrorMessage {
  role: 'assistant';
  content: [];
  api: string;
  provider: string;
  model: string;
  usage: PiTokenUsage;
  stopReason: 'error';
  errorMessage: string;
  timestamp: number;
}

export function failedAssistantMessage(
  model: { api: string; provider: string; id: string },
  error: unknown,
  timestamp = Date.now(),
): AssistantErrorMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: zeroPiUsage(),
    stopReason: 'error',
    errorMessage: String(error),
    timestamp,
  };
}

export interface UsageDelta {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cost?: Partial<PiCostTotals>;
}

export function accumulateModelUsage(
  prev: ModelUsage | undefined,
  modelKey: string,
  delta: UsageDelta,
): ModelUsage {
  const base: ModelUsage = prev ?? {
    model: modelKey,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  const next: ModelUsage = {
    model: modelKey,
    input: base.input + (delta.input ?? 0),
    output: base.output + (delta.output ?? 0),
    cacheRead: base.cacheRead + (delta.cacheRead ?? 0),
    cacheWrite: base.cacheWrite + (delta.cacheWrite ?? 0),
  };
  if (base.cacheWrite1h !== undefined || delta.cacheWrite1h !== undefined) {
    next.cacheWrite1h = (base.cacheWrite1h ?? 0) + (delta.cacheWrite1h ?? 0);
  }
  if (delta.cost !== undefined) {
    const pc = base.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    next.cost = {
      input: pc.input + (delta.cost.input ?? 0),
      output: pc.output + (delta.cost.output ?? 0),
      cacheRead: pc.cacheRead + (delta.cost.cacheRead ?? 0),
      cacheWrite: pc.cacheWrite + (delta.cost.cacheWrite ?? 0),
      total: pc.total + (delta.cost.total ?? 0),
    };
  } else if (base.cost !== undefined) {
    next.cost = base.cost;
  }
  return next;
}

export function extractTextBlocks(content: unknown, separator = '\n'): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) =>
      block !== null &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
        ? [(block as { text: string }).text]
        : [],
    )
    .join(separator)
    .trim();
}

export function extractThinkingBlocks(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) =>
      block !== null &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'thinking' &&
      typeof (block as { thinking?: unknown }).thinking === 'string'
        ? [(block as { thinking: string }).thinking]
        : [],
    )
    .join('\n')
    .trim();
}

function safeErrorString(error: unknown): string {
  try {
    return String(error);
  } catch {
    return Object.prototype.toString.call(error);
  }
}

export function thrownErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : safeErrorString(error);
  if (text.trim() !== '') return text;
  const name = error instanceof Error ? error.name.trim() : '';
  return name === '' ? 'unknown error' : name;
}

export function protocolCompatFlip(errorMessage: string): Partial<ProviderCompat> | null {
  if (/model does not support this protocol/i.test(errorMessage)) {
    return { maxTokensField: 'max_tokens', supportsStore: false };
  }
  if (
    /unsupported parameter(?:(?!unsupported parameter)[^\n])*max_completion_tokens/i.test(
      errorMessage,
    )
  ) {
    return { maxTokensField: 'max_tokens' };
  }
  if (/unsupported parameter(?:(?!unsupported parameter)[^\n])*\bstore\b/i.test(errorMessage)) {
    return { supportsStore: false };
  }
  return null;
}

export function mergeProviderCompat(
  base: ProviderCompat | undefined,
  override: ProviderCompat | undefined,
): ProviderCompat | undefined {
  const merged: ProviderCompat = { ...base, ...override };
  const hasAny =
    merged.supportsDeveloperRole !== undefined ||
    merged.maxTokensField !== undefined ||
    merged.supportsStore !== undefined;
  return hasAny ? merged : undefined;
}

export function observationInputMessages<M extends { role: string; content: unknown }>(
  messages: readonly M[],
  systemText: (
    message: Extract<M, { role: 'system' }> extends never ? M : Extract<M, { role: 'system' }>,
  ) => string,
): { role: string; content: unknown }[] {
  type SystemMsg =
    Extract<M, { role: 'system' }> extends never ? M : Extract<M, { role: 'system' }>;
  return messages.map((message) => ({
    role: message.role,
    content: message.role === 'system' ? systemText(message as SystemMsg) : message.content,
  }));
}
