import { isConflict } from "../../lib/request-error";
import { showToast } from "../../lib/toast";
import { providerName } from "../../lib/format";
import { toggleFavoriteModelList } from "../../lib/model-settings";
import { cairnFetch, createCairnProvider, updateCairnProvider, patchProject, putTopModels, saveProviderOrder, setOarModel, setThreadModel, fetchOarModel, fetchThreadStatus, testProvider, testSubscriptionModel, type CreateProviderInput } from "../../api/cairn-client";
import { batch, computed, signal, Storage } from "nsh";
import type { ActiveView, CairnBootstrap, CairnContextUsage, CairnConversationModel, HostConfig, ModelCatalogItem, ProviderModelGroup } from "../../api/types";
import { hostConfig, bootstrapData, activeView, messages, selectedModelLabel, type ModelChoiceView, selectedModelChoice, selectedThinkingLevel, providerSaving, providerOrderOverride, viewKeyOf, currentTodo, currentConversationId, sameView, withHost, sessionBridge, errorText } from "./state";

export async function saveProviderFromOnboarding(input: CreateProviderInput, existingId?: string): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    showToast("请先连接 Cairn 服务器后再保存服务商");
    return false;
  }
  providerSaving.set(true);
  try {
    await (existingId ? updateCairnProvider(host, teamId, existingId, input) : createCairnProvider(host, teamId, input));
    void sessionBridge.connectAndBootstrap();
    return true;
  } catch (err) {
    showToast(`保存失败：${errorText(err)}`);
    return false;
  } finally {
    providerSaving.set(false);
  }
}

export async function testTeamProvider(providerId: string, label: string, model?: string) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    const res = await testProvider(host, teamId, providerId, model);
    if (res?.ok === false || res?.status === "failed") {
      showToast(`${label} 测试失败：${res?.reason ?? res?.error ?? "未知错误"}`);
      return;
    }
    const latency = typeof res?.latencyMs === "number" ? `（${Math.round(res.latencyMs)} ms）` : "";
    showToast(`${label} 连接测试通过${latency}`);
  } catch (err) {
    showToast(`测试失败：${errorText(err)}`);
  }
}

export async function testModelConnection(input: {
  providerKey: string;
  providerId?: string;
  subscriptionVendor?: string | null;
  modelId: string;
  label: string;
}): Promise<{ ok: boolean; text: string }> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { ok: false, text: "未连接服务器" };
  try {
    const res = input.providerId
      ? await testProvider(host, teamId, input.providerId, input.modelId)
      : input.subscriptionVendor
        ? await testSubscriptionModel(host, teamId, input.subscriptionVendor, input.modelId)
        : null;
    if (!res) return { ok: false, text: "暂不支持测试" };
    if (res.ok === false || res.status === "failed") {
      const text = res.reason ?? res.error ?? "测试失败";
      showToast(`${input.label} 测试失败：${text}`);
      return { ok: false, text };
    }
    const ms = typeof res.latencyMs === "number" ? `${Math.round(res.latencyMs)} ms` : "可用";
    showToast(`${input.label} 测试通过（${ms}）`);
    return { ok: true, text: ms };
  } catch (err) {
    const text = errorText(err);
    showToast(`${input.label} 测试失败：${text}`);
    return { ok: false, text };
  }
}

export async function reorderProviders(nextOrder: readonly string[]) {
  const prev = providerOrderOverride() ?? bootstrapData()?.providerOrder ?? bootstrapData()?.providers?.providerOrder ?? null;
  providerOrderOverride.set([...nextOrder]);
  const ok = await withHost("服务商排序未保存", async (host, teamId) => {
    await saveProviderOrder(host, teamId, nextOrder);
    bootstrapData.update((boot) =>
      boot
        ? {
            ...boot,
            providerOrder: [...nextOrder],
            providers: boot.providers ? { ...boot.providers, providerOrder: [...nextOrder] } : boot.providers,
          }
        : boot,
    );
  });
  if (!ok) providerOrderOverride.set(prev ? [...prev] : null);
}

