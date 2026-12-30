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
  next: { models: TopModelEntry[] | null; updatedAt: number | null; autoOrganize?: boolean; lastOrganizedAt?: number | null; activeOrganizeJob?: TopModelsOrganizeJobResponse | null },
): NonNullable<CairnBootstrap["topModels"]> {
  return {
    ...(prev ?? {}),
    models: next.models,
    updatedAt: next.updatedAt,
    ...(next.autoOrganize !== undefined ? { autoOrganize: next.autoOrganize } : {}),
    ...(next.lastOrganizedAt !== undefined ? { lastOrganizedAt: next.lastOrganizedAt } : {}),
    ...(next.activeOrganizeJob !== undefined ? { activeOrganizeJob: next.activeOrganizeJob } : {}),
  };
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

export const organizingTopModels = signal(false);
export const activeOrganizeJobId = signal<string | null>(null);
export const topModelsAutoOrganize = computed(() => bootstrapData()?.topModels?.autoOrganize === true);

const ORGANIZE_POLL_INTERVAL_MS = 2_000;
const settledOrganizeJobIds = new Set<string>();
let organizePollTimer: ReturnType<typeof setTimeout> | null = null;
let onOrganizeSettledCallback: (() => void) | null = null;

export function setOnOrganizeSettled(cb: (() => void) | null) {
  onOrganizeSettledCallback = cb;
}

export function stopOrganizePolling() {
  if (organizePollTimer) {
    clearTimeout(organizePollTimer);
    organizePollTimer = null;
  }
}

function scheduleOrganizeStatusPoll(host: HostConfig, teamId: string, expectedJobId: string) {
  stopOrganizePolling();
  organizePollTimer = setTimeout(() => {
    organizePollTimer = null;
    if (!organizingTopModels() || activeOrganizeJobId() !== expectedJobId) return;
    if (host !== hostConfig() || teamId !== bootstrapData()?.teamId) {
      stopOrganizePolling();
      return;
    }
    void fetchTopModelsOrganizeStatus(host, teamId)
      .then((res) => {
        if (!res.job) {
          organizingTopModels.set(false);
          activeOrganizeJobId.set(null);
          return;
        }
        handleTopModelsOrganizeEvent(res.job);
        if (res.job.status === "running" && organizingTopModels() && activeOrganizeJobId() === expectedJobId) {
          scheduleOrganizeStatusPoll(host, teamId, expectedJobId);
        }
      })
      .catch(() => {
        if (organizingTopModels() && activeOrganizeJobId() === expectedJobId) {
          scheduleOrganizeStatusPoll(host, teamId, expectedJobId);
        }
      });
  }, ORGANIZE_POLL_INTERVAL_MS);
}

export function undoLastOrganizeFavoriteModels(previousModels: readonly TopModelEntry[]): Promise<HostActionResult> {
  return applyFavoriteModelsPresetResult(previousModels).then((res) => {
    if (res.ok) {
      onOrganizeSettledCallback?.();
      showToast(t("models.organizeUndone"), { tone: "ok" });
    }
    return res;
  });
}

export function handleTopModelsOrganizeEvent(event: Record<string, unknown> | TopModelsOrganizeJobResponse) {
  const jobId = typeof event.jobId === "string" ? event.jobId : "";
  const status = event.status;
  if (!jobId) return;
  if (status === "running") {
    if (settledOrganizeJobIds.has(jobId)) return;
    batch(() => {
      activeOrganizeJobId.set(jobId);
      organizingTopModels.set(true);
    });
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    if (host && teamId && !organizePollTimer) {
      scheduleOrganizeStatusPoll(host, teamId, jobId);
    }
    return;
  }
  if (status !== "completed" && status !== "failed") return;
  if (settledOrganizeJobIds.has(jobId)) return;
  settledOrganizeJobIds.add(jobId);
  if (settledOrganizeJobIds.size > 32) {
    const first = settledOrganizeJobIds.values().next().value;
    if (first !== undefined) settledOrganizeJobIds.delete(first);
  }
  stopOrganizePolling();
  batch(() => {
    if (activeOrganizeJobId() === jobId) activeOrganizeJobId.set(null);
    organizingTopModels.set(false);
  });

  if (status === "failed") {
    if (event.trigger === "periodic") return;
    const errText = typeof event.error === "string" && event.error.trim() !== ""
      ? event.error.trim()
      : t("models.organizeFailed");
    showToast(errText, { tone: "error" });
    return;
  }

  const skippedUnchanged = event.skippedUnchanged === true;
  if (skippedUnchanged) return;

  const models = Array.isArray(event.models) ? (event.models as TopModelEntry[]) : null;
  const previousModels = Array.isArray(event.previousModels) ? (event.previousModels as TopModelEntry[]) : [];
  const updatedAt = typeof event.updatedAt === "number" || event.updatedAt === null ? event.updatedAt : null;
  if (models !== null) {
    bootstrapData.update((cur) =>
      cur
        ? {
            ...cur,
            topModels: mergeTopModelsEnvelope(cur.topModels, {
              models,
              updatedAt,
              lastOrganizedAt: typeof event.finishedAt === "number" ? event.finishedAt : Date.now(),
              activeOrganizeJob: null,
            }),
          }
        : cur,
    );
  }
  onOrganizeSettledCallback?.();
  const count = typeof event.count === "number" ? event.count : (models?.length ?? 0);
  const unverifiedCount = typeof event.unverifiedCount === "number" ? event.unverifiedCount : 0;
  const message =
    unverifiedCount > 0
      ? t("models.organizedToastUnverified", { count, unverified: unverifiedCount })
      : t("models.organizedToast", { count });
  showToast(message, {
    tone: "ok",
    durationMs: 8000,
    action: {
      label: t("models.organizeUndo"),
      testID: "favorite-models-organize-undo",
      onPress: () => {
        void undoLastOrganizeFavoriteModels(previousModels);
      },
    },
  });
}

export async function triggerOrganizeFavoriteModels(
  opts: { locale?: string; silentStartToast?: boolean } = {},
): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    const error = t("storeModels.connectFirst");
    showToast(error, { tone: "error" });
    return { ok: false, error };
  }
  if (organizingTopModels() && activeOrganizeJobId()) {
    return { ok: true, jobId: activeOrganizeJobId()! };
  }
  const locale = opts.locale ?? getLocale();
  const updatedAt = data.topModels?.updatedAt ?? null;
  organizingTopModels.set(true);
  try {
    const job = await organizeTopModels(host, teamId, { locale, updatedAt });
    if (host !== hostConfig() || teamId !== bootstrapData()?.teamId) {
      return { ok: true, jobId: job.jobId };
    }
    if (job.status === "running") {
      activeOrganizeJobId.set(job.jobId);
      if (!opts.silentStartToast) {
        showToast(t("models.organizeStartedToast"), { tone: "info", durationMs: 3200 });
      }
      scheduleOrganizeStatusPoll(host, teamId, job.jobId);
    } else {
      handleTopModelsOrganizeEvent(job);
    }
    return { ok: true, jobId: job.jobId };
  } catch (err) {
    organizingTopModels.set(false);
    activeOrganizeJobId.set(null);
    const moved = isConflict(err);
    if (moved) await sessionBridge.refreshBootstrapQuiet();
    const message = moved ? t("storeModels.favConflict") : (errorText(err).trim() || t("models.organizeFailed"));
    showToast(message, { tone: "error" });
    return { ok: false, error: message };
  }
}

