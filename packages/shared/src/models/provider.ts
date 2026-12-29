import { z } from 'zod';
import { epochMs, recordId } from '../protocol/common.js';
import { httpsUrlSchema } from '../tools/external-url.js';

export const providerApiSchema = z.enum([
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
]);
export type ProviderApi = z.infer<typeof providerApiSchema>;

export const modelCostRatesSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});
export type ModelCostRates = z.infer<typeof modelCostRatesSchema>;

export const providerModelSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  free: z.boolean().optional(),
  cost: modelCostRatesSchema.optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  input: z
    .array(z.enum(['text', 'image']))
    .min(1)
    .optional(),
});
export type ProviderModel = z.infer<typeof providerModelSchema>;

export const providerCompatSchema = z.object({
  supportsDeveloperRole: z.boolean().optional(),
  maxTokensField: z.enum(['max_completion_tokens', 'max_tokens']).optional(),
  supportsStore: z.boolean().optional(),
});
export type ProviderCompat = z.infer<typeof providerCompatSchema>;

const providerConfigurationFingerprintSchema = z.string().regex(/^[a-f0-9]{32}$/);

export const providerRecordSchema = z.object({
  kind: z.literal('custom'),
  providerId: z.string(),
  label: z.string(),
  accountName: z.string().nullable().optional(),
  baseUrl: z.string(),
  api: providerApiSchema,
  authHeader: z.boolean(),
  compat: providerCompatSchema,
  configurationFingerprint: providerConfigurationFingerprintSchema.optional(),
  models: z.array(providerModelSchema),
  id: recordId,
  createdBy: recordId,
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type ProviderRecord = z.infer<typeof providerRecordSchema>;

const BASE_URL_PLACEHOLDER_RE = /\{[^}]+\}/;

export function isValidProviderBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '' || BASE_URL_PLACEHOLDER_RE.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
}

export const PROVIDER_ID_MAX = 128;
export const PROVIDER_LABEL_MAX = 120;
export const PROVIDER_BASE_URL_MAX = 2048;
export const PROVIDER_API_KEY_MAX = 4096;

const providerIdSchema = z.string().trim().min(1).max(PROVIDER_ID_MAX);
const providerLabelSchema = z.string().trim().min(1).max(PROVIDER_LABEL_MAX);
const providerBaseUrlSchema = z
  .string()
  .trim()
  .max(PROVIDER_BASE_URL_MAX)
  .refine(isValidProviderBaseUrl, 'baseUrl must be a valid http(s) URL');

export const createProviderBodySchema = z.object({
  providerId: providerIdSchema,
  label: providerLabelSchema,
  baseUrl: providerBaseUrlSchema,
  api: providerApiSchema,
  authHeader: z.boolean().optional(),
  compat: providerCompatSchema.optional(),
  models: z.array(providerModelSchema).optional(),
  apiKey: z.string().max(PROVIDER_API_KEY_MAX).nullish(),
});
export type CreateProviderBody = z.infer<typeof createProviderBodySchema>;

export const patchProviderBodySchema = createProviderBodySchema.partial();
export type PatchProviderBody = z.infer<typeof patchProviderBodySchema>;

export const testProviderBodySchema = z.object({
  model: z.string().min(1).max(256).optional(),
});

export const providerFailureSchema = z.enum([
  'auth',
  'not-found',
  'rate-limit',
  'timeout',
  'upstream',
  'invalid',
  'network',
  'no-model',
  'tools',
]);
export type ProviderFailure = z.infer<typeof providerFailureSchema>;

export const providerTestResultSchema = z.strictObject({
  status: z.enum(['ok', 'failed']),
  reason: z.string().nullable(),
  failure: providerFailureSchema.nullable(),
  httpStatus: z.number().int().nullable(),
  detail: z.string().nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
});
export type ProviderTestResult = z.infer<typeof providerTestResultSchema>;

export const teamProviderTestResultSchema = providerTestResultSchema.extend({
  configurationFingerprint: providerConfigurationFingerprintSchema,
});
export type TeamProviderTestResult = z.infer<typeof teamProviderTestResultSchema>;

export const upstreamModelsResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    models: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  }),
  z.strictObject({
    status: z.literal('failed'),
    failure: providerFailureSchema,
    httpStatus: z.number().int().nullable(),
  }),
  z.strictObject({
    status: z.literal('fallback'),
    failure: providerFailureSchema,
    httpStatus: z.number().int().nullable(),
    models: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  }),
]);
export type UpstreamModelsResult = z.infer<typeof upstreamModelsResultSchema>;