export function catalogLabel(provider: string, id: string) {
  const src = bootstrapData()?.modelSources?.sources?.find(
    (s) => (s.provider || s.runtime) === provider && s.models?.some((m) => m.id === id && m.name),
  );
  return src?.models?.find((m) => m.id === id)?.name || id;
}

export async function toggleFavoriteModel(
  provider: string,
  modelId: string,
  thinkingLevel: string | null = null,
): Promise<boolean> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    showToast("请先连接服务器");
    return false;
  }
  const previous = data.topModels ?? null;
  const previousUpdatedAt = previous?.updatedAt ?? null;
  const nextModels = toggleFavoriteModelList(previous?.models, { provider, modelId, thinkingLevel });
  bootstrapData.update((cur) =>
    cur
      ? {
          ...cur,
          topModels: {
            models: nextModels,
            updatedAt: previousUpdatedAt,
          },
        }
      : cur,
  );
  try {
    const saved = await putTopModels(host, teamId, nextModels, previousUpdatedAt);
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: saved } : cur));
    }
    return true;
  } catch (err) {
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: previous } : cur));
    }
    const moved = isConflict(err);
    if (moved) await sessionBridge.refreshBootstrapQuiet();
    showToast(moved ? "别处刚改过常用模型，已同步最新状态，请再点一次" : "常用模型没有保存，请检查连接后再试");
    return false;
  }
}

export async function resetProjectModelOverride(projectId: string): Promise<boolean> {
  const host = hostConfig();
  if (!host) {
    showToast("请先连接服务器");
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
    showToast("已重置为默认模型");
    return true;
  } catch {
    showToast("重置项目模型失败，请检查连接后再试");
    return false;
  }
}