export async function setTopModelsAutoOrganize(enabled: boolean): Promise<HostActionResult> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    const error = t("storeModels.connectFirst");
    showToast(error, { tone: "error" });
    return { ok: false, error };
  }
  const previous = data.topModels ?? null;
  bootstrapData.update((cur) =>
    cur
      ? {
          ...cur,
          topModels: {
            ...(cur.topModels ?? { models: null, updatedAt: null }),
            autoOrganize: enabled,
          },
        }
      : cur,
  );
  try {
    const saved = await patchTopModelsSettings(host, teamId, { autoOrganize: enabled });
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) =>
        cur ? { ...cur, topModels: mergeTopModelsEnvelope(cur.topModels, saved) } : cur,
      );
    }
    showToast(enabled ? t("models.autoOrganizeEnabledToast") : t("models.autoOrganizeDisabledToast"), {
      tone: "ok",
    });
    return { ok: true };
  } catch (err) {
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: previous } : cur));
    }
    const error = errorText(err).trim() || t("models.autoOrganizeSaveFailed");
    showToast(error, { tone: "error" });
    return { ok: false, error };
  }
}

export function notifyNewModelSourceAdded(
  label?: string,
  options?: { message?: string; tone?: ToastTone },
) {
  const message =
    options?.message ??
    (label?.trim()
      ? t("models.newSubscriptionToastNamed", { name: label.trim() })
      : t("models.newSubscriptionToast"));
  const tone = options?.tone ?? "info";
  if (organizingTopModels()) {
    if (options?.message) showToast(message, { tone });
    return;
  }
  showToast(message, {
    tone,
    durationMs: 7500,
    action: {
      label: t("models.newSubscriptionOrganizeCta"),
      testID: "toast-new-subscription-organize",
      onPress: () => {
        void triggerOrganizeFavoriteModels();
      },
    },
  });
}

export function organizeFavoriteModelsResult(locale: string): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> {
  return triggerOrganizeFavoriteModels({ locale });
}

export function applyFavoriteModelsPresetResult(entries: readonly TopModelEntry[]): Promise<HostActionResult> {
  const saved = favoriteSaves.then(() => saveFavoritePresetResult(entries));
  favoriteSaves = saved.then((res) => res.ok);
  return saved;
}

async function saveFavoritePresetResult(entries: readonly TopModelEntry[]): Promise<HostActionResult> {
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
  const nextModels = entries.map((item) => ({ ...item }));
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
