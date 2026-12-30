import type { CairnModelChoice, CairnProject, ModelCatalogItem, OptionDetail, ProviderModelGroup } from "../api/types";
import { reorderIds, type DropEdge } from "../ui/drag-reorder";

export const ROLE_NOTE_MAX_LEN = 280;

export interface TopModelEntry {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
  serviceTier?: string | null;
  roleNote?: string | null;
  roleNoteSource?: "auto" | "manual";
}

export interface ResolvedFavoriteModel {
  id: string;
  key: string;
  provider: string;
  modelId: string;
  label: string;
  providerLabel: string;
  thinkingLevel: string | null;
  serviceTier?: string | null;
  roleNote: string | null;
  roleNoteSource?: "auto" | "manual";
  available: boolean;
  free?: boolean;
  thinkingLevels?: readonly string[];
  thinkingDefault?: string;
  thinkingDetails?: readonly OptionDetail[];
  supportsFastMode?: boolean;
  serviceTierDetails?: readonly OptionDetail[];
}

export interface DisplayedFavoriteRow extends ResolvedFavoriteModel {
  starred: boolean;
}

export function favoriteModelKey(entry: { provider: string; modelId: string }): string {
  return `${entry.provider}:${entry.modelId}`;
}

export function normalizeRoleNote(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, ROLE_NOTE_MAX_LEN);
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
    const key = favoriteModelKey(id);
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: TopModelEntry = {
      provider: id.provider,
      modelId: id.modelId,
      thinkingLevel: item.thinkingLevel ?? null,
    };
    if (item.serviceTier != null) entry.serviceTier = item.serviceTier;
    const note = normalizeRoleNote(item.roleNote);
    if (note !== null) entry.roleNote = note;
    out.push(entry);
  }
  return out;
}

export function toggleFavoriteModelList(
  topModels: readonly CairnModelChoice[] | null | undefined,
  target: {
    provider: string;
    modelId: string;
    thinkingLevel?: string | null;
    serviceTier?: string | null;
    roleNote?: string | null;
  },
): TopModelEntry[] {
  const current = normalizeTopModels(topModels);
  const exists = current.some((m) => m.provider === target.provider && m.modelId === target.modelId);
  if (exists) {
    return current.filter((m) => !(m.provider === target.provider && m.modelId === target.modelId));
  }
  const added: TopModelEntry = {
    provider: target.provider,
    modelId: target.modelId,
    thinkingLevel: target.thinkingLevel ?? null,
  };
  if (target.serviceTier != null) added.serviceTier = target.serviceTier;
  const note = normalizeRoleNote(target.roleNote);
  if (note !== null) added.roleNote = note;
  return [...current, added];
}

export function updateFavoriteModelMeta(
  topModels: readonly CairnModelChoice[] | null | undefined,
  target: { provider: string; modelId: string },
  patch: { roleNote?: string | null },
): TopModelEntry[] {
  const current = normalizeTopModels(topModels);
  return current.map((item) => {
    if (item.provider !== target.provider || item.modelId !== target.modelId) return item;
    const next: TopModelEntry = {
      provider: item.provider,
      modelId: item.modelId,
      thinkingLevel: item.thinkingLevel,
    };
    if (item.serviceTier != null) next.serviceTier = item.serviceTier;
    const note = patch.roleNote !== undefined ? normalizeRoleNote(patch.roleNote) : normalizeRoleNote(item.roleNote);
    if (note !== null) next.roleNote = note;
    return next;
  });
}

export function reorderFavoriteModelList(
  topModels: readonly CairnModelChoice[] | null | undefined,
  draggedKey: string,
  targetKey: string,
  edge: DropEdge,
): TopModelEntry[] {
  const current = normalizeTopModels(topModels);
  const keys = current.map(favoriteModelKey);
  const nextKeys = reorderIds(keys, draggedKey, targetKey, edge);
  const byKey = new Map(current.map((entry) => [favoriteModelKey(entry), entry]));
  return nextKeys.flatMap((key) => {
    const item = byKey.get(key);
    return item ? [item] : [];
  });
}

export function resolveFavoriteModels(
  topModels: readonly CairnModelChoice[] | null | undefined,
  catalog: readonly ProviderModelGroup[],
  pickableGroups: readonly ProviderModelGroup[],
  fallbackLabel: (provider: string, modelId: string) => string,
): ResolvedFavoriteModel[] {
  const pickableByKey = new Map<string, { model: ModelCatalogItem; groupLabel: string }>();
  for (const group of pickableGroups) {
    for (const model of group.models) {
      pickableByKey.set(favoriteModelKey(model), { model, groupLabel: group.label });
    }
  }
  const catalogByKey = new Map<string, { model: ModelCatalogItem; groupLabel: string }>();
  for (const group of catalog) {
    if (group.key === "favorites" || group.key === "auto") continue;
    for (const model of group.models) {
      const key = favoriteModelKey(model);
      if (!catalogByKey.has(key)) catalogByKey.set(key, { model, groupLabel: group.label });
    }
  }
  const sourceByKey = new Map<string, "auto" | "manual">();
  for (const raw of topModels ?? []) {
    const id = modelIdentityOf(raw);
    if (!id) continue;
    if (raw.roleNoteSource === "auto" || raw.roleNoteSource === "manual") {
      sourceByKey.set(favoriteModelKey(id), raw.roleNoteSource);
    }
  }
  return normalizeTopModels(topModels).map((entry) => {
    const key = favoriteModelKey(entry);
    const live = pickableByKey.get(key);
    const meta = live ?? catalogByKey.get(key);
    const label = meta?.model.label || fallbackLabel(entry.provider, entry.modelId);
    const roleNoteSource = sourceByKey.get(key);
    return {
      id: `fav:${key}`,
      key,
      provider: entry.provider,
      modelId: entry.modelId,
      label,
      providerLabel: meta?.groupLabel ?? entry.provider,
      thinkingLevel: entry.thinkingLevel,
      ...(entry.serviceTier != null ? { serviceTier: entry.serviceTier } : {}),
      roleNote: entry.roleNote ?? null,
      ...(roleNoteSource ? { roleNoteSource } : {}),
      available: live !== undefined,
      ...(meta?.model.free ? { free: true } : {}),
      ...(meta?.model.thinkingLevels ? { thinkingLevels: meta.model.thinkingLevels } : {}),
      ...(meta?.model.thinkingDefault ? { thinkingDefault: meta.model.thinkingDefault } : {}),
      ...(meta?.model.thinkingDetails ? { thinkingDetails: meta.model.thinkingDetails } : {}),
      ...(meta?.model.supportsFastMode ? { supportsFastMode: meta.model.supportsFastMode } : {}),
      ...(meta?.model.serviceTierDetails ? { serviceTierDetails: meta.model.serviceTierDetails } : {}),
    };
  });
}

export function mergeKeptFavoriteRows(
  kept: readonly ResolvedFavoriteModel[] | null,
  live: readonly ResolvedFavoriteModel[],
): DisplayedFavoriteRow[] {
  if (!kept) return live.map((entry) => ({ ...entry, starred: true }));
  const liveByKey = new Map(live.map((entry) => [entry.key, entry]));
  const seen = new Set<string>();
  const rows: DisplayedFavoriteRow[] = [];
  for (const entry of kept) {
    seen.add(entry.key);
    const current = liveByKey.get(entry.key);
    rows.push(current ? { ...current, starred: true } : { ...entry, starred: false });
  }
  for (const entry of live) {
    if (!seen.has(entry.key)) {
      rows.push({ ...entry, starred: true });
    }
  }
  return rows;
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