export async function saveCoordinator(
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
  expectedUpdatedAt?: number,
) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) throw new Error("请先连接服务器");
  const saved = await cairnFetch<NonNullable<CairnBootstrap["routingSettings"]>["rules"][number]>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/routing-rules/coordinator`,
    { method: "PATCH", body: { provider, modelId, thinkingLevel, expectedUpdatedAt } },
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
      if (idx >= 0) {
        const cur = g.models[idx];
        const mergedThinking =
          cur.thinkingLevels && cur.thinkingLevels.length > 0
            ? cur.thinkingLevels
            : item.thinkingLevels;
        const mergedDefault = cur.thinkingDefault ?? item.thinkingDefault;
        const supportsFastMode = cur.supportsFastMode || item.supportsFastMode;
        const merged = { thinkingLevels: mergedThinking, thinkingDefault: mergedDefault, supportsFastMode };
        if (cur.runnable === false && item.runnable === true && fromSource) {
          g.models[idx] = { ...item, ...merged };
        } else if (
          mergedThinking !== cur.thinkingLevels ||
          mergedDefault !== cur.thinkingDefault ||
          supportsFastMode !== cur.supportsFastMode
        ) {
          g.models[idx] = { ...cur, ...merged };
        }
      }
      return;
    }
    seen.add(dedupeKey);
    g.models.push(item);
  };

  const tops = boot?.topModels?.models ?? [];
  if (tops.length > 0) {
    ensureGroup("favorites", "常用", "sparkles", true);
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
        source: "常用模型",
      });
    }
  }

  for (const src of boot?.modelSources?.sources ?? []) {
    const key = src.provider || src.runtime || "other";
    const label = src.providerLabel || providerName(key);
    const vendor = src.provider || src.runtime || label;
    ensureGroup(key, label, vendor, src.runnable);
    for (const m of src.models ?? []) {
      pushModel(
        key,
        {
          id: `${key}:${m.id}`,
          modelId: m.id,
          provider: src.provider || src.runtime || key,
          label: m.name || m.id,
          thinkingLevels: m.thinkingUnsettable ? [] : m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
          supportsFastMode: m.supportsFastMode,
          runnable: m.liveness === "dead" || m.updateRequired ? false : src.runnable,
          source: src.hostname,
        },
        true,
      );
    }
  }

  for (const prov of boot?.providers?.providers ?? []) {
    const key = prov.providerId || prov.id || prov.label || prov.name || "custom";
    const label = prov.label || prov.name || prov.providerId || "自定义服务商";
    ensureGroup(key, label, key, prov.enabled !== false);
    for (const m of prov.models ?? []) {
      pushModel(key, {
        id: `${key}:${m.id}`,
        modelId: m.id,
        provider: key,
        label: m.name || m.id,
        runnable: prov.enabled !== false,
        source: prov.baseUrl,
      });
    }
  }

  for (const conn of boot?.modelRouting?.connections ?? []) {
    const key = connectionSource(conn, boot?.providers?.providers ?? []);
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
        source: conn.kind === "subscription" ? "订阅连接" : conn.kind,
      });
    }
  }

  if (groups.length === 0) {
    ensureGroup("auto", "自动路由", "sparkles", true);
    pushModel("auto", {
      id: "auto:default",
      modelId: "auto",
      provider: "auto",
      label: "自动路由",
      runnable: true,
    });
  }

  const savedOrder =
    providerOrderOverride() ??
    boot?.providerOrder ??
    boot?.providers?.providerOrder ??
    [];
  if (savedOrder.length > 0) {
    const rank = new Map(savedOrder.map((k, idx) => [k, idx]));
    groups.sort((a, b) => {
      if (a.key === "favorites") return -1;
      if (b.key === "favorites") return 1;
      const ra = rank.get(a.key) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.key) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }

  return groups;
}

function modelChoiceOf(data: CairnBootstrap, thread: CairnConversationModel | null | undefined): ModelChoiceView | null {
  const ref = thread?.choice ?? thread?.next ?? null;
  const top = data.topModels?.models?.[0];
  const provider = ref?.provider ?? top?.provider ?? "";
  const modelId = ref?.modelId ?? top?.modelId ?? top?.id ?? "";
  if (!provider || !modelId) return null;
  const known = modelCatalog()
    .flatMap((g) => g.models)
    .find((m) => m.provider === provider && m.modelId === modelId);
  const label = known?.label ?? (ref ? null : (top?.label ?? top?.name)) ?? catalogLabel(provider, modelId);
  const thinkingLevel = (ref ? thread?.choice?.thinkingLevel : top?.thinkingLevel) ?? null;
  return { provider, modelId, label, thinkingLevel };
}

export const coordinatorModelChoice = computed(() => {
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

export async function loadConversationModel(host: HostConfig, v: ActiveView) {
  const data = bootstrapData();
  if (!data) return;
  if (v.kind === "coordinator") {
    showModelChoice(coordinatorModelChoice());
    return;
  }
  const key = viewKeyOf(v);
  const fallback = data.coordinatorChief?.chief?.conversationModel?.projectDefault ?? null;
  showModelChoice(viewFacts()[key]?.model ?? (fallback ? modelChoiceOf(data, { next: fallback }) : null));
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
    const model = modelChoiceOf(data, status.conversationModel);
    viewFacts.update((all) => ({ ...all, [key]: { model, context: status.context ?? null } }));
    if (sameView(activeView(), v) && selectedModelChoice() === pick) showModelChoice(model);
  } catch {
  }
}

export function currentModelMeta(): ModelCatalogItem | null {
  const sel = selectedModelChoice();
  if (!sel) return null;
  for (const g of modelCatalog()) {
    if (g.key === "favorites") continue;
    const hit = g.models.find((m) => m.provider === sel.provider && m.modelId === sel.modelId);
    if (hit) return hit;
  }
  return null;
}

export interface RecentModel {
  provider: string;
  modelId: string;
  label: string;
}

const RECENT_MODELS_KEY = "cairn.recent-models";

const RECENT_MODELS_MAX = 3;

export const recentModels = signal<RecentModel[]>([]);

export async function loadRecentModels() {
  try {
    const parsed: unknown = JSON.parse((await Storage.getItem(RECENT_MODELS_KEY)) ?? "[]");
    if (Array.isArray(parsed)) {
      recentModels.set(
        parsed.filter(
          (m): m is RecentModel =>
            typeof m?.provider === "string" && typeof m?.modelId === "string" && typeof m?.label === "string",
        ),
      );
    }
  } catch {
    recentModels.set([]);
  }
}

function rememberRecentModel(model: RecentModel) {
  const next = [
    model,
    ...recentModels().filter((m) => !(m.provider === model.provider && m.modelId === model.modelId)),
  ].slice(0, RECENT_MODELS_MAX);
  recentModels.set(next);
  void Storage.setItem(RECENT_MODELS_KEY, JSON.stringify(next)).catch(() => {});
}

export function pickableModelGroups(): ProviderModelGroup[] {
  return modelCatalog()
    .filter((g) => g.key !== "favorites" && g.runnable === true)
    .map((g) => ({ ...g, models: g.models.filter((m) => m.runnable !== false) }))
    .filter((g) => g.models.length > 0);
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

function markModelSwitch(provider: string, modelId: string, label: string) {
  const list = messages();
  modelSwitchMarks.update((marks) => [
    ...marks,
    {
      id: `switch-${Date.now()}`,
      viewKey: viewKeyOf(activeView()),
      afterMessageId: list.at(-1)?.id ?? null,
      label,
      provider,
      modelId,
    },
  ]);
}

function rememberChoice(v: ActiveView, model: ModelChoiceView) {
  if (sameView(activeView(), v)) showModelChoice(model);
  if (v.kind === "coordinator") {
    const data = bootstrapData();
    if (!data?.coordinatorChief?.chief) return;
    const { provider, modelId, thinkingLevel } = model;
    const chief = data.coordinatorChief.chief;
    bootstrapData.set({
      ...data,
      coordinatorChief: {
        ...data.coordinatorChief,
        chief: {
          ...chief,
          conversationModel: { ...chief.conversationModel, choice: { provider, modelId, thinkingLevel }, next: { provider, modelId } },
        },
      },
    });
    return;
  }
  const key = viewKeyOf(v);
  viewFacts.update((all) => ({ ...all, [key]: { model, context: all[key]?.context ?? null } }));
}

export async function chooseConversationModel(
  provider: string,
  modelId: string,
  label: string,
  thinkingLevel?: string | null,
) {
  const level = thinkingLevel ?? null;
  const previous = selectedModelChoice();
  const modelChanged = !previous || previous.provider !== provider || previous.modelId !== modelId;
  if (modelChanged && provider !== "auto") rememberRecentModel({ provider, modelId, label });
  const chosen = { provider, modelId, label, thinkingLevel: level };
  showModelChoice(chosen);

  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const v = activeView();
  if (!host || !teamId || provider === "auto") {
    return;
  }
  try {
    if (v.kind === "worker") {
      const sid = currentTodo()?.oarSessionId;
      if (sid) {
        await setOarModel(host, sid, { provider, modelId, thinkingLevel: level });
        rememberChoice(v, chosen);
        if (modelChanged) markModelSwitch(provider, modelId, label);
        return;
      }
    }
    const threadId = currentConversationId();
    if (threadId && v.kind !== "worker") {
      await setThreadModel(host, teamId, threadId, { provider, modelId, thinkingLevel: level });
      rememberChoice(v, chosen);
      if (modelChanged) markModelSwitch(provider, modelId, label);
      return;
    }
  } catch (err) {
    if (sameView(activeView(), v)) showModelChoice(previous);
    showToast(`模型切换失败：${errorText(err)}`);
  }
}

export async function chooseThinkingLevel(level: string | null) {
  const sel = selectedModelChoice();
  selectedThinkingLevel.set(level);
  if (!sel) return;
  await chooseConversationModel(sel.provider, sel.modelId, sel.label, level);
}
