import { formatModelDisplayName, isHarnessRuntime, parseModelKey } from '@cairn/shared';
import { cn } from 'cn';
import { Box } from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';
import type { ModelOption } from '../fixtures/records.js';
import { createColoredLobeMark } from '../icons/lobehub-brand-colors.js';
import { presetMarkOf } from '../resources/provider-preset-icon.js';
import {
  AntigravityMark,
  ClaudeCodeMark,
  ClaudeMark,
  DevinMark,
  GeminiMark,
  GrokMark,
  OpenAIMark,
  PiMark,
} from './brand-marks.js';
import { runtimeBrandMarkFor } from './runtime-brand-icon.js';

export type MarkComponent = ComponentType<SVGProps<SVGSVGElement>>;

const COLORED_MARKS = {
  deepseek: createColoredLobeMark('deepseek'),
  minimax: createColoredLobeMark('minimax'),
  qwen: createColoredLobeMark('qwen'),
  zhipu: createColoredLobeMark('zhipu'),
  moonshot: createColoredLobeMark('moonshot'),
  mistral: createColoredLobeMark('mistral'),
  xiaomimimo: createColoredLobeMark('xiaomimimo'),
} as const satisfies Record<string, MarkComponent>;

export function engineRuntimeOf(engineOrRuntime: string | null | undefined): string | null {
  if (engineOrRuntime == null) return null;
  const norm = engineOrRuntime.trim().toLowerCase();
  if (norm === 'claude-code' || norm === 'claude code') return 'claude-code';
  if (norm === 'devin') return 'devin';
  if (norm === 'antigravity') return 'antigravity';
  if (norm === 'gemini') return 'gemini';
  if (norm === 'codex') return 'codex';
  if (norm === 'pi' || norm === 'cairn') return 'pi';
  if (isHarnessRuntime(norm)) return norm;
  return null;
}

export function engineMarkFor(engineOrRuntime: string | null | undefined): MarkComponent {
  const runtime = engineRuntimeOf(engineOrRuntime);
  if (runtime === 'claude-code') return ClaudeCodeMark;
  if (runtime === 'devin') return DevinMark;
  if (runtime === 'antigravity') return AntigravityMark;
  if (runtime === 'gemini') return GeminiMark;
  if (runtime === 'codex') return OpenAIMark;
  if (runtime === 'pi') return PiMark;
  if (runtime !== null) {
    const oarMark = runtimeBrandMarkFor(runtime);
    if (oarMark !== null) return oarMark;
  }
  return Box;
}

function markFromProviderId(provider: string): MarkComponent | null {
  const preset = presetMarkOf(provider);
  if (preset !== undefined) return preset;
  const lower = provider.toLowerCase();
  if (lower.includes('claude-code')) return ClaudeCodeMark;
  if (lower.includes('anthropic') || lower.includes('claude')) return ClaudeMark;
  if (lower.includes('openai')) return OpenAIMark;
  if (lower.includes('google') || lower.includes('gemini')) return GeminiMark;
  if (lower.includes('deepseek')) return COLORED_MARKS.deepseek;
  if (lower.includes('minimax')) return COLORED_MARKS.minimax;
  if (lower.includes('qwen')) return COLORED_MARKS.qwen;
  if (lower.includes('zhipu') || lower.includes('glm')) return COLORED_MARKS.zhipu;
  if (lower.includes('moonshot') || lower.includes('kimi')) return COLORED_MARKS.moonshot;
  if (lower.includes('mistral')) return COLORED_MARKS.mistral;
  if (lower.includes('xiaomi') || lower.includes('mimo')) return COLORED_MARKS.xiaomimimo;
  if (lower.includes('xai') || lower.includes('grok')) return GrokMark;
  if (lower.includes('devin')) return DevinMark;
  if (lower.includes('antigravity')) return AntigravityMark;
  return null;
}

