import type { BatchImportApiKeysRequest, BatchImportApiKeysResponse } from "../../../../../packages/shared/src/models/api-key-batch";
import { enqueueOptimisticMutation } from "./mutation-outbox";
import { isFreeModel, normalizeModelDisplayName } from "../../../../../packages/shared/src/models/model-display";
import { PROVIDER_SOLD_BY, providerAliasesOf } from "../../../../../packages/shared/src/models/runner-accounts";
import type { ConnectionResult } from "../../ui/connection-test";
import { joinWords } from "../../lib/task-standing";
import { t } from "../../i18n";
import type { FallibleOutcome } from "../../ui/fallible-action"; import { isConflict } from "../../lib/request-error";
import { showToast, type ToastTone } from "../../lib/toast";
import {
  accountVendorOf,
  configuredProviderKeySet,
  isNonRunnableModelSource,
  isUnconnectedVendorSource,
} from "../../lib/accounts";
import { defaultEffortFor, phaseTone, providerName } from "../../lib/format";
import {
  reorderFavoriteModelList,
  resolveFavoriteModels,
  toggleFavoriteModelList,
  updateFavoriteModelMeta,
  type ResolvedFavoriteModel,
  type TopModelEntry,
} from "../../lib/model-settings";
import type { DropEdge } from "../../ui/drag-reorder";
import { sortByProviderOrder } from "../../lib/provider-order";
import { teamCoordinatorRoutingRulePath } from "../../../../../packages/shared/src/protocol/client-api/index";
import { cairnFetch, batchImportCairnProviders, createCairnProvider, updateCairnProvider, deleteCairnProvider, patchProject, organizeTopModels, fetchTopModelsOrganizeStatus, patchTopModelsSettings, putTopModels, setOarModel, setThreadModel, fetchOarModel, fetchThreadStatus, testProvider, testSubscriptionModel, type CreateProviderInput, type TopModelsOrganizeJobResponse } from "../../api/cairn-client";
import { batch, computed, signal } from "nsh";
import type { ActiveView, CairnBootstrap, CairnContextUsage, CairnConversationModel, HostConfig, ModelCatalogItem, OptionDetail, ProviderModelGroup } from "../../api/types";
import { fastTierInCatalog, mergeCatalogItem, tierPayloadForCatalog } from "./service-tiers";
import { hostConfig, bootstrapData, activeView, messages, selectedModelLabel, type ModelChoiceView, selectedModelChoice, selectedThinkingLevel, providerSaving, providerOrderOverride, viewKeyOf, currentTodo, currentConversationId, sameView, onboardingOpen, type HostActionResult, withHost, sessionBridge, errorText, serverAccounts, activeTodos } from "./state";
import { getLocale } from "../../i18n";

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

export async function saveProviderFromOnboarding(input: CreateProviderInput, existingId?: string): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    showToast(t("storeModels.connectBeforeSave"));
    return false;
  }
  providerSaving.set(true);
  try {
    await (existingId ? updateCairnProvider(host, teamId, existingId, input) : createCairnProvider(host, teamId, input));
    void sessionBridge.refreshBootstrapQuiet();
    if (!existingId && !onboardingOpen()) {
      notifyNewModelSourceAdded(input.label || input.providerId);
    }
    return true;
  } catch (err) {
    showToast(t("storeModels.saveFailed", { message: errorText(err) }));
    return false;
  } finally {
    providerSaving.set(false);
  }
}

export async function updateProviderFromSettings(
  id: string,
  patch: Partial<CreateProviderInput>,
): Promise<HostActionResult> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    return { ok: false, error: t("storeModels.connectBeforeSave") };
  }
  providerSaving.set(true);
  try {
    await updateCairnProvider(host, teamId, id, patch);
    await sessionBridge.refreshBootstrapQuiet();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  } finally {
    providerSaving.set(false);
  }
}

export async function deleteProviderFromSettings(id: string): Promise<HostActionResult> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    return { ok: false, error: t("storeModels.connectBeforeSave") };
  }
  try {
    await deleteCairnProvider(host, teamId, id);
    await sessionBridge.refreshBootstrapQuiet();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

export async function batchImportProvidersFromOnboarding(
  input: BatchImportApiKeysRequest,
): Promise<FallibleOutcome<BatchImportApiKeysResponse>> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    return { ok: false, error: t("storeModels.connectBeforeSave") };
  }
  providerSaving.set(true);
  try {
    const res = await batchImportCairnProviders(host, teamId, input);
    if (res.summary.added > 0) {
      void sessionBridge.refreshBootstrapQuiet();
      if (!onboardingOpen()) notifyNewModelSourceAdded();
    }
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, error: t("storeModels.saveFailed", { message: errorText(err) }) };
  } finally {
    providerSaving.set(false);
  }
}