export const probeProviderModelsRequestSchema = z.object({
  providerId: z.string().min(1).max(PROVIDER_ID_MAX),
  baseUrl: z.string().min(1).max(PROVIDER_BASE_URL_MAX),
  api: providerApiSchema,
  authHeader: z.boolean().optional(),
  apiKey: z.string().max(PROVIDER_API_KEY_MAX).nullish(),
});
export type ProbeProviderModelsRequest = z.infer<typeof probeProviderModelsRequestSchema>;

export const probeProviderModelsResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    models: z.array(z.strictObject({ id: z.string(), name: z.string() })),
    detail: z.string().nullable(),
  }),
  z.strictObject({
    status: z.literal('fallback'),
    failure: providerFailureSchema,
    httpStatus: z.number().int().nullable(),
    models: z.array(z.strictObject({ id: z.string(), name: z.string() })),
    detail: z.string().nullable(),
  }),
  z.strictObject({
    status: z.literal('failed'),
    failure: providerFailureSchema,
    httpStatus: z.number().int().nullable(),
    detail: z.string().nullable(),
  }),
]);
export type ProbeProviderModelsResult = z.infer<typeof probeProviderModelsResultSchema>;

export const PROVIDER_PRESET_IDS = [
  'github-copilot',
  'openai-codex',
  'xai',
  'amazon-bedrock',
  'ant-ling',
  'anthropic',
  'baseten',
  'cerebras',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'deepseek',
  'fireworks',
  'google',
  'google-vertex',
  'groq',
  'huggingface',
  'kimi-coding',
  'minimax',
  'minimax-cn',
  'mistral',
  'moonshotai',
  'moonshotai-cn',
  'nvidia',
  'openai',
  'opencode',
  'opencode-go',
  'openrouter',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-token-plan-individual',
  'together',
  'vercel-ai-gateway',
  'xiaomi',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-cn',
  'xiaomi-token-plan-sgp',
  'z-ai',
  'z-ai-coding-cn',
] as const;

export const PROVIDER_OAUTH_PRESET_IDS = ['github-copilot', 'openai-codex'] as const;

export const PROVIDER_XAI_PRESET = {
  id: 'xai',
  auth: 'api_key',
  oauthLabel: 'Sign in with SuperGrok or X Premium',
} as const;

export const PROVIDER_CODEX_PRESET = {
  id: 'openai-codex',
  modelsUrl: 'https://chatgpt.com/backend-api/codex/models?client_version=0.166.0',
} as const;

export const providerPresetSchema = z.object({
  id: z.string(),
  auth: z.enum(['api_key', 'oauth']),
  oauthLabel: z.string().optional(),
});
export type ProviderPreset = z.infer<typeof providerPresetSchema>;

export interface OAuthFamily {
  presetId: string;
  providerLabel: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  providerBaseUrl: string;
  providerApi: ProviderApi;
}

export const OAUTH_FAMILIES: readonly OAuthFamily[] = [
  {
    presetId: 'github-copilot',
    providerLabel: 'GitHub Copilot',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user',
    providerBaseUrl: 'https://api.githubcopilot.com',
    providerApi: 'openai-completions',
  },
];

export const oauthAuthorizeResponseSchema = z.object({
  authorizationUrl: httpsUrlSchema,
});
export type OAuthAuthorizeResponse = z.infer<typeof oauthAuthorizeResponseSchema>;

export const xaiDeviceStartResponseSchema = z.object({
  state: z.string(),
  userCode: z.string(),
  verificationUri: httpsUrlSchema,
  intervalSeconds: z.number().positive(),
  expiresInSeconds: z.number().positive(),
});
export type XaiDeviceStartResponse = z.infer<typeof xaiDeviceStartResponseSchema>;

export const xaiDevicePollResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), intervalSeconds: z.number().positive() }),
  z.object({ status: z.literal('complete'), created: z.boolean().optional() }),
  z.object({ status: z.literal('superseded') }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('expired') }),
]);
export type XaiDevicePollResponse = z.infer<typeof xaiDevicePollResponseSchema>;

export type CodexDeviceStartResponse = XaiDeviceStartResponse;

export type CodexDevicePollResponse = XaiDevicePollResponse;
