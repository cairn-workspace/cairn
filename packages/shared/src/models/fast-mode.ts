import { z } from 'zod';

export const CODEX_FAST_SERVICE_TIER = 'fast' as const;

export const SUPPORTED_SERVICE_TIERS = ['default', 'fast', 'priority', 'flex'] as const;
export const serviceTierSchema = z.enum(SUPPORTED_SERVICE_TIERS);
export type ServiceTier = z.infer<typeof serviceTierSchema>;

export const modelOptionDetailSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(128).optional(),
  description: z.string().min(1).max(512).optional(),
});
export type ModelOptionDetail = z.infer<typeof modelOptionDetailSchema>;

export const FAST_MODE_SERVICE_TIERS = ['fast', 'priority'] as const;
const FAST_MODE_SERVICE_TIER_SET: ReadonlySet<string> = new Set(FAST_MODE_SERVICE_TIERS);

const FAST_MODE_MODEL_PATTERNS: readonly RegExp[] = [
  /^gpt-6(?:\.\d+)?-(?:astra|sol|terra|luna)(?:-\d{4}-\d{2}-\d{2})?$/i,
  /^gpt-5\.6-(?:sol|terra)(?:-\d{4}-\d{2}-\d{2})?$/i,
  /^gpt-5\.4-codex(?:-\d{4}-\d{2}-\d{2})?$/i,
];

const FAST_MODE_ELIGIBLE_RUNTIMES: ReadonlySet<string> = new Set(['codex', 'pi']);
const FAST_MODE_ELIGIBLE_PROVIDERS: ReadonlySet<string> = new Set([
  'openai',
  'openai-codex',
  'codex',
]);

export function isFastModeServiceTier(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return FAST_MODE_SERVICE_TIER_SET.has(value.trim().toLowerCase());
}

export function resolveServiceTierFromOptions(input: {
  readonly serviceTier?: ServiceTier | undefined;
  readonly fastMode?: boolean | undefined;
}): ServiceTier | undefined {
  if (input.serviceTier !== undefined) return input.serviceTier;
  if (input.fastMode === true) return CODEX_FAST_SERVICE_TIER;
  if (input.fastMode === false) return 'default';
  return undefined;
}

export interface ModelFastModeOptions {
  readonly runtime?: string | undefined;
  readonly provider?: string | undefined;
  readonly serviceTiers?: readonly string[] | undefined;
}

function stripModelProviderPrefix(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function modelSupportsFastMode(
  modelId: string,
  options: ModelFastModeOptions = {},
): boolean {
  if (options.serviceTiers !== undefined) {
    return options.serviceTiers.some((tier) => isFastModeServiceTier(tier));
  }
  const normalizedId = stripModelProviderPrefix(modelId);
  if (normalizedId === '') return false;
  if (options.runtime !== undefined && !FAST_MODE_ELIGIBLE_RUNTIMES.has(options.runtime)) {
    return false;
  }
  if (
    options.provider !== undefined &&
    !FAST_MODE_ELIGIBLE_PROVIDERS.has(options.provider.trim().toLowerCase())
  ) {
    return false;
  }
  return FAST_MODE_MODEL_PATTERNS.some((pattern) => pattern.test(normalizedId));
}