export async function testModelConnection(input: {
  providerId?: string;
  subscriptionVendor?: string | null;
  modelId: string;
  label: string;
}): Promise<ConnectionResult> {
  const failed = (detail: string) => ({ ok: false, title: joinWords(input.label, t("storeModels.noResponse")), detail });
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return failed(t("storeModels.notConnectedCairn"));
  const res = input.providerId
    ? await testProvider(host, teamId, input.providerId, input.modelId)
    : await testSubscriptionModel(host, teamId, input.subscriptionVendor ?? "", input.modelId);
  if (!res || res.ok === false || res.status === "failed") return failed(res?.reason ?? res?.error ?? t("storeWeb.noReason"));
  return { ok: true, title: joinWords(input.label, t("storeModels.usable")), detail: typeof res.latencyMs === "number" ? t("storeModels.latencyMs", { ms: Math.round(res.latencyMs) }) : t("storeModels.gotReply") };
}

export async function reorderProviders(nextOrder: readonly string[]) {
  if (nextOrder.length <= 1) return;
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  enqueueOptimisticMutation(host, { kind: "reorder-providers", teamId, order: [...nextOrder] });
}

export function catalogLabel(provider: string, id: string) {
  const src = bootstrapData()?.modelSources?.sources?.find(
    (s) => (s.provider || s.runtime) === provider && s.models?.some((m) => m.id === id && m.name),
  );
  return src?.models?.find((m) => m.id === id)?.name || id;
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

function stopOrganizePolling() {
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

export async function resetProjectModelOverride(projectId: string): Promise<boolean> {
  const host = hostConfig();
  if (!host) {
    showToast(t("storeModels.connectFirst"));
    return false;
  }
  try {
    await patchProject(host, projectId, { modelOverrides: { coordinator: null } });
    if (host === hostConfig()) {
      bootstrapData.update((cur) =>
        cur
          ? {
              ...cur,
              projects: (cur.projects ?? []).map((p) =>
                p.id === projectId
                  ? {
                      ...p,
                      modelOverrides: {
                        ...p.modelOverrides,
                        coordinator: null,
                      },
                    }
                  : p,
              ),
            }
          : cur,
      );
    }
    showToast(t("storeModels.resetDefault"));
    return true;
  } catch {
    showToast(t("storeModels.resetFailed"));
    return false;
  }
}

export async function saveCoordinator(
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
  expectedUpdatedAt?: number,
  serviceTier: string | null = null,
) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) throw new Error(t("storeModels.connectFirst"));
  const saved = await cairnFetch<NonNullable<CairnBootstrap["routingSettings"]>["rules"][number]>(
    host,
    teamCoordinatorRoutingRulePath(teamId),
    { method: "PATCH", body: { provider, modelId, thinkingLevel, expectedUpdatedAt, ...tierToSend({ provider, modelId, label: "", serviceTier }) } },
  );
  if (host !== hostConfig() || teamId !== bootstrapData()?.teamId) return;
  bootstrapData.update((data) =>
    data
      ? {
          ...data,
          routingSettings: {
            ...data.routingSettings,
            rules: [saved, ...(data.routingSettings?.rules ?? []).filter((r) => r.use !== "coordinator")],
            ruleIssues: (data.routingSettings?.ruleIssues ?? []).filter((issue) => issue.use !== "coordinator"),
          },
        }
      : data,
  );
}

function connectionSource(
  conn: { id: string; vendor?: string | null },
  providers: readonly { id?: string; providerId?: string }[],
): string {
  const separator = conn.id.indexOf(":");
  if (separator > 0) return conn.id.slice(0, separator);
  const provider = providers.find((p) => p.id === conn.id);
  return (provider?.providerId ?? conn.vendor ?? conn.id).trim();
}

function findCatalogMeta(
  catalog: readonly ProviderModelGroup[],
  provider: string,
  modelId: string,
): ModelCatalogItem | null {
  const target = provider.trim().toLowerCase();
  if (!target || !modelId) return null;
  const groups = catalog.filter((g) => g.key !== "favorites" && g.key !== "auto");
  const hasMeta = (m: ModelCatalogItem) =>
    (m.thinkingLevels?.length ?? 0) > 0 || Boolean(m.supportsFastMode || m.thinkingDetails || m.serviceTierDetails);
  const pick = (match: (m: ModelCatalogItem) => boolean): ModelCatalogItem | null => {
    let fallback: ModelCatalogItem | null = null;
    for (const g of groups) {
      for (const m of g.models) {
        if (m.modelId !== modelId || !match(m)) continue;
        if (hasMeta(m)) return m;
        if (!fallback) fallback = m;
      }
    }
    return fallback;
  };
  const exact = pick((m) => m.provider === provider);
  if (exact) return exact;
  const ci = pick((m) => m.provider.trim().toLowerCase() === target);
  if (ci) return ci;
  const aliasGroup = providerAliasesOf(target);
  if (aliasGroup.length <= 1) return null;
  return pick((m) => aliasGroup.includes(m.provider.trim().toLowerCase()));
}

