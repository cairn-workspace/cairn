import { MODEL_SOURCE_RUNTIME_LABELS } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { provider } from '../../db/schema.js';
import { nextProviderVersion } from './provider-configuration.js';
import type { CatalogDeps } from './provider-harness-sources.js';
import { taskRunnableSources } from './provider-model-sources.js';
import type { ProviderDeps } from './provider-store.js';

export {
  getProvidersEnvelope,
  listAcpSources,
  listActiveTeamMachines,
  listAntigravitySources,
  listCatalogOarHarnessSources,
  listClaudeCodeSources,
  listDevinSources,
  listProviders,
  providerPresets,
  readProviderOrder,
  writeProviderOrder,
} from './provider-harness-sources.js';
export {
  getModelSources,
  listVendorModelSources,
  readSubscriptionModels,
  taskRunnableSources,
  writeSubscriptionModels,
} from './provider-model-sources.js';
export {
  deleteProvider,
  updateProvider,
} from './provider-mutations.js';
export {
  createProvider,
  openProviderKey,
  type ProviderBody,
  type ProviderDeps,
  toProviderRecord,
} from './provider-store.js';

export function taskModelCandidates(deps: CatalogDeps, teamId: string) {
  const seen = new Set<string>();
  const rows: { provider: string; providerLabel: string; modelId: string; modelName: string }[] =
    [];
  for (const source of taskRunnableSources(deps, teamId)) {
    const provider = source.provider ?? source.runtime;
    for (const model of source.models) {
      if (model.id === '') continue;
      const key = `${provider}/${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        provider,
        providerLabel: source.providerLabel ?? MODEL_SOURCE_RUNTIME_LABELS[source.runtime],
        modelId: model.id,
        modelName: model.name,
      });
    }
  }
  return rows;
}

export function markProviderModelTextOnly(
  deps: ProviderDeps,
  teamId: string,
  providerId: string,
  modelId: string,
): void {
  const row = deps.db
    .select()
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, providerId)))
    .get();
  if (!row?.models.some((m) => m.id === modelId)) return;
  deps.db
    .update(provider)
    .set({
      models: row.models.map((m) => (m.id === modelId ? { ...m, input: ['text' as const] } : m)),
      updatedAt: nextProviderVersion(),
    })
    .where(eq(provider.id, row.id))
    .run();
}