export function modelMarkFor({
  modelId,
  provider,
  runtime,
}: {
  modelId?: string | null;
  provider?: string | null;
  runtime?: string | null;
}): MarkComponent {
  const raw = (modelId ?? '').trim();
  const parsed = raw !== '' && raw.includes('/') ? parseModelKey(raw) : null;
  const effectiveId = (parsed?.modelId ?? raw).toLowerCase();
  const effectiveProvider = (provider ?? parsed?.provider ?? '').trim();
  const effectiveRuntime = engineRuntimeOf(runtime);

  if (effectiveRuntime === 'devin') return DevinMark;
  if (effectiveRuntime === 'antigravity') return AntigravityMark;

  if (effectiveId.includes('claude')) return ClaudeMark;
  if (effectiveId.startsWith('devin') || effectiveId.includes('swe-')) return DevinMark;
  if (effectiveId.includes('antigravity')) return AntigravityMark;
  if (effectiveId.includes('gemini')) return GeminiMark;
  if (effectiveId.includes('grok')) return GrokMark;
  if (/^(gpt|o\d|codex|chatgpt)/.test(effectiveId)) return OpenAIMark;
  if (effectiveId.includes('deepseek')) return COLORED_MARKS.deepseek;
  if (effectiveId.includes('minimax')) return COLORED_MARKS.minimax;
  if (effectiveId.includes('qwen')) return COLORED_MARKS.qwen;
  if (/^(glm|chatglm|zhipu)/.test(effectiveId)) return COLORED_MARKS.zhipu;
  if (/^(kimi|moonshot)/.test(effectiveId)) return COLORED_MARKS.moonshot;
  if (/^(mistral|codestral|pixtral|ministral)/.test(effectiveId)) return COLORED_MARKS.mistral;
  if (/^(mimo|xiaomi)/.test(effectiveId)) return COLORED_MARKS.xiaomimimo;

  if (effectiveRuntime === 'claude-code') return ClaudeCodeMark;
  if (effectiveRuntime === 'gemini') return GeminiMark;
  if (effectiveRuntime === 'codex') return OpenAIMark;
  if (effectiveRuntime !== null) {
    const oarMark = runtimeBrandMarkFor(effectiveRuntime);
    if (oarMark !== null) return oarMark;
  }

  if (effectiveProvider !== '') {
    const providerMark = markFromProviderId(effectiveProvider);
    if (providerMark !== null) return providerMark;
  }
  return Box;
}

export interface ClientModelIdentity {
  raw: string;
  provider: string | null;
  providerLabel: string | null;
  modelId: string;
  modelName: string;
  runtime: string | null;
}

export function resolveModelClientEntry(
  rawModel: string,
  {
    providerHint,
    options,
  }: {
    providerHint?: string | null;
    options?: readonly ModelOption[];
  } = {},
): ClientModelIdentity {
  const parsed = parseModelKey(rawModel);
  const provider = parsed.provider ?? (providerHint && providerHint !== '' ? providerHint : null);
  const exact =
    provider !== null
      ? options?.find((opt) => opt.provider === provider && opt.modelId === parsed.modelId)
      : undefined;
  const byModelId =
    exact ??
    (() => {
      const hits = options?.filter((opt) => opt.modelId === parsed.modelId) ?? [];
      return hits.length === 1 ? hits[0] : undefined;
    })();
  const resolvedProvider = provider ?? byModelId?.provider ?? null;
  const resolvedRuntime = byModelId?.runtime ?? engineRuntimeOf(resolvedProvider);
  return {
    raw: rawModel,
    provider: resolvedProvider,
    providerLabel: byModelId?.providerLabel ?? resolvedProvider,
    modelId: parsed.modelId,
    modelName: byModelId?.modelName ?? formatModelDisplayName(parsed.modelId),
    runtime: resolvedRuntime,
  };
}

export function EngineMark({
  engine,
  runtime,
  className,
}: {
  engine?: string | null;
  runtime?: string | null;
  className?: string;
}) {
  const Mark = engineMarkFor(runtime ?? engine);
  return <Mark aria-hidden="true" className={cn('size-4 flex-none', className)} />;
}

export function EngineLabel({
  engine,
  runtime,
  className,
}: {
  engine: string;
  runtime?: string | null;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
      <EngineMark engine={engine} runtime={runtime} />
      <span className="min-w-0 truncate">{engine}</span>
    </span>
  );
}

export function ModelMark({
  modelId,
  provider,
  runtime,
  className,
}: {
  modelId?: string | null;
  provider?: string | null;
  runtime?: string | null;
  className?: string;
}) {
  const Mark = modelMarkFor({ modelId, provider, runtime });
  return <Mark aria-hidden="true" className={cn('size-4 flex-none', className)} />;
}

export function ModelLabel({
  modelId,
  modelName,
  provider,
  runtime,
  className,
}: {
  modelId: string;
  modelName?: string | null;
  provider?: string | null;
  runtime?: string | null;
  className?: string;
}) {
  const label = modelName && modelName !== '' ? modelName : formatModelDisplayName(modelId);
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
      <ModelMark modelId={modelId} provider={provider} runtime={runtime} />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}