export function modelCatalog(): ProviderModelGroup[] {
  const boot = bootstrapData();
  const groups: ProviderModelGroup[] = [];
  const groupMap = new Map<string, ProviderModelGroup>();
  const seenPerGroup = new Map<string, Set<string>>();

  const ensureGroup = (key: string, label: string, vendor: string, runnable?: boolean) => {
    let g = groupMap.get(key);
    if (!g) {
      g = { key, label, vendor, models: [], runnable };
      groupMap.set(key, g);
      seenPerGroup.set(key, new Set());
      groups.push(g);
    } else if (runnable === true) {
      g.runnable = true;
    }
    return g;
  };

  const pushModel = (groupKey: string, item: ModelCatalogItem, fromSource = false) => {
    const seen = seenPerGroup.get(groupKey);
    const g = groupMap.get(groupKey);
    if (!seen || !g) return;
    const dedupeKey = `${item.provider}:${item.modelId}`;
    if (!item.modelId) return;
    if (seen.has(dedupeKey)) {
      const idx = g.models.findIndex((m) => m.provider === item.provider && m.modelId === item.modelId);
      if (idx >= 0) g.models[idx] = mergeCatalogItem(g.models[idx], item, fromSource);
      return;
    }
    seen.add(dedupeKey);
    g.models.push(item);
  };

  const tops = boot?.topModels?.models ?? [];
  if (tops.length > 0) {
    ensureGroup("favorites", t("storeModels.favorites"), "star", true);
    for (const m of tops) {
      const modelId = m.modelId ?? m.id ?? m.name ?? "";
      const provider = m.provider ?? m.providerId ?? m.vendor ?? "auto";
      if (!modelId) continue;
      pushModel("favorites", {
        id: `fav:${provider}:${modelId}`,
        modelId,
        provider,
        label: m.label ?? m.name ?? catalogLabel(provider, modelId),
        runnable: true,
        source: t("storeModels.favoriteSource"),
      });
    }
  }

  const serverSourceRunnable = new Map<string, boolean>();
  for (const src of boot?.modelSources?.sources ?? []) {
    const key = src.provider || src.runtime || "other";
    const label = src.providerLabel || providerName(key);
    const vendor = src.provider || src.runtime || label;
    if (src.runnable === true) serverSourceRunnable.set(key, true);
    else if (!serverSourceRunnable.has(key)) serverSourceRunnable.set(key, false);
    ensureGroup(key, label, vendor, src.runnable);
    for (const m of src.models ?? []) {
      const free = isFreeModel(m.id, m.name, m.free !== undefined ? { free: m.free } : undefined);
      pushModel(
        key,
        {
          id: `${key}:${m.id}`,
          modelId: m.id,
          provider: src.provider || src.runtime || key,
          label: normalizeModelDisplayName(m.id, m.name, free ? { free: true } : undefined) || m.id,
          thinkingLevels: m.thinkingUnsettable ? [] : m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
          supportsFastMode: m.supportsFastMode,
          ...(free ? { free: true } : {}),
          thinkingDetails: m.thinkingDetails,
          serviceTierDetails: m.serviceTierDetails,
          runnable: m.liveness === "dead" || m.updateRequired ? false : src.runnable,
          source: src.hostname,
        },
        true,
      );
    }
  }

  for (const prov of boot?.providers?.providers ?? []) {
    const key = prov.providerId || prov.id || prov.label || prov.name || "custom";
    const label = prov.label || prov.name || prov.providerId || t("storeModels.customProvider");
    ensureGroup(key, label, key, prov.enabled !== false);
    for (const m of prov.models ?? []) {
      const free = isFreeModel(m.id, m.name, m.free !== undefined ? { free: m.free } : undefined);
      pushModel(key, {
        id: `${key}:${m.id}`,
        modelId: m.id,
        provider: key,
        label: normalizeModelDisplayName(m.id, m.name, free ? { free: true } : undefined) || m.id,
        ...(free ? { free: true } : {}),
        runnable: prov.enabled !== false,
        source: prov.baseUrl,
      });
    }
  }

  for (const conn of boot?.modelRouting?.connections ?? []) {
    const key = connectionSource(conn, boot?.providers?.providers ?? []);
    if (serverSourceRunnable.get(key) === false) continue;
    const labelMap: Record<string, string> = {
      antigravity: "Antigravity",
      anthropic: "Anthropic",
      claude: "Claude",
      openai: "OpenAI",
      codex: "Codex",
      google: "Google",
      deepseek: "DeepSeek",
      devin: "Devin",
    };
    const label = labelMap[key.toLowerCase()] ?? key;
    ensureGroup(key, label, key, conn.available);
    for (const mid of conn.models ?? []) {
      pushModel(key, {
        id: `${key}:${mid}`,
        modelId: mid,
        provider: key,
        label: mid,
        runnable: conn.available,
        source: conn.kind === "subscription" ? t("storeModels.subscriptionConn") : conn.kind,
      });
    }
  }

  const favGroup = groupMap.get("favorites");
  if (favGroup) {
    favGroup.models = favGroup.models.map((fav) => {
      const real = findCatalogMeta(groups, fav.provider, fav.modelId);
      if (!real) return fav;
      return {
        ...fav,
        label: fav.label && fav.label !== fav.modelId ? fav.label : real.label,
        thinkingLevels: real.thinkingLevels,
        thinkingDefault: real.thinkingDefault,
        thinkingDetails: real.thinkingDetails,
        supportsFastMode: real.supportsFastMode,
        free: fav.free || real.free || undefined,
        serviceTierDetails: real.serviceTierDetails,
      };
    });
  }

  const savedOrder =
    providerOrderOverride() ??
    boot?.providerOrder ??
    boot?.providers?.providerOrder ??
    boot?.providers?.order ??
    [];
  if (savedOrder.length > 0) {
    const favorites = groups.filter((g) => g.key === "favorites");
    const rest = groups.filter((g) => g.key !== "favorites");
    const configuredProviders = boot?.providers?.providers ?? [];
    return [
      ...favorites,
      ...sortByProviderOrder(
        rest,
        (g) => {
          const soldBy = PROVIDER_SOLD_BY[g.key] ?? g.key;
          return {
            key: g.key,
            vendor: accountVendorOf(soldBy),
            offers: soldBy === g.key ? undefined : [{ key: soldBy }],
          };
        },
        savedOrder,
        configuredProviders,
      ),
    ];
  }

  return groups;
}

