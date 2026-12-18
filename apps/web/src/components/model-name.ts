import { formatModelDisplayName, parseModelKey } from '@cairn/shared';
import type { ModelOption } from '../fixtures/records.js';

export interface ModelRef {
  modelId: string;
  provider?: string | null;
  catalogName?: string | null;
}

export function parsedModelRef(ref: ModelRef): { modelId: string; provider: string | null } {
  const parsed = parseModelKey(ref.modelId.trim());
  return { modelId: parsed.modelId, provider: ref.provider ?? parsed.provider };
}

function catalogEntryOf(ref: ModelRef, options: readonly ModelOption[]): ModelOption | undefined {
  const { modelId, provider } = parsedModelRef(ref);
  const exact =
    provider === null
      ? undefined
      : options.find((option) => option.provider === provider && option.modelId === modelId);
  if (exact !== undefined) return exact;
  const byId = options.filter((option) => option.modelId === modelId);
  return byId.length === 1 ? byId[0] : undefined;
}

export function modelNameFor(ref: ModelRef, options: readonly ModelOption[] = []): string {
  const given = ref.catalogName?.trim();
  if (given !== undefined && given !== '') return given;
  const { modelId } = parsedModelRef(ref);
  return catalogEntryOf(ref, options)?.modelName ?? formatModelDisplayName(modelId);
}
