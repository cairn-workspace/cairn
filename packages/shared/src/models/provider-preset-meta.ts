import type { ProviderApi } from './provider.js';

export {
  OAUTH_FAMILIES,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_IDS,
  PROVIDER_XAI_PRESET,
  type ProviderApi,
  type ProviderModel,
} from './provider.js';
export { PROVIDER_PRESET_LABELS } from './provider-preset-labels.js';
export {
  AGGREGATOR_PRESET_IDS,
  MAX_DEFAULT_PICKS,
  newestPerFamily,
  PRESET_GROUPS,
  PROVIDER_PRESET_GROUP,
  type PresetGroup,
  SUBSCRIPTION_PRESET_IDS,
} from './provider-presets.js';

export interface ProviderPresetMeta {
  readonly baseUrl: string;
  readonly api: ProviderApi;
  readonly authHeader: boolean;
  readonly picks: readonly string[];
}

function createPresetMetaLookup(
  entries: Record<string, ProviderPresetMeta>,
): Readonly<Record<string, ProviderPresetMeta>> {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

export const PROVIDER_PRESET_META: Readonly<Record<string, ProviderPresetMeta>> =
  createPresetMetaLookup({
    xai: {
      baseUrl: 'https://api.x.ai/v1',
      api: 'openai-responses',
      authHeader: false,
      picks: ['grok-4.7'],
    },
    'ant-ling': {
      baseUrl: 'https://api.ant-ling.com/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['Ling-3.2-flash', 'Ling-3.0-tiny', 'Ling-3.0-flash-VL'],
    },
    anthropic: {
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      authHeader: false,
      picks: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
    },
    baseten: {
      baseUrl: 'https://inference.baseten.co/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    cerebras: {
      baseUrl: 'https://api.cerebras.ai/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['qwen-3.8-27b', 'inkling-2-small', 'gpt-oss-120b'],
    },
    'cloudflare-ai-gateway': {
      baseUrl:
        'https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/openai',
      api: 'openai-responses',
      authHeader: false,
      picks: [],
    },
    'cloudflare-workers-ai': {
      baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    deepseek: {
      baseUrl: 'https://api.deepseek.com',
      api: 'openai-completions',
      authHeader: false,
      picks: ['deepseek-v4-pro', 'deepseek-flash'],
    },
    fireworks: {
      baseUrl: 'https://api.fireworks.ai/inference',
      api: 'anthropic-messages',
      authHeader: false,
      picks: [],
    },
    groq: {
      baseUrl: 'https://api.groq.com/openai/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['qwen/qwen3.8-27b', 'openai/gpt-oss-safeguard-20b', 'openai/gpt-oss-120b'],
    },
    huggingface: {
      baseUrl: 'https://router.huggingface.co/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    'kimi-coding': {
      baseUrl: 'https://api.kimi.com/coding/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [
        'kimi-for-coding-highspeed',
        'kimi-for-coding',
        'k3.1-pro-highspeed',
        'k3.1-pro',
        'k3-256k',
        'k3',
      ],
    },
    minimax: {
      baseUrl: 'https://api.minimax.io/anthropic',
      api: 'anthropic-messages',
      authHeader: false,
      picks: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M2.7-highspeed'],
    },
    'minimax-cn': {
      baseUrl: 'https://api.minimaxi.com/anthropic',
      api: 'anthropic-messages',
      authHeader: false,
      picks: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M2.7-highspeed'],
    },
    moonshotai: {
      baseUrl: 'https://api.moonshot.ai/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [
        'kimi-k3.1-pro-highspeed',
        'kimi-k3.1-pro',
        'kimi-k3',
        'kimi-k2.7-code-highspeed',
        'kimi-k2.7-code',
      ],
    },
    'moonshotai-cn': {
      baseUrl: 'https://api.moonshot.cn/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [
        'kimi-k3.1-pro-highspeed',
        'kimi-k3.1-pro',
        'kimi-k3',
        'kimi-k2.7-code-highspeed',
        'kimi-k2.7-code',
      ],
    },
    nvidia: {
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      api: 'openai-responses',
      authHeader: false,
      picks: [],
    },
    opencode: {
      baseUrl: 'https://opencode.ai/inference/openai/v1',
      api: 'openai-responses',
      authHeader: false,
      picks: [],
    },
    'opencode-go': {
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    openrouter: {
      baseUrl: 'https://openrouter.ai/api/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    'qwen-token-plan': {
      baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    'qwen-token-plan-cn': {
      baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    'qwen-token-plan-individual': {
      baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [
        'qwen4-max',
        'qwen3.8-flash',
        'qwen3.7-plus',
        'glm-5.3',
        'deepseek-v4.1-flash-1017',
        'deepseek-v4-pro-0813',
      ],
    },
    together: {
      baseUrl: 'https://api.together.ai/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: [],
    },
    'vercel-ai-gateway': {
      baseUrl: 'https://ai-gateway.vercel.sh',
      api: 'anthropic-messages',
      authHeader: false,
      picks: [],
    },
    xiaomi: {
      baseUrl: 'https://api.xiaomimimo.com/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['mimo-v2.6-pro-ultraspeed', 'mimo-v2.6-pro', 'mimo-v2.6-flash'],
    },
    'xiaomi-token-plan-ams': {
      baseUrl: 'https://token-plan-ams.xiaomimimo.com/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['mimo-v2.6-pro-ultraspeed', 'mimo-v2.6-pro', 'mimo-v2.6-flash'],
    },
    'xiaomi-token-plan-cn': {
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['mimo-v2.6-pro-ultraspeed', 'mimo-v2.6-pro', 'mimo-v2.6-flash'],
    },
    'xiaomi-token-plan-sgp': {
      baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
      api: 'openai-completions',
      authHeader: false,
      picks: ['mimo-v2.6-pro-ultraspeed', 'mimo-v2.6-pro', 'mimo-v2.6-flash'],
    },
    'z-ai': {
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
      api: 'openai-completions',
      authHeader: false,
      picks: ['glm-5.4', 'glm-5.3-flash'],
    },
    'z-ai-coding-cn': {
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      api: 'openai-completions',
      authHeader: false,
      picks: ['glm-5.4', 'glm-5.3-flash'],
    },
  });

function normalizeBaseUrl(url: string): string {
  let trimmed = url.trim();
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.toLowerCase();
}

export function defaultAuthHeaderForProvider(providerId: string, api: ProviderApi): boolean {
  const meta = PROVIDER_PRESET_META[providerId];
  if (meta !== undefined) return meta.authHeader;
  return api !== 'anthropic-messages';
}

export function isPresetAnthropicAuthHeaderMismatch(row: {
  providerId: string;
  api: ProviderApi;
  baseUrl: string;
  authHeader: boolean;
}): boolean {
  if (!row.authHeader || row.api !== 'anthropic-messages') return false;
  const meta = PROVIDER_PRESET_META[row.providerId];
  if (meta?.api !== 'anthropic-messages' || meta.authHeader !== false) return false;
  return normalizeBaseUrl(row.baseUrl) === normalizeBaseUrl(meta.baseUrl);
}

export function maskProviderApiKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 8) return `••••${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}