function hostsForBootstrap(data: CairnBootstrap | null | undefined) {
  const accounts = serverAccounts();
  const machines = data?.machines ?? [];
  if (!accounts) return machines;
  return [
    ...machines,
    { id: "server", name: t("storeMachines.cairnServer"), kind: "server" as const, online: true, capabilities: { accounts } },
  ];
}

function modelChoiceOf(data: CairnBootstrap, thread: CairnConversationModel | null | undefined): ModelChoiceView | null {
  const ref = thread?.choice ?? thread?.next ?? null;
  const top = data.topModels?.models?.[0];
  const provider = ref?.provider ?? top?.provider ?? "";
  const modelId = ref?.modelId ?? top?.modelId ?? top?.id ?? "";
  if (!provider || !modelId || provider === "auto" || modelId === "auto") return null;
  const configuredKeys = configuredProviderKeySet(data.providers?.providers);
  if (isUnconnectedVendorSource(provider, configuredKeys, hostsForBootstrap(data))) return null;
  const catalog = modelCatalog();
  if (isNonRunnableModelSource(provider, catalog)) return null;
  const known = findCatalogMeta(catalog, provider, modelId);
  const label = known?.label ?? (ref ? null : (top?.label ?? top?.name)) ?? catalogLabel(provider, modelId);
  const rawLevel = (ref ? thread?.choice?.thinkingLevel : top?.thinkingLevel) ?? null;
  const thinkingLevel =
    rawLevel && (!known?.thinkingLevels?.length || known.thinkingLevels.includes(rawLevel))
      ? rawLevel
      : defaultEffortFor(known?.thinkingLevels, known?.thinkingDefault);
  return { provider, modelId, label, thinkingLevel, serviceTier: thread?.choice?.serviceTier ?? null };
}

const coordinatorModelOverride = signal<ModelChoiceView | null>(null);
let lastWorkspaceScope: string | null = null;
const uncommittedModelChoices = new Map<string, ModelChoiceView>();
const uncommittedVersion = signal(0);
const bumpUncommitted = () => uncommittedVersion.update((n) => n + 1);

function resolvePreservedChoice(data: CairnBootstrap, choice: ModelChoiceView): ModelChoiceView | null {
  const { provider, modelId } = choice;
  if (!provider || !modelId || provider === "auto" || modelId === "auto") return null;
  const configuredKeys = configuredProviderKeySet(data.providers?.providers);
  if (isUnconnectedVendorSource(provider, configuredKeys, hostsForBootstrap(data))) return null;
  const catalog = modelCatalog();
  if (isNonRunnableModelSource(provider, catalog)) return null;
  const known = findCatalogMeta(catalog, provider, modelId);
  if (!known || known.runnable === false) return null;
  const thinkingLevel =
    choice.thinkingLevel && (!known.thinkingLevels?.length || known.thinkingLevels.includes(choice.thinkingLevel))
      ? choice.thinkingLevel
      : defaultEffortFor(known.thinkingLevels, known.thinkingDefault);
  return { provider, modelId, label: known.label || choice.label, thinkingLevel, serviceTier: choice.serviceTier ?? null };
}

