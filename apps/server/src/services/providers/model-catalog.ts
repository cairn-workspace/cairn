import type { ChiefUsageModelEntry } from '@cairn/shared';
import {
  acpProviderId,
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_DEVIN_MODELS,
  formatModelDisplayName,
  MODEL_SOURCE_RUNTIME_LABELS,
  normalizeModelDisplayName,
  parseModelKey,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, provider } from '../../db/schema.js';
import { stepRuntimeFor } from '../tasks/dispatch-eligibility.js';

export interface TeamModelCatalog {
  providers: Map<string, { label: string; models: Map<string, string> }>;
  devinModels: Map<string, string>;
  antigravityModels: Map<string, string>;
  claudeModels: Map<string, string>;
  runtimeModels: Map<string, Map<string, string>>;
}

function addModels(
  target: Map<string, string>,
  rows: readonly { id: string; name: string; free?: boolean }[],
) {
  for (const row of rows) {
    if (row.id === '') continue;
    const normalized = normalizeModelDisplayName(
      row.id,
      row.name,
      row.free !== undefined ? { free: row.free } : undefined,
    );
    if (normalized !== '') target.set(row.id, normalized);
  }
}

export function loadTeamModelCatalog(
  db: Db,
  teamId: string,
  options: {
    includeBuiltins?: boolean;
    machines?: readonly Pick<typeof machine.$inferSelect, 'capabilities' | 'claudeCodeReport'>[];
    providers?: readonly Pick<typeof provider.$inferSelect, 'providerId' | 'label' | 'models'>[];
  } = {},
): TeamModelCatalog {
  const includeBuiltins = options.includeBuiltins ?? true;
  const providers = new Map<string, { label: string; models: Map<string, string> }>();
  const providerRows =
    options.providers ??
    db
      .select({ providerId: provider.providerId, label: provider.label, models: provider.models })
      .from(provider)
      .where(eq(provider.teamId, teamId))
      .all();
  for (const row of providerRows) {
    const models = new Map<string, string>();
    addModels(models, row.models);
    providers.set(row.providerId, { label: row.label, models });
  }

  const devinModels = new Map<string, string>();
  const antigravityModels = new Map<string, string>();
  const claudeModels = new Map<string, string>();
  const runtimeModels = new Map<string, Map<string, string>>();
  if (includeBuiltins) {
    addModels(devinModels, DEFAULT_DEVIN_MODELS);
    addModels(antigravityModels, DEFAULT_ANTIGRAVITY_MODELS);
    addModels(claudeModels, DEFAULT_CLAUDE_CODE_MODELS);
  }

  const machineRows =
    options.machines ??
    db
      .select({ capabilities: machine.capabilities, claudeCodeReport: machine.claudeCodeReport })
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .all();
  for (const row of machineRows) {
    addModels(devinModels, row.capabilities?.devin?.models ?? []);
    addModels(antigravityModels, row.capabilities?.antigravity?.models ?? []);
    addModels(claudeModels, row.claudeCodeReport?.models ?? []);
    for (const entry of row.capabilities?.runtimes ?? []) {
      const models = entry.models ?? [];
      if (models.length === 0) continue;
      if (entry.runtime === 'devin') {
        addModels(devinModels, models);
      } else if (entry.runtime === 'antigravity') {
        addModels(antigravityModels, models);
      } else if (entry.runtime === 'claude') {
        addModels(claudeModels, models);
      } else {
        let map = runtimeModels.get(entry.runtime);
        if (map === undefined) {
          map = new Map<string, string>();
          runtimeModels.set(entry.runtime, map);
        }
        addModels(map, models);
      }
    }
    for (const agent of row.capabilities?.acp?.agents ?? []) {
      if (agent.status !== 'available') continue;
      const providerKey = acpProviderId(agent.id);
      const existing = providers.get(providerKey);
      const models = existing?.models ?? new Map<string, string>();
      addModels(models, agent.models ?? []);
      if (existing === undefined) {
        providers.set(providerKey, { label: agent.name, models });
      }
    }
  }

  const migratedDevin = providers.get('devin');
  if (migratedDevin !== undefined) {
    for (const [id, name] of migratedDevin.models) devinModels.set(id, name);
  }

  return { providers, devinModels, antigravityModels, claudeModels, runtimeModels };
}

function inferProviderFromModelId(catalog: TeamModelCatalog, modelId: string): string | null {
  if (catalog.devinModels.has(modelId) || /^swe-/i.test(modelId)) return 'devin';
  if (catalog.antigravityModels.has(modelId)) return 'antigravity';
  if (catalog.claudeModels.has(modelId)) return 'claude-code';
  for (const [runtimeId, models] of catalog.runtimeModels) {
    if (models.has(modelId)) return runtimeId;
  }
  return null;
}

const RUNTIME_PROVIDER_LABELS: Record<string, string> = {
  ...MODEL_SOURCE_RUNTIME_LABELS,
  pi: 'Cairn',
  gemini: 'Gemini',
  'opencode-go': 'OpenCode Go',
};

export function resolveTeamModelEntry(
  catalog: TeamModelCatalog,
  raw: string,
  fallbackProvider: string | null = null,
  options: { formatFallback?: boolean } = {},
): ChiefUsageModelEntry {
  const formatFallback = options.formatFallback ?? true;
  const { provider: prefix, modelId } = parseModelKey(raw);
  const resolvedProvider = prefix ?? fallbackProvider ?? inferProviderFromModelId(catalog, modelId);
  const runtime = resolvedProvider !== null ? stepRuntimeFor(resolvedProvider) : null;
  const providerRow =
    resolvedProvider !== null ? catalog.providers.get(resolvedProvider) : undefined;
  const providerLabel =
    providerRow?.label ??
    (resolvedProvider !== null
      ? (RUNTIME_PROVIDER_LABELS[resolvedProvider] ?? resolvedProvider)
      : null);
  const catalogName =
    providerRow?.models.get(modelId) ??
    (runtime === 'devin'
      ? catalog.devinModels.get(modelId)
      : runtime === 'antigravity'
        ? catalog.antigravityModels.get(modelId)
        : runtime === 'claude-code'
          ? catalog.claudeModels.get(modelId)
          : resolvedProvider !== null
            ? catalog.runtimeModels.get(resolvedProvider)?.get(modelId)
            : undefined);
  const modelName =
    catalogName !== undefined && catalogName !== '' && catalogName !== modelId
      ? catalogName
      : formatFallback
        ? formatModelDisplayName(modelId)
        : modelId;
  return {
    raw,
    provider: resolvedProvider,
    providerLabel,
    modelId,
    modelName,
    runtime,
  };
}
