import { type SecretBox, thinkingLevelSchema } from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { type CoordinatorModelRoute, coordinatorApiKey } from './credentials.js';

export interface ProviderBinding {
  config: CoordinatorModelRoute['config'];
  modelId: string;
  thinkingLevel?: ReturnType<typeof thinkingLevelSchema.parse> | null;
  resolveKey: () => Promise<string | null>;
  observe?: (response: { status: number; headers: Record<string, string> }) => void;
}

export function providerBinding(
  deps: { db: Db; box: SecretBox },
  teamId: string,
  route: CoordinatorModelRoute,
): ProviderBinding {
  const thinkingLevel = thinkingLevelSchema.safeParse(route.thinkingLevel);
  return {
    config: route.config,
    modelId: route.modelId,
    ...(thinkingLevel.success ? { thinkingLevel: thinkingLevel.data } : {}),
    resolveKey: async () => coordinatorApiKey(deps, teamId, route.provider),
  };
}