export const coordinatorModelChoice = computed(() => {
  const override = coordinatorModelOverride();
  if (override) return override;
  const data = bootstrapData();
  return data ? modelChoiceOf(data, data.coordinatorChief?.chief?.conversationModel) : null;
});

const viewFacts = signal<Record<string, { model: ModelChoiceView | null; context: CairnContextUsage | null }>>({});

export const conversationContext = computed(() => {
  const boot = bootstrapData();
  if (activeView().kind !== "coordinator") return viewFacts()[viewKeyOf(activeView())]?.context ?? null;
  return boot?.coordinatorChief?.chief?.context ?? boot?.chief?.context ?? null;
});

function showModelChoice(choice: ModelChoiceView | null) {
  batch(() => {
    selectedModelChoice.set(choice);
    selectedModelLabel.set(choice?.label ?? "");
    selectedThinkingLevel.set(choice?.thinkingLevel ?? null);
  });
}

export function syncModelChoiceFromBootstrap(data: CairnBootstrap | null, v: ActiveView) {
  if (!data) {
    stopOrganizePolling();
    organizingTopModels.set(false);
    activeOrganizeJobId.set(null);
    lastWorkspaceScope = null;
    uncommittedModelChoices.clear();
    coordinatorModelOverride.set(null);
    showModelChoice(null);
    return;
  }
  const activeJob = data.topModels?.activeOrganizeJob;
  if (activeJob && activeJob.status === "running") {
    handleTopModelsOrganizeEvent(activeJob);
  }
  const scope = `${data.teamId}:${data.user?.id ?? ""}`;
  if (lastWorkspaceScope !== null && lastWorkspaceScope !== scope) {
    uncommittedModelChoices.clear();
    bumpUncommitted();
  }
  lastWorkspaceScope = scope;
  const key = viewKeyOf(v);
  const uncommitted = uncommittedModelChoices.get(key) ?? null;
  const hasServerChoice = v.kind === "coordinator" && Boolean(data.coordinatorChief?.chief?.conversationModel?.choice);
  const queue = modelSwitchQueues.get(key);
  const hasPendingSwitch = Boolean(queue?.inFlight || queue?.latest);
  if (uncommitted && (!hasServerChoice || hasPendingSwitch)) {
    const preserved = resolvePreservedChoice(data, uncommitted);
    if (preserved) {
      uncommittedModelChoices.set(key, preserved);
      if (v.kind === "coordinator") coordinatorModelOverride.set(preserved);
      showModelChoice(preserved);
      return;
    }
    uncommittedModelChoices.delete(key);
    bumpUncommitted();
  } else if (hasServerChoice && !hasPendingSwitch) {
    uncommittedModelChoices.delete(key);
    bumpUncommitted();
  }
  coordinatorModelOverride.set(null);
  if (v.kind === "coordinator") {
    showModelChoice(modelChoiceOf(data, data.coordinatorChief?.chief?.conversationModel));
    return;
  }
  const known = viewFacts()[key]?.model;
  if (known) {
    showModelChoice(known);
    return;
  }
  const execFallback = v.kind === "worker" ? todoExecutionModelFallback(data, currentTodo()) : null;
  if (execFallback) {
    showModelChoice(execFallback);
    return;
  }
  const fallback = data.coordinatorChief?.chief?.conversationModel?.projectDefault ?? null;
  showModelChoice(fallback ? modelChoiceOf(data, { next: fallback }) : null);
}

function todoExecutionModelFallback(
  data: CairnBootstrap,
  todo: ReturnType<typeof activeTodos>[number] | null | undefined,
): ModelChoiceView | null {
  const exec = todo?.execution;
  const modelId = exec?.modelId?.trim();
  if (!modelId) return null;
  const runtime = exec?.runtime?.trim() ?? "";
  const catalog = modelCatalog();
  const matched =
    (runtime ? findCatalogMeta(catalog, runtime, modelId) : null) ??
    catalog
      .filter((g) => g.key !== "favorites" && g.key !== "auto")
      .flatMap((g) => g.models)
      .find((m) => m.modelId === modelId) ??
    null;
  const provider = matched?.provider ?? (runtime || "");
  if (!provider) return null;
  return (
    modelChoiceOf(data, { next: { provider, modelId } }) ?? {
      provider,
      modelId,
      label: matched?.label ?? catalogLabel(provider, modelId),
      thinkingLevel: defaultEffortFor(matched?.thinkingLevels, matched?.thinkingDefault),
      serviceTier: null,
    }
  );
}

