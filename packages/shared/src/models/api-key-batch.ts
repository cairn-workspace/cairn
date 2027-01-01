import { z } from 'zod';
import {
  PROVIDER_PRESET_LABELS,
  PROVIDER_PRESET_META,
  type ProviderApi,
  type ProviderModel,
} from './provider-preset-meta.js';

export type ApiKeyBatchInvalidReason =
  'empty-key' | 'placeholder-key' | 'malformed-key' | 'unknown-vendor';

export interface ParsedApiKeyLine {
  line: number;
  envKey: string | null;
  apiKey: string;
  maskedKey: string;
  vendor: string | null;
  label: string | null;
  invalidReason: ApiKeyBatchInvalidReason | null;
}

const ENV_KEY_TO_VENDOR: Readonly<Record<string, string>> = Object.freeze({
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
  GEMINI_API_KEY: 'google',
  GOOGLE_API_KEY: 'google',
  GOOGLE_AI_API_KEY: 'google',
  GOOGLE_GENERATIVE_AI_API_KEY: 'google',
  OPENROUTER_API_KEY: 'openrouter',
  DEEPSEEK_API_KEY: 'deepseek',
  XAI_API_KEY: 'xai',
  GROQ_API_KEY: 'groq',
  MOONSHOT_API_KEY: 'moonshotai',
  MOONSHOTAI_API_KEY: 'moonshotai',
  KIMI_API_KEY: 'kimi-coding',
  KIMI_CODING_API_KEY: 'kimi-coding',
  MINIMAX_API_KEY: 'minimax',
  TOGETHER_API_KEY: 'together',
  FIREWORKS_API_KEY: 'fireworks',
  CEREBRAS_API_KEY: 'cerebras',
  HF_TOKEN: 'huggingface',
  HUGGINGFACE_API_KEY: 'huggingface',
  HUGGING_FACE_HUB_TOKEN: 'huggingface',
  NVIDIA_API_KEY: 'nvidia',
  ZHIPU_API_KEY: 'z-ai',
  ZAI_API_KEY: 'z-ai',
  Z_AI_API_KEY: 'z-ai',
  DASHSCOPE_API_KEY: 'qwen-token-plan',
  QWEN_API_KEY: 'qwen-token-plan',
  XIAOMI_API_KEY: 'xiaomi',
  MIMO_API_KEY: 'xiaomi',
  BASETEN_API_KEY: 'baseten',
  VERCEL_AI_GATEWAY_API_KEY: 'vercel-ai-gateway',
  AI_GATEWAY_API_KEY: 'vercel-ai-gateway',
});

const PREFIX_VENDOR_RULES: ReadonlyArray<readonly [string, string]> = [
  ['sk-ant-', 'anthropic'],
  ['AIza', 'google'],
  ['sk-or-v1-', 'openrouter'],
  ['xai-', 'xai'],
  ['gsk_', 'groq'],
  ['hf_', 'huggingface'],
  ['nvapi-', 'nvidia'],
  ['fw_', 'fireworks'],
  ['csk-', 'cerebras'],
  ['sk-proj-', 'openai'],
  ['sk-svcacct-', 'openai'],
  ['sk-live-', 'openai'],
  ['sk-', 'openai'],
];

const ENV_LINE_RE = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
const PLACEHOLDER_RE = /^(?:replace[-_]?me|change[-_]?me|todo|placeholder|xxx+|<[^>]+>|\.\.\.)$/i;

function isPlaceholderKey(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.startsWith('your') && lower.includes('key')) return true;
  return PLACEHOLDER_RE.test(value);
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  const commentIdx = trimmed.indexOf(' #');
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

export interface BatchVendorEndpointMeta {
  readonly baseUrl: string;
  readonly api: ProviderApi;
  readonly authHeader: boolean;
  readonly models?: readonly ProviderModel[];
}

