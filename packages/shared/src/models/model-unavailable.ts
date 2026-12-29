import { z } from 'zod';
import { nonBlankText } from '../protocol/common.js';
import { thinkingLevelSchema } from './thinking-levels.js';
import type { TopModel } from './top-models.js';

export const UNAVAILABLE_FAVORITES_MAX = 3;

const MODEL_STOP_CODES: ReadonlySet<string> = new Set([
  'auth',
  'quota',
  'rate_limit',
  'rate_limit_exhausted',
  'spend_limit',
  'model_unavailable',
]);

export function isModelStop(code: string | null | undefined): boolean {
  return code != null && MODEL_STOP_CODES.has(code);
}

export const pickModelBodySchema = z.object({
  provider: nonBlankText,
  modelId: nonBlankText,
  thinkingLevel: thinkingLevelSchema.nullable(),
});
export type PickModelBody = z.infer<typeof pickModelBodySchema>;

export interface UsableFavorite extends TopModel {
  name: string;
  wireModelId: string;
}
