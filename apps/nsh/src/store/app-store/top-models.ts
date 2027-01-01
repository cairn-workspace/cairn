import { batch, computed, signal } from "nsh";
import {
  fetchTopModelsOrganizeStatus,
  organizeTopModels,
  patchTopModelsSettings,
  putTopModels,
  type TopModelsOrganizeJobResponse,
} from "../../api/cairn-client";
import type { CairnBootstrap, HostConfig } from "../../api/types";
import { getLocale, t } from "../../i18n";
import {
  reorderFavoriteModelList,
  toggleFavoriteModelList,
  type TopModelEntry,
  updateFavoriteModelMeta,
} from "../../lib/model-settings";
import { isConflict } from "../../lib/request-error";
import { showToast, type ToastTone } from "../../lib/toast";
import type { DropEdge } from "../../ui/drag-reorder";
import { bootstrapData, errorText, type HostActionResult, hostConfig, sessionBridge } from "./state";

function mergeTopModelsEnvelope(
  prev: CairnBootstrap["topModels"] | undefined,
  next: { models: TopModelEntry[] | null; updatedAt: number | null },
): NonNullable<CairnBootstrap["topModels"]> {
  return { ...(prev ?? {}), models: next.models, updatedAt: next.updatedAt };
}

let favoriteSaves: Promise<unknown> = Promise.resolve();

export type FavoriteRoleSaveResult =
  | { ok: true }
  | { ok: false; conflict: boolean; message: string };

export function toggleFavoriteModelResult(
  provider: string,
  modelId: string,
  thinkingLevel: string | null = null,
): Promise<HostActionResult> {
  const saved = favoriteSaves.then(() => saveFavoriteToggleResult(provider, modelId, thinkingLevel));
  favoriteSaves = saved.then((res) => res.ok);
  return saved;
}

export function toggleFavoriteModel(provider: string, modelId: string, thinkingLevel: string | null = null): Promise<boolean> {
  return toggleFavoriteModelResult(provider, modelId, thinkingLevel).then((res) => res.ok);
}

export function updateFavoriteModelRole(
  provider: string,
  modelId: string,
  patch: { roleNote: string | null },
): Promise<FavoriteRoleSaveResult> {
  const saved = favoriteSaves.then(() => saveFavoriteRole(provider, modelId, patch));
  favoriteSaves = saved;
  return saved;
}

export function reorderFavoriteModelsResult(
  draggedKey: string,
  targetKey: string,
  edge: DropEdge,
): Promise<HostActionResult> {
  const saved = favoriteSaves.then(() => saveFavoriteReorderResult(draggedKey, targetKey, edge));
  favoriteSaves = saved.then((res) => res.ok);
  return saved;
}

export function reorderFavoriteModels(
  draggedKey: string,
  targetKey: string,
  edge: DropEdge,
): Promise<boolean> {
  return reorderFavoriteModelsResult(draggedKey, targetKey, edge).then((res) => res.ok);
}

async function saveFavoriteRole(
  provider: string,
  modelId: string,
  patch: { roleNote: string | null },
): Promise<FavoriteRoleSaveResult> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    const message = t("storeModels.connectFirst");
    showToast(message);
    return { ok: false, conflict: false, message };
  }
  const previous = data.topModels ?? null;
  const previousUpdatedAt = previous?.updatedAt ?? null;
  const nextModels = updateFavoriteModelMeta(previous?.models, { provider, modelId }, patch);
  bootstrapData.update((cur) =>
    cur
      ? {
          ...cur,
          topModels: mergeTopModelsEnvelope(cur.topModels, {
            models: nextModels,
            updatedAt: previousUpdatedAt,
          }),
        }
      : cur,
  );
  try {
    const saved = await putTopModels(host, teamId, nextModels, previousUpdatedAt);
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: mergeTopModelsEnvelope(cur.topModels, saved) } : cur));
    }
    return { ok: true };
  } catch (err) {
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: previous } : cur));
    }
    const moved = isConflict(err);
    if (moved) await sessionBridge.refreshBootstrapQuiet();
    const message = moved ? t("storeModels.favConflict") : t("storeModels.favNotSaved");
    showToast(message);
    return { ok: false, conflict: moved, message };
  }
}

async function saveFavoriteToggleResult(provider: string, modelId: string, thinkingLevel: string | null): Promise<HostActionResult> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    const message = t("storeModels.connectFirst");
    showToast(message);
    return { ok: false, error: message };
  }
  const previous = data.topModels ?? null;
  const previousUpdatedAt = previous?.updatedAt ?? null;
  const nextModels = toggleFavoriteModelList(previous?.models, { provider, modelId, thinkingLevel });
  bootstrapData.update((cur) =>
    cur
      ? {
          ...cur,
          topModels: mergeTopModelsEnvelope(cur.topModels, {
            models: nextModels,
            updatedAt: previousUpdatedAt,
          }),
        }
      : cur,
  );
  try {
    const saved = await putTopModels(host, teamId, nextModels, previousUpdatedAt);
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: mergeTopModelsEnvelope(cur.topModels, saved) } : cur));
    }
    return { ok: true };
  } catch (err) {
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: previous } : cur));
    }
    const moved = isConflict(err);
    if (moved) await sessionBridge.refreshBootstrapQuiet();
    const message = moved ? t("storeModels.favConflict") : t("storeModels.favNotSaved");
    showToast(message);
    return { ok: false, error: message };
  }
}

async function saveFavoriteReorderResult(
  draggedKey: string,
  targetKey: string,
  edge: DropEdge,
): Promise<HostActionResult> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    const message = t("storeModels.connectFirst");
    showToast(message);
    return { ok: false, error: message };
  }
  const previous = data.topModels ?? null;
  const previousUpdatedAt = previous?.updatedAt ?? null;
  const nextModels = reorderFavoriteModelList(previous?.models, draggedKey, targetKey, edge);
  bootstrapData.update((cur) =>
    cur
      ? {
          ...cur,
          topModels: mergeTopModelsEnvelope(cur.topModels, {
            models: nextModels,
            updatedAt: previousUpdatedAt,
          }),
        }
      : cur,
  );
  try {
    const saved = await putTopModels(host, teamId, nextModels, previousUpdatedAt);
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: mergeTopModelsEnvelope(cur.topModels, saved) } : cur));
    }
    return { ok: true };
  } catch (err) {
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: previous } : cur));
    }
    const moved = isConflict(err);
    if (moved) await sessionBridge.refreshBootstrapQuiet();
    const message = moved ? t("storeModels.favConflict") : t("storeModels.favNotSaved");
    showToast(message);
    return { ok: false, error: message };
  }
}
