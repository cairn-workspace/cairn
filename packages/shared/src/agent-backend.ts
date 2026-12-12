import { z } from 'zod';
import { agentTodoItemSchema } from './agent-todo.js';
import { backgroundTaskSchema } from './background-task.js';
import type { BriefBackendId } from './brief-file.js';
import type { StepOtelContext } from './otel.js';
import type { ClaudeRateLimitNotice } from './records/claude-rate-limit.js';
import { epochMs, recordId } from './records/common.js';
import { messageRecordSchema } from './records/message.js';
import {
  providerApiSchema,
  providerCompatSchema,
  providerModelSchema,
} from './records/provider.js';
import { stepFailureCodeSchema, stepFailureDetailSchema } from './task-failure.js';

export const toolCallRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.unknown(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
  startedAt: epochMs.optional(),
  endedAt: epochMs.optional(),
  parent: z.string().optional(),
  todo: z.array(agentTodoItemSchema).optional(),
});
export type ToolCallRecord = z.infer<typeof toolCallRecordSchema>;

export const modelCostSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  total: z.number(),
});
export type ModelCost = z.infer<typeof modelCostSchema>;

export const modelUsageSchema = z.object({
  model: z.string(),
  input: z.number().int(),
  output: z.number().int(),
  cacheRead: z.number().int(),
  cacheWrite: z.number().int(),
  cacheWrite1h: z.number().int().nonnegative().optional(),
  cost: modelCostSchema.optional(),
  ttftMs: z.number().int().nonnegative().optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  compactAt: z.number().int().positive().optional(),
});
export type ModelUsage = z.infer<typeof modelUsageSchema>;

export type UsageTokenCounts = {
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
};