export function taskModelChoiceOf(todoId: string): ModelChoiceView | null {
  void uncommittedVersion();
  const data = bootstrapData();
  if (!data) return null;
  const key = `w:${todoId}`;
  const uncommitted = uncommittedModelChoices.get(key);
  if (uncommitted) return uncommitted;
  const known = viewFacts()[key]?.model;
  if (known) return known;
  const todo = activeTodos().find((item) => item.id === todoId) ?? null;
  const execFallback = todoExecutionModelFallback(data, todo);
  if (execFallback) return execFallback;
  const fallback = data.coordinatorChief?.chief?.conversationModel?.projectDefault ?? null;
  return fallback ? modelChoiceOf(data, { next: fallback }) : null;
}

export async function loadTaskModel(todoId: string): Promise<void> {
  const host = hostConfig();
  const data = bootstrapData();
  if (!host || !data) return;
  const todo = activeTodos().find((item) => item.id === todoId);
  const session = todo?.oarSessionId;
  if (!session) return;
  const key = `w:${todoId}`;
  const prior = viewFacts()[key]?.model ?? null;
  try {
    const conversationModel = await fetchOarModel(host, session);
    const model = modelChoiceOf(data, conversationModel) ?? todoExecutionModelFallback(data, todo);
    viewFacts.update((all) => ({ ...all, [key]: { model, context: all[key]?.context ?? null } }));
    const cur = activeView();
    if (cur.kind === "worker" && cur.todoId === todoId && selectedModelChoice() === prior) {
      showModelChoice(model);
    }
  } catch {
  }
}

export async function loadConversationModel(host: HostConfig, v: ActiveView) {
  const data = bootstrapData();
  if (!data) return;
  if (v.kind === "coordinator") {
    showModelChoice(coordinatorModelChoice());
    return;
  }
  const key = viewKeyOf(v);
  const fallback = data.coordinatorChief?.chief?.conversationModel?.projectDefault ?? null;
  const execFallback = v.kind === "worker" ? todoExecutionModelFallback(data, currentTodo()) : null;
  showModelChoice(uncommittedModelChoices.get(key) ?? viewFacts()[key]?.model ?? execFallback ?? (fallback ? modelChoiceOf(data, { next: fallback }) : null));
  const session = v.kind === "worker" ? currentTodo()?.oarSessionId : null;
  const threadId = v.kind === "project" ? currentConversationId() : null;
  const pick = selectedModelChoice();
  try {
    const status = session
      ? { conversationModel: await fetchOarModel(host, session), context: null }
      : threadId
        ? await fetchThreadStatus(host, data.teamId, threadId)
        : null;
    if (!status) return;
    const model = modelChoiceOf(data, status.conversationModel) ?? execFallback;
    viewFacts.update((all) => ({ ...all, [key]: { model, context: status.context ?? null } }));
    if (sameView(activeView(), v) && selectedModelChoice() === pick) showModelChoice(model);
  } catch {
  }
}

export function modelMetaOf(choice: { provider: string; modelId: string } | null | undefined): ModelCatalogItem | null {
  if (!choice) return null;
  return findCatalogMeta(modelCatalog(), choice.provider, choice.modelId);
}

export const currentModelMeta = (): ModelCatalogItem | null => modelMetaOf(selectedModelChoice());

export function pickableModelGroups(): ProviderModelGroup[] {
  const boot = bootstrapData();
  const configuredKeys = configuredProviderKeySet(boot?.providers?.providers);
  const hosts = hostsForBootstrap(boot);
  return modelCatalog()
    .filter((g) => g.key !== "favorites" && g.key !== "auto" && g.runnable === true)
    .filter((g) => !isUnconnectedVendorSource(g.key, configuredKeys, hosts))
    .map((g) => ({ ...g, models: g.models.filter((m) => m.runnable !== false) }))
    .filter((g) => g.models.length > 0);
}

export function favoriteModelRows(): ResolvedFavoriteModel[] {
  return resolveFavoriteModels(
    bootstrapData()?.topModels?.models,
    modelCatalog(),
    pickableModelGroups(),
    catalogLabel,
  );
}

export interface ModelSwitchMark {
  id: string;
  viewKey: string;
  afterMessageId: string | null;
  label: string;
  provider: string;
  modelId: string;
}

export const modelSwitchMarks = signal<ModelSwitchMark[]>([]);

let switchMarkSeq = 0;

function markModelSwitch(
  provider: string,
  modelId: string,
  label: string,
  afterMessageId: string | null,
  viewKey: string,
) {
  switchMarkSeq += 1;
  modelSwitchMarks.update((marks) => [
    ...marks,
    {
      id: `switch-${Date.now()}-${switchMarkSeq}`,
      viewKey,
      afterMessageId,
      label,
      provider,
      modelId,
    },
  ]);
}

