import type { CairnModelChoice, CairnProject, ModelCatalogItem, ProviderModelGroup } from "../api/types";

export const ROLE_NOTE_MAX_LEN = 280;
export const ROLE_TAG_MAX_LEN = 32;
export const ROLE_TAGS_MAX = 16;

export interface TopModelEntry {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
  serviceTier?: string | null;
  roleNote?: string | null;
  tags?: string[];
}

export function normalizeRoleNote(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, ROLE_NOTE_MAX_LEN);
}

export function normalizeRoleTags(tags: readonly string[] | null | undefined): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, ROLE_TAG_MAX_LEN);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= ROLE_TAGS_MAX) break;
  }
  return out;
}

export function parseRoleTagsInput(raw: string): string[] {
  return normalizeRoleTags(raw.split(/[,，;；]+/));
}

export function formatRoleTagsInput(tags: readonly string[] | null | undefined): string {
  return normalizeRoleTags(tags).join(", ");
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
    const entry: TopModelEntry = {
      provider: id.provider,
      modelId: id.modelId,
      thinkingLevel: item.thinkingLevel ?? null,
    };
    if (item.serviceTier != null) entry.serviceTier = item.serviceTier;
    const note = normalizeRoleNote(item.roleNote);
    if (note !== null) entry.roleNote = note;
    const tags = normalizeRoleTags(item.tags);
    if (tags.length > 0) entry.tags = tags;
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
    tags?: readonly string[];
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
  const tags = normalizeRoleTags(target.tags);
  if (tags.length > 0) added.tags = tags;
  return [...current, added];
}

export function updateFavoriteModelMeta(
  topModels: readonly CairnModelChoice[] | null | undefined,
  target: { provider: string; modelId: string },
  patch: { roleNote?: string | null; tags?: readonly string[] },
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
    const tags = patch.tags !== undefined ? normalizeRoleTags(patch.tags) : normalizeRoleTags(item.tags);
    if (tags.length > 0) next.tags = tags;
    return next;
  });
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

export function splitVisibleFavoriteTags(
  tags: readonly string[] | undefined,
  maxVisible = 2,
): { visible: string[]; overflowCount: number } {
  const list = tags ?? [];
  const cap = Math.max(0, maxVisible);
  return {
    visible: list.slice(0, cap),
    overflowCount: Math.max(0, list.length - cap),
  };
}