export function contextTokensOf(usage: UsageTokenCounts | null | undefined): number {
  if (usage == null) return 0;
  return (
    (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
  );
}

export type AgentTokenUsage = readonly ModelUsage[];

export const agentTokenUsageSchema = z.array(modelUsageSchema);

export const providerConfigSchema = z.object({
  kind: z.enum(['api_key', 'oauth', 'http']),
  providerId: z.string(),
  label: z.string().optional(),
  baseUrl: z.string().optional(),
  api: providerApiSchema.optional(),
  compat: providerCompatSchema.optional(),
  authHeader: z.boolean().optional(),
  models: z.array(providerModelSchema).optional(),
  apiKey: z.string().optional(),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const toolSpecSchema = z.object({
  name: z.string(),
  label: z.string().optional(),
  description: z.string(),
  parameters: z.unknown().optional(),
});
export type ToolSpec = z.infer<typeof toolSpecSchema>;

export const remoteToolDefSchema = z.object({
  name: z.string(),
  label: z.string().optional(),
  description: z.string(),
  parameters: z.unknown().optional(),
  replaySafe: z.boolean().optional(),
  deferred: z.boolean().optional(),
});
export type RemoteToolDef = z.infer<typeof remoteToolDefSchema>;

export interface LocalToolDef {
  name: string;
  label?: string;
  description: string;
  parameters?: unknown;
  execute(params: Record<string, unknown>): Promise<string>;
}

export const mcpEndpointSchema = z.object({
  slug: z.string(),
  transport: z.enum(['http', 'stdio']),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type McpEndpoint = z.infer<typeof mcpEndpointSchema>;

export const stepEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text_delta'), text: z.string() }),
  z.object({ type: z.literal('thinking'), text: z.string() }),
  z.object({ type: z.literal('thinking_delta'), text: z.string() }),
  z.object({ type: z.literal('toolcall_end'), call: toolCallRecordSchema }),
  z.object({ type: z.literal('message_update'), message: messageRecordSchema }),
  z.object({ type: z.literal('message_end'), message: messageRecordSchema }),
  z.object({ type: z.literal('message_stop'), message: messageRecordSchema }),
  z.object({
    type: z.literal('compaction'),
    trigger: z.enum(['auto', 'manual']).optional(),
    preTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({ type: z.literal('compaction_start') }),
  z.object({ type: z.literal('compaction_end'), failed: z.boolean().optional() }),
  z.object({ type: z.literal('auto_retry_start'), attempt: z.number().int() }),
  z.object({ type: z.literal('auto_retry_end'), attempt: z.number().int() }),
  z.object({ type: z.literal('steer'), text: z.string() }),
  z.object({ type: z.literal('usage'), usage: agentTokenUsageSchema }),
  z.object({ type: z.literal('bg_task'), task: backgroundTaskSchema }),
  z.object({ type: z.literal('done'), usage: agentTokenUsageSchema }),
  z.object({
    type: z.literal('error'),
    error: z.object({
      message: z.string(),
      retryable: z.boolean(),
      processCrash: z.boolean().optional(),
      failureCode: stepFailureCodeSchema.optional(),
      failureDetail: stepFailureDetailSchema.optional(),
    }),
  }),
]);
export type StepEvent = z.infer<typeof stepEventSchema>;

export interface AgentBackendCapabilities {
  readonly name: string;
  readonly thinkingLevels: readonly string[];
  readonly oauthProviders: readonly string[];
  readonly compaction: boolean;
  readonly sessionResume: boolean;
  readonly steering?: boolean;
}

/** Context size, in tokens, at which every Coordinator runtime compacts its conversation. */
export const COORDINATOR_COMPACT_AT = 150_000;

export const WORKER_COMPACT_AT = 135_000;

const HAIKU_5_5_PATTERN = /(?:^|\/)claude-haiku-5[.-]5(?:\b|$)/i;
const HAIKU_COORDINATOR_COMPACT_AT = 85_000;
const HAIKU_WORKER_COMPACT_AT = 80_000;
const ONE_MILLION_WINDOW_MIN = 900_000;
const ONE_MILLION_COORDINATOR_COMPACT_AT = 367_000;
const ONE_MILLION_WORKER_COMPACT_AT = 320_000;
const MID_LARGE_WINDOW_MIN = 250_000;
const MID_LARGE_COORDINATOR_CAP = 300_000;
const MID_LARGE_WORKER_CAP = 260_000;

export function compactAtForModel(input: {
  kind: 'coordinator' | 'task';
  contextWindow: number;
  modelId?: string | null;
}): number {
  if (input.modelId && HAIKU_5_5_PATTERN.test(input.modelId)) {
    return input.kind === 'coordinator' ? HAIKU_COORDINATOR_COMPACT_AT : HAIKU_WORKER_COMPACT_AT;
  }
  if (input.contextWindow >= ONE_MILLION_WINDOW_MIN) {
    return input.kind === 'coordinator'
      ? ONE_MILLION_COORDINATOR_COMPACT_AT
      : ONE_MILLION_WORKER_COMPACT_AT;
  }
  if (input.contextWindow >= MID_LARGE_WINDOW_MIN) {
    return input.kind === 'coordinator'
      ? Math.min(MID_LARGE_COORDINATOR_CAP, Math.floor(input.contextWindow * 0.85))
      : Math.min(MID_LARGE_WORKER_CAP, Math.floor(input.contextWindow * 0.8));
  }
  return input.kind === 'coordinator' ? COORDINATOR_COMPACT_AT : WORKER_COMPACT_AT;
}

export interface SessionOpts {
  provider: ProviderConfig;
  compactAt?: number;
  slimBeforeRetry?: boolean;
  lockedDown?: boolean;
  modelId: string;
  thinkingLevel?: string;
  systemPrompt?: string;
  systemPromptOnNewSession?: boolean;
  tools?: ToolSpec[];
  remoteTools?: RemoteToolDef[];
  executeRemoteTool?: (
    name: string,
    params: Record<string, unknown>,
    meta?: { subagent?: boolean },
  ) => Promise<string>;
  localTools?: LocalToolDef[];
  mcpServers?: McpEndpoint[];
  skillsAllowlist?: string[];
  injectedSkills?: string[];
  onSkillsResolved?: (names: {
    injected: string[];
    omitted: string[];
    unrendered: string[];
  }) => void;
  teamSkillsDir?: string;
  readOnly?: boolean;
  remoteToolsOnly?: boolean;
  hostMcp?: boolean;
  env?: Record<string, string>;
  secrets?: () => readonly (string | undefined)[];
  log?: { mcp?: (line: string) => void };
  telemetry?: StepOtelContext;
  cwd: string;
  prompt?: string;
  promptImages?: readonly DeliveredImage[];
  onClaudeRateLimit?: (notice: ClaudeRateLimitNotice) => void;
  onWorkspaceWait?: (notice: { waitMs: number }) => void;
}

export interface DeliveredImage {
  data: string;
  mimeType: string;
}

export interface AgentSessionHandle {
  readonly sessionId: string;
  readonly sessionFile?: string;
  readonly events: AsyncIterable<StepEvent>;
  steer(text: string, images?: readonly DeliveredImage[]): Promise<void>;
  stop(): Promise<void>;
  stopTask?(taskId: string): Promise<void>;
  usage(): AgentTokenUsage;
}

export interface BriefChannel {
  readonly backendId: BriefBackendId;
  composeBody(opts: SessionOpts, base: string | undefined): string;
}

export interface DescribableImage {
  data: string;
  mimeType: string;
  fileName?: string;
}

export interface ImageDescription {
  text: string;
  attribution: string;
}

export interface AgentBackend {
  readonly capabilities: AgentBackendCapabilities;
  readonly brief?: BriefChannel;
  createSession(opts: SessionOpts): Promise<AgentSessionHandle>;
  continueSession(id: string, opts: SessionOpts): Promise<AgentSessionHandle>;
  close?(): void;
  releaseIdle?(): Promise<number> | number;
  idleSessionCount?(): number;
  adaptProviderCompat?(provider: ProviderConfig, errorMessage: string): ProviderConfig | null;
  modelSupportsImages?(provider: ProviderConfig, modelId: string): Promise<boolean | null>;
  rememberNoVision?(provider: ProviderConfig, modelId: string): void;
  describeImage?(
    provider: ProviderConfig,
    image: DescribableImage,
  ): Promise<ImageDescription | undefined>;
}

export const BACKEND_RUNTIME_IDS = ['claude-code', 'devin', 'antigravity'] as const;
export type BackendRuntimeId = (typeof BACKEND_RUNTIME_IDS)[number];

export function isBackendRuntimeId(v: unknown): v is BackendRuntimeId {
  return typeof v === 'string' && (BACKEND_RUNTIME_IDS as readonly string[]).includes(v);
}

export const sessionRefSchema = z.object({
  conversationId: recordId,
  sessionId: z.string().nullable(),
});
export type SessionRef = z.infer<typeof sessionRefSchema>;