function rememberChoice(v: ActiveView, model: ModelChoiceView) {
  if (sameView(activeView(), v)) showModelChoice(model);
  if (v.kind === "coordinator") {
    coordinatorModelOverride.set(model);
    return;
  }
  const key = viewKeyOf(v);
  viewFacts.update((all) => ({ ...all, [key]: { model, context: all[key]?.context ?? null } }));
}

export const fastTierOf = (sel: { provider?: string | null; modelId?: string | null } | null): OptionDetail | null =>
  fastTierInCatalog(modelCatalog(), sel);

export const tierToSend = (choice: ModelChoiceView): { serviceTier?: string | null } =>
  tierPayloadForCatalog(modelCatalog(), choice);

const MODEL_SWITCH_COALESCE_MS = 120;

interface PendingModelSwitch {
  readonly seq: number;
  readonly view: ActiveView;
  readonly viewKey: string;
  readonly host: HostConfig;
  readonly teamId: string;
  readonly chosen: ModelChoiceView;
  readonly previous: ModelChoiceView | null;
  readonly modelChanged: boolean;
  readonly anchorMessageId: string | null;
  readonly sessionId: string | null;
  readonly threadId: string | null;
}

interface ViewModelSwitchState {
  seq: number;
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  latest: PendingModelSwitch | null;
  waiters: Array<() => void>;
}

const modelSwitchQueues = new Map<string, ViewModelSwitchState>();

function sameModelRef(a: ModelChoiceView | null | undefined, b: ModelChoiceView): boolean {
  return Boolean(a && a.provider === b.provider && a.modelId === b.modelId);
}

function resolveSwitchWaiters(state: ViewModelSwitchState) {
  if (state.inFlight || state.timer !== null || state.latest !== null) return;
  const waiters = state.waiters.splice(0, state.waiters.length);
  for (const resolve of waiters) resolve();
}

async function flushViewModelSwitches(viewKey: string): Promise<void> {
  const state = modelSwitchQueues.get(viewKey);
  if (!state || state.inFlight) return;
  const task = state.latest;
  if (!task) {
    resolveSwitchWaiters(state);
    return;
  }
  state.latest = null;
  state.inFlight = true;
  try {
    const { chosen, host, teamId, view, sessionId, threadId, anchorMessageId, modelChanged } = task;
    if (view.kind === "worker" && sessionId) {
      const { applied } =
        (await setOarModel(host, sessionId, {
          provider: chosen.provider,
          modelId: chosen.modelId,
          thinkingLevel: chosen.thinkingLevel,
          ...tierToSend(chosen),
        })) ?? {};
      if (task.seq === state.seq) {
        uncommittedModelChoices.delete(task.viewKey);
        bumpUncommitted();
        rememberChoice(view, chosen);
        if (modelChanged) {
          markModelSwitch(chosen.provider, chosen.modelId, chosen.label, anchorMessageId, task.viewKey);
        }
        const phase = view.kind === "worker"
          ? activeTodos().find((item) => item.id === view.todoId)?.phase
          : currentTodo()?.phase;
        if (phaseTone(phase) === "running" && applied) {
          showToast(t(applied === "now" ? "task.model.now" : "task.model.nextTurn", { name: chosen.label }));
        }
      }
    } else if (threadId && view.kind !== "worker") {
      await setThreadModel(host, teamId, threadId, {
        provider: chosen.provider,
        modelId: chosen.modelId,
        thinkingLevel: chosen.thinkingLevel,
        ...tierToSend(chosen),
      });
      if (task.seq === state.seq) {
        uncommittedModelChoices.delete(task.viewKey);
        bumpUncommitted();
        rememberChoice(view, chosen);
        if (modelChanged) {
          markModelSwitch(chosen.provider, chosen.modelId, chosen.label, anchorMessageId, task.viewKey);
          showToast(t("task.model.now", { name: chosen.label }), { tone: "ok" });
        }
      }
    }
  } catch (err) {
    if (task.seq === state.seq) {
      uncommittedModelChoices.delete(task.viewKey);
      bumpUncommitted();
      if (sameView(activeView(), task.view)) showModelChoice(task.previous);
      showToast(t("storeModels.switchFailed", { message: errorText(err) }));
    }
  } finally {
    state.inFlight = false;
    if (state.latest !== null && state.timer === null) {
      void flushViewModelSwitches(viewKey);
    } else {
      resolveSwitchWaiters(state);
    }
  }
}

