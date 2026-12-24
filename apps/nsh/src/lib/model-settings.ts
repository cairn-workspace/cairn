import type { CairnModelChoice, CairnProject, ModelCatalogItem, ProviderModelGroup } from "../api/types";

export interface TopModelEntry {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
}

export interface ProjectModelOverrideRow {
  project: CairnProject;
  override: CairnModelChoice;
}

function modelIdentityOf(entry: {
  provider?: string | null;
  providerId?: string | null;
  vendor?: string | null;
  modelId?: string | null;
  id?: string | null;
  name?: string | null;
}): { provider: string; modelId: string } | null {
  const provider = (entry.provider ?? entry.providerId ?? entry.vendor ?? "").trim();
  const modelId = (entry.modelId ?? entry.id ?? entry.name ?? "").trim();
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

export function isFavoriteModel(
  topModels: readonly CairnModelChoice[] | null | undefined,
  provider: string,
  modelId: string,
): boolean {
  for (const item of topModels ?? []) {
    const id = modelIdentityOf(item);
    if (id && id.provider === provider && id.modelId === modelId) {
      return true;
    }
  }
  return false;
}

export function normalizeTopModels(topModels: readonly CairnModelChoice[] | null | undefined): TopModelEntry[] {
  const out: TopModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of topModels ?? []) {
    const id = modelIdentityOf(item);
    if (!id) continue;
    const key = `${id.provider}:${id.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      provider: id.provider,
      modelId: id.modelId,
      thinkingLevel: item.thinkingLevel ?? null,
    });
  }
  return out;
}

export function toggleFavoriteModelList(
  topModels: readonly CairnModelChoice[] | null | undefined,
  target: { provider: string; modelId: string; thinkingLevel?: string | null },
): TopModelEntry[] {
  const current = normalizeTopModels(topModels);
  const exists = current.some((m) => m.provider === target.provider && m.modelId === target.modelId);
  if (exists) {
    return current.filter((m) => !(m.provider === target.provider && m.modelId === target.modelId));
  }
  return [
    ...current,
    {
      provider: target.provider,
      modelId: target.modelId,
      thinkingLevel: target.thinkingLevel ?? null,
    },
  ];
}

export function projectsWithModelOverride(projects: readonly CairnProject[]): ProjectModelOverrideRow[] {
  const rows: ProjectModelOverrideRow[] = [];
  for (const project of projects) {
    if (project.archivedAt != null) continue;
    const override = project.modelOverrides?.coordinator;
    if (!override) continue;
    const id = modelIdentityOf(override);
    if (!id) continue;
    rows.push({
      project,
      override: {
        ...override,
        provider: id.provider,
        modelId: id.modelId,
      },
    });
  }
  return rows;
}

function runnableModelsOf(catalog: readonly ProviderModelGroup[]): ModelCatalogItem[] {
  const out: ModelCatalogItem[] = [];
  for (const group of catalog) {
    if (group.key === "favorites" || group.key === "auto" || group.runnable === false) continue;
    for (const model of group.models) {
      if (model.runnable === false) continue;
      out.push(model);
    }
  }
  return out;
}

export function isModelUnavailable(
  selected: { provider?: string | null; modelId?: string | null } | null | undefined,
  catalog: readonly ProviderModelGroup[],
  ruleIssues?: readonly { use: string; reason: string }[] | null,
): boolean {
  if (ruleIssues?.some((issue) => issue.use === "coordinator")) {
    return true;
  }
  const provider = selected?.provider?.trim();
  const modelId = selected?.modelId?.trim();
  if (!provider || !modelId || provider === "auto") return false;
  const runnable = runnableModelsOf(catalog);
  if (runnable.length === 0) return false;
  return !runnable.some((m) => m.provider === provider && m.modelId === modelId);
}

export function pickFallbackAvailableModel(
  catalog: readonly ProviderModelGroup[],
  current?: { provider?: string | null; modelId?: string | null } | null,
): ModelCatalogItem | null {
  const runnable = runnableModelsOf(catalog);
  if (runnable.length === 0) return null;

  const isSame = (m: ModelCatalogItem) =>
    Boolean(current?.provider && current?.modelId && m.provider === current.provider && m.modelId === current.modelId);

  const runnableByKey = new Map<string, ModelCatalogItem>();
  for (const model of runnable) {
    runnableByKey.set(`${model.provider}:${model.modelId}`, model);
  }

  const favGroup = catalog.find((g) => g.key === "favorites");
  for (const fav of favGroup?.models ?? []) {
    const match = runnableByKey.get(`${fav.provider}:${fav.modelId}`);
    if (match && !isSame(match)) return match;
  }

  if (current?.provider) {
    const sameProvider = runnable.find((m) => m.provider === current.provider && !isSame(m));
    if (sameProvider) return sameProvider;
  }

  return runnable.find((m) => !isSame(m)) ?? runnable[0] ?? null;
}