const EXTRA_BATCH_VENDOR_META: Readonly<Record<string, BatchVendorEndpointMeta>> = Object.freeze({
  google: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    api: 'openai-completions',
    authHeader: false,
    models: [
      { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', free: true },
      { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite', free: true },
      { id: 'gemini-helium', name: 'Gemini Helium', free: true },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', free: true },
    ],
  },
});

export function resolveBatchVendorMeta(vendor: string): BatchVendorEndpointMeta | null {
  const preset = PROVIDER_PRESET_META[vendor];
  if (preset) {
    return {
      baseUrl: preset.baseUrl,
      api: preset.api,
      authHeader: preset.authHeader,
    };
  }
  return EXTRA_BATCH_VENDOR_META[vendor] ?? null;
}

export function detectApiKeyVendor(envKey: string | null, apiKey: string): string | null {
  if (envKey) {
    const mapped = ENV_KEY_TO_VENDOR[envKey.toUpperCase()];
    if (mapped) return resolveBatchVendorMeta(mapped) ? mapped : null;
  }
  for (const [prefix, vendor] of PREFIX_VENDOR_RULES) {
    if (apiKey.startsWith(prefix)) return resolveBatchVendorMeta(vendor) ? vendor : null;
  }
  return null;
}

export function maskBatchApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length < 10) return '****';
  const head = trimmed.slice(0, Math.min(7, trimmed.length - 4));
  const tail = trimmed.slice(-4);
  return `${head}...${tail}`;
}

export function parseApiKeyBatchText(rawText: string): ParsedApiKeyLine[] {
  const lines = rawText.split(/\r?\n/);
  const results: ParsedApiKeyLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const lineNum = i + 1;
    const match = ENV_LINE_RE.exec(trimmed);
    const envKey = match ? (match[1] ?? null) : null;
    const apiKey = match
      ? unquoteEnvValue(trimmed.slice(match[0].length))
      : unquoteEnvValue(trimmed);
    const vendor = detectApiKeyVendor(envKey, apiKey);
    const label = vendor
      ? ((PROVIDER_PRESET_LABELS as Record<string, string>)[vendor] ?? vendor)
      : null;
    let invalidReason: ApiKeyBatchInvalidReason | null = null;
    if (!apiKey) {
      invalidReason = 'empty-key';
    } else if (isPlaceholderKey(apiKey)) {
      invalidReason = 'placeholder-key';
    } else if (apiKey.length < 8 || /\s/.test(apiKey)) {
      invalidReason = 'malformed-key';
    } else if (!vendor) {
      invalidReason = 'unknown-vendor';
    }
    results.push({
      line: lineNum,
      envKey,
      apiKey,
      maskedKey: maskBatchApiKey(apiKey),
      vendor,
      label,
      invalidReason,
    });
  }
  return results;
}

export const batchImportApiKeysRequestSchema = z.object({
  rawText: z.string().trim().min(1).max(65_536),
  validate: z.boolean().optional(),
});
export type BatchImportApiKeysRequest = z.infer<typeof batchImportApiKeysRequestSchema>;

export const batchImportApiKeyStatusSchema = z.enum(['added', 'duplicate', 'invalid']);
export type BatchImportApiKeyStatus = z.infer<typeof batchImportApiKeyStatusSchema>;

export const batchImportApiKeyItemSchema = z.object({
  line: z.number().int().positive(),
  envKey: z.string().nullable(),
  maskedKey: z.string(),
  vendor: z.string().nullable(),
  label: z.string().nullable(),
  status: batchImportApiKeyStatusSchema,
  providerId: z.string().nullable(),
  reason: z.string().nullable(),
});
export type BatchImportApiKeyItem = z.infer<typeof batchImportApiKeyItemSchema>;

export const batchImportApiKeysResponseSchema = z.object({
  items: z.array(batchImportApiKeyItemSchema),
  summary: z.object({
    added: z.number().int().nonnegative(),
    duplicate: z.number().int().nonnegative(),
    invalid: z.number().int().nonnegative(),
  }),
});
export type BatchImportApiKeysResponse = z.infer<typeof batchImportApiKeysResponseSchema>;