function enqueueViewModelSwitch(
  v: ActiveView,
  provider: string,
  modelId: string,
  label: string,
  thinkingLevel?: string | null,
  serviceTier: string | null = null,
): Promise<void> {
  const meta = findCatalogMeta(modelCatalog(), provider, modelId);
  const level =
    thinkingLevel && (!meta?.thinkingLevels?.length || meta.thinkingLevels.includes(thinkingLevel))
      ? thinkingLevel
      : defaultEffortFor(meta?.thinkingLevels, meta?.thinkingDefault);
  const viewKey = viewKeyOf(v);
  const previous = v.kind === "worker" ? taskModelChoiceOf(v.todoId) : selectedModelChoice();
  const anchorMessageId = sameView(activeView(), v) ? (messages().at(-1)?.id ?? null) : null;
  const chosen = { provider, modelId, label, thinkingLevel: level, serviceTier };
  if (sameView(activeView(), v)) showModelChoice(chosen);

  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (provider === "auto") {
    uncommittedModelChoices.delete(viewKey);
    bumpUncommitted();
    if (v.kind === "coordinator") coordinatorModelOverride.set(null);
    return Promise.resolve();
  }
  if (!host || !teamId) return Promise.resolve();
  const sessionId =
    v.kind === "worker" ? (activeTodos().find((item) => item.id === v.todoId)?.oarSessionId ?? null) : null;
  const threadId = v.kind !== "worker" ? (currentConversationId() ?? null) : null;
  if ((v.kind === "worker" && !sessionId) || (v.kind !== "worker" && !threadId)) {
    uncommittedModelChoices.set(viewKey, chosen);
    bumpUncommitted();
    if (v.kind === "coordinator") coordinatorModelOverride.set(chosen);
    return Promise.resolve();
  }
  uncommittedModelChoices.set(viewKey, chosen);
  bumpUncommitted();
  let state = modelSwitchQueues.get(viewKey);
  if (!state) {
    state = { seq: 0, inFlight: false, timer: null, latest: null, waiters: [] };
    modelSwitchQueues.set(viewKey, state);
  }
  const prior = state.latest;
  const rollbackTo = prior ? prior.previous : previous;
  const modelChanged = !sameModelRef(rollbackTo, chosen);
  const preservedAnchor =
    prior && prior.modelChanged && sameModelRef(prior.chosen, chosen) ? prior.anchorMessageId : anchorMessageId;
  state.seq += 1;
  state.latest = {
    seq: state.seq,
    view: v,
    viewKey,
    host,
    teamId,
    chosen,
    previous: rollbackTo,
    modelChanged,
    anchorMessageId: preservedAnchor,
    sessionId,
    threadId,
  };

  if (state.timer !== null) clearTimeout(state.timer);
  const activeState = state;
  return new Promise<void>((resolve) => {
    activeState.waiters.push(resolve);
    activeState.timer = setTimeout(() => {
      activeState.timer = null;
      void flushViewModelSwitches(viewKey);
    }, MODEL_SWITCH_COALESCE_MS);
  });
}

export function chooseConversationModel(
  provider: string,
  modelId: string,
  label: string,
  thinkingLevel?: string | null,
  serviceTier: string | null = null,
): Promise<void> {
  return enqueueViewModelSwitch(activeView(), provider, modelId, label, thinkingLevel, serviceTier);
}

export function chooseTaskModel(
  todoId: string,
  provider: string,
  modelId: string,
  label: string,
  thinkingLevel?: string | null,
  serviceTier: string | null = null,
): Promise<void> {
  const todo = activeTodos().find((item) => item.id === todoId);
  return enqueueViewModelSwitch(
    { kind: "worker", todoId, projectId: todo?.projectId ?? null },
    provider,
    modelId,
    label,
    thinkingLevel,
    serviceTier,
  );
}

export async function chooseTaskThinkingLevel(todoId: string, level: string | null) {
  const sel = taskModelChoiceOf(todoId);
  if (!sel) return;
  await chooseTaskModel(todoId, sel.provider, sel.modelId, sel.label, level, sel.serviceTier ?? null);
}

export async function chooseTaskServiceTier(todoId: string, tier: string | null) {
  const sel = taskModelChoiceOf(todoId);
  if (!sel) return;
  await chooseTaskModel(todoId, sel.provider, sel.modelId, sel.label, sel.thinkingLevel, tier);
}

export async function chooseThinkingLevel(level: string | null) {
  const sel = selectedModelChoice();
  if (!sel) {
    selectedThinkingLevel.set(level);
    return;
  }
  await chooseConversationModel(sel.provider, sel.modelId, sel.label, level, sel.serviceTier ?? null);
}

export async function chooseServiceTier(tier: string | null) {
  const sel = selectedModelChoice();
  if (sel) await chooseConversationModel(sel.provider, sel.modelId, sel.label, sel.thinkingLevel, tier);
}
