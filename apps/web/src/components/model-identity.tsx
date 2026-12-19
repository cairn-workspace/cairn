import {
  acpAgentIdFromProvider,
  DOUBAO_ACP_AGENT_ID,
  isAcpProviderId,
  toHarnessRuntime,
} from '@cairn/shared';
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
  DoubaoMark,
  GeminiMark,
  GrokMark,
  OpenAIMark,
  PiMark,
} from './brand-marks.js';
import { type ModelRef, modelNameFor, parsedModelRef } from './model-name.js';
import { DOUBAO_PROVIDER } from './model-select-core.js';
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
  hunyuan: createColoredLobeMark('hunyuan'),
  nvidia: createColoredLobeMark('nvidia'),
  microsoft: createColoredLobeMark('microsoft'),
  stepfun: createColoredLobeMark('stepfun'),
  longcat: createColoredLobeMark('longcat'),
} as const satisfies Record<string, MarkComponent>;

export function engineRuntimeOf(engineOrRuntime: string | null | undefined): string | null {
  if (engineOrRuntime == null) return null;
  const norm = engineOrRuntime.trim().toLowerCase();
  if (norm === 'claude-code' || norm === 'claude code') return 'claude-code';
  if (norm === 'gemini') return 'gemini';
  return toHarnessRuntime(norm);
}

export function engineMarkFor(engineOrRuntime: string | null | undefined): MarkComponent {
  const agentId = acpAgentIdFromProvider(engineOrRuntime);
  if (agentId === DOUBAO_ACP_AGENT_ID) return DoubaoMark;
  if (agentId === 'claude-agent-acp') return ClaudeCodeMark;
  if (agentId?.endsWith('-acp')) {
    const brand = runtimeBrandMarkFor(agentId.slice(0, -4));
    if (brand !== null) return brand;
  }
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

export type ModelFamily =
  | 'doubao'
  | 'claude'
  | 'gemini'
  | 'openai'
  | 'grok'
  | 'swe'
  | 'deepseek'
  | 'minimax'
  | 'qwen'
  | 'zhipu'
  | 'moonshot'
  | 'mistral'
  | 'mimo'
  | 'hunyuan'
  | 'nvidia'
  | 'microsoft'
  | 'stepfun'
  | 'longcat'
  | 'other';

const FAMILY_MARKS: Record<ModelFamily, MarkComponent> = {
  doubao: DoubaoMark,
  claude: ClaudeMark,
  gemini: GeminiMark,
  openai: OpenAIMark,
  grok: GrokMark,
  swe: DevinMark,
  deepseek: COLORED_MARKS.deepseek,
  minimax: COLORED_MARKS.minimax,
  qwen: COLORED_MARKS.qwen,
  zhipu: COLORED_MARKS.zhipu,
  moonshot: COLORED_MARKS.moonshot,
  mistral: COLORED_MARKS.mistral,
  mimo: COLORED_MARKS.xiaomimimo,
  hunyuan: COLORED_MARKS.hunyuan,
  nvidia: COLORED_MARKS.nvidia,
  microsoft: COLORED_MARKS.microsoft,
  stepfun: COLORED_MARKS.stepfun,
  longcat: COLORED_MARKS.longcat,
  other: Box,
};

const FAMILY_BY_MODEL_ID: readonly (readonly [ModelFamily, RegExp])[] = [
  ['doubao', /^doubao(?:-|$)/],
  ['claude', /claude/],
  ['swe', /^(devin|swe-)/],
  ['gemini', /gemini/],
  ['grok', /grok/],
  ['openai', /^(gpt|o\d|codex|chatgpt)/],
  ['deepseek', /deepseek/],
  ['minimax', /minimax/],
  ['qwen', /qwen/],
  ['zhipu', /^(glm|chatglm|zhipu)/],
  ['moonshot', /^(kimi|moonshot)/],
  ['mistral', /^(mistral|codestral|pixtral|ministral)/],
  ['mimo', /^(mimo|xiaomi)/],
  ['hunyuan', /^(hy\d|hunyuan)/],
  ['nvidia', /^(nemotron|nvidia)/],
  ['microsoft', /^(mai-|phi-?\d)/],
  ['stepfun', /^step-?\d/],
  ['longcat', /^longcat/],
];

const FAMILY_BY_VENDOR: readonly (readonly [ModelFamily, RegExp])[] = [
  ['claude', /^anthropic/],
  ['openai', /^openai/],
  ['gemini', /^(google|gemini)/],
  ['grok', /^(xai|grok)/],
  ['deepseek', /^deepseek/],
  ['minimax', /^minimax/],
  ['qwen', /^(qwen|dashscope|alibaba)/],
  ['zhipu', /^(zhipu|glm|bigmodel)/],
  ['moonshot', /^(moonshot|kimi)/],
  ['mistral', /^mistral/],
  ['mimo', /^(xiaomi|mimo)/],
  ['hunyuan', /^(tencent|hunyuan)/],
  ['nvidia', /^nvidia/],
  ['microsoft', /^(microsoft|azure)/],
  ['stepfun', /^stepfun/],
  ['longcat', /^(longcat|meituan)/],
];

export function modelFamilyOf(ref: ModelRef): ModelFamily {
  const { modelId, provider } = parsedModelRef(ref);
  const vendor = (provider ?? '').trim().toLowerCase();
  const doubao = (acpAgentIdFromProvider(vendor) ?? vendor) === DOUBAO_ACP_AGENT_ID;
  const id = doubao ? modelId.toLowerCase().replace(/^person-/, '') : modelId.toLowerCase();
  return (
    FAMILY_BY_MODEL_ID.find(([, pattern]) => pattern.test(id))?.[0] ??
    FAMILY_BY_VENDOR.find(([, pattern]) => pattern.test(vendor))?.[0] ??
    (doubao ? 'doubao' : 'other')
  );
}

export function SourceMark({
  provider,
  runtime,
  className,
}: {
  provider?: string | null;
  runtime?: string | null;
  className?: string;
}) {
  const Mark =
    (provider == null ? undefined : presetMarkOf(provider)) ??
    engineMarkFor(isAcpProviderId(provider) ? provider : runtime);
  return <Mark aria-hidden="true" className={cn('size-4 flex-none', className)} />;
}

export function SubscriptionMark({ model }: { model: ModelRef }) {
  if (model.provider !== DOUBAO_PROVIDER || modelFamilyOf(model) === 'doubao') return null;
  return <SourceMark provider={model.provider} className="size-3.5" />;
}

export function ModelIdentity({
  model,
  options = [],
  mark = false,
  className,
  markClassName,
  nameClassName,
}: {
  model: ModelRef;
  options?: readonly ModelOption[];
  mark?: boolean;
  className?: string;
  markClassName?: string;
  nameClassName?: string;
}) {
  const family = modelFamilyOf(model);
  const Mark = FAMILY_MARKS[family];
  const glyph = (
    <Mark
      aria-hidden="true"
      data-slot="model-mark"
      data-model-family={family}
      className={cn('size-4 flex-none', markClassName)}
    />
  );
  if (mark) return glyph;
  return (
    <span
      data-slot="model-identity"
      data-model-family={family}
      className={cn('inline-flex min-w-0 items-center gap-1.5', className)}
    >
      {glyph}
      <span className={cn('min-w-0 truncate', nameClassName)}>{modelNameFor(model, options)}</span>
    </span>
  );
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
