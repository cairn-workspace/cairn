import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { ACCOUNT_VENDORS, PROVIDER_SOLD_BY } from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry, ModelCatalogItem } from "../api/types";
import { isConflict } from "../lib/request-error";
import {
  accountDisplay,
  accountsOnHosts,
  accountTrouble,
  accountVendorOf,
  configuredProviderKeySet,
  connectedAccountsOnHosts,
  isUnconnectedVendorSource,
  quotaLines,
  sourceOfVendor,
} from "../lib/accounts";
import { providerName } from "../lib/format";
import {
  isFavoriteModel,
  isModelUnavailable,
  pickFallbackAvailableModel,
  projectsWithModelOverride,
} from "../lib/model-settings";
import { buildProviderOrderPayload, sortByProviderOrder } from "../lib/provider-order";
import {
  beginAccountLogin,
  bootstrapData,
  catalogLabel,
  modelCatalog,
  openNativeMenu,
  pendingAddProvider,
  pickableModelGroups,
  providerOrderOverride,
  refreshBootstrapQuiet,
  renameMachineAccount,
  reorderMachineAccounts,
  reorderProviders,
  resetProjectModelOverride,
  saveCoordinator,
  SERVER_HOST_ID,
  settingsQuery,
  showToast,
  switchMachineAccount,
  testModelConnection,
  toggleFavoriteModel,
} from "../store/app-store";
import { automaticSwitching, setAutomaticSwitching } from "../store/account-switching";
import { ReorderableRow, reorderIds } from "../ui/drag-reorder";
import { EmptyLine } from "../ui/feedback";
import { Icon, MachineMark, ModelMark, SourceMark } from "../ui/icons";
import { ConnectionTest } from "../ui/connection-test";
import { MacButton, NativePressButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { SHEET_INPUT } from "../ui/fields";
import { FormSheet, RowMenuButton, SheetButton, SheetCard, SheetRow, ToggleSwitch } from "../ui/settings-parts";
import { FILL, ELEVATION, HOVER_FADE } from "../ui/surface-tokens";
import { accountDisplayHosts, addAccount, hostTitle, QuotaRow, removeAccount, signInItems } from "./AccountParts";
import { ModelPickerControl } from "./ModelPickerControl";
import { AddProviderSheet } from "./ProviderChoices";
import { AppScroll } from "../ui/app-scroll";

interface Offer {
  key: string;
  label: string;
  models: ModelCatalogItem[];
}

interface Source extends Offer {
  vendor: string | null;
  offers: Offer[];
}


const sources = computed<Source[]>(() => {
  const byKey = new Map<string, Source>();
  const hosts = accountDisplayHosts();
  const configuredProviders = bootstrapData()?.providers?.providers ?? [];
  const configuredProviderKeys = configuredProviderKeySet(configuredProviders);
  const sourceOf = (key: string, label: string) => {
    const vendor = accountVendorOf(key);
    const made: Source = byKey.get(key) ?? { key, label, vendor, models: [], offers: [] };
    byKey.set(key, made);
    return made;
  };
  for (const group of modelCatalog()) {
    if (group.key === "favorites" || group.key === "auto") continue;
    if (group.runnable === false || group.models.length === 0) continue;
    const key = PROVIDER_SOLD_BY[group.key] ?? group.key;
    if (isUnconnectedVendorSource(group.key, configuredProviderKeys, hosts)) continue;
    const label = providerName(group.key, group.label);
    const source = sourceOf(key, key === group.key ? label : providerName(key));
    source.offers.push({ key: group.key, label, models: group.models });
    source.models.push(...group.models);
  }
  for (const vendor of ACCOUNT_VENDORS) {
    if (connectedAccountsOnHosts(hosts, vendor).length === 0) continue;
    if (![...byKey.values()].some((s) => s.vendor === vendor)) {
      sourceOf(sourceOfVendor(vendor), providerName(vendor));
    }
  }
  const listed = [...byKey.values()];
  const defaultOrdered = [...listed.filter((s) => s.vendor), ...listed.filter((s) => !s.vendor)];
  const savedOrder =
    providerOrderOverride() ??
    bootstrapData()?.providerOrder ??
    bootstrapData()?.providers?.providerOrder ??
    bootstrapData()?.providers?.order ??
    [];
  return sortByProviderOrder(defaultOrdered, (s) => s, savedOrder, configuredProviders);
});

type Route = { provider: string; modelId: string; level: string | null };

function DefaultModel(props: { onAddProvider: () => void }) {
  const pickerOpen = signal(false);
  const pending = signal<Route | null>(null);
  const settings = () => bootstrapData()?.routingSettings;
  const rule = () => settings()?.rules.find((r) => r.use === "coordinator");
  const saved = (): Route | null => {
    const to = rule() ?? settings()?.coordinatorDefault;
    if (!to?.provider || !to.modelId) return null;
    const configuredKeys = configuredProviderKeySet(bootstrapData()?.providers?.providers);
    if (isUnconnectedVendorSource(to.provider, configuredKeys, accountDisplayHosts())) return null;
    return { provider: to.provider, modelId: to.modelId, level: rule()?.thinkingLevel ?? null };
  };
  const route = () => pending() ?? saved();
  const entry = () =>
    modelCatalog()
      .filter((g) => g.key !== "favorites" && g.key !== "auto")
      .flatMap((g) => g.models)
      .find((m) => m.provider === route()?.provider && m.modelId === route()?.modelId);
  const label = () => {
    const to = route();
    return to?.modelId ? (entry()?.label ?? catalogLabel(to.provider, to.modelId)) : "未选择";
  };

  const save = async (next: Route) => {
    if (pending()) return;
    pending.set(next);
    try {
      await saveCoordinator(next.provider, next.modelId, next.level, rule()?.updatedAt);
    } catch (err) {
      const moved = isConflict(err);
      if (moved) await refreshBootstrapQuiet();
      showToast(moved ? "别处刚改过默认模型，已显示最新的，请再选一次" : "默认模型没有保存，请检查连接后再试");
    } finally {
      pending.set(null);
    }
  };
  const unavailable = () => isModelUnavailable(route(), modelCatalog(), settings()?.ruleIssues);
  const fallback = () => (unavailable() ? pickFallbackAvailableModel(modelCatalog(), route()) : null);
  const needsSetup = () => pickableModelGroups().length === 0 && (!route() || sources().length === 0);

  return (
    <SettingsGroup title="默认模型">
      <SettingsRow
        label="模型与推理"
        description={
          needsSetup()
            ? "接入模型服务商后可设置默认模型"
            : unavailable()
              ? "当前不可用，请更换"
              : "未单独选过模型的主对话默认使用它"
        }
      >
        <View class="flex-row items-center gap-2">
          <If when={needsSetup()}>
            <NativePressButton
              testID="route-model"
              accessibilityLabel="待接入模型"
              onPress={props.onAddProvider}
              class="h-[30px] shrink-0 rounded-full bg-foreground/[0.06] px-2.5 flex-row items-center gap-1.5"
            >
              <Icon name="plus" size={12} tone="muted" />
              <Text class="shrink-0 text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                待接入模型
              </Text>
            </NativePressButton>
          </If>
          <If when={!needsSetup()}>
            <If when={fallback()}>
              {(fb) => (
                <MacButton
                  testID="route-model-switch-fallback"
                  label={`一键切换为 ${fb().label}`}
                  disabled={pending() !== null}
                  onPress={() =>
                    void save({
                      provider: fb().provider,
                      modelId: fb().modelId,
                      level: fb().thinkingDefault ?? null,
                    })
                  }
                />
              )}
            </If>
            <ModelPickerControl
              open={pickerOpen()}
              onOpenChange={(open) => pickerOpen.set(open)}
              unset={!route()}
              selectedProvider={route()?.provider}
              selectedModelId={route()?.modelId}
              selectedLabel={label()}
              selectedEffort={route()?.level ?? null}
              thinkingLevels={entry()?.thinkingLevels}
              placement="bottom"
              align="end"
              zoom={1}
              offset={8}
              popoverTestID="default-model-picker"
              triggerTestID="route-model"
              onChooseModel={(m) => {
                void save({ provider: m.provider, modelId: m.modelId, level: m.thinkingDefault ?? null });
              }}
              onChooseEffort={(level) => {
                const to = route();
                if (to) void save({ ...to, level });
              }}
            />
          </If>
        </View>
      </SettingsRow>
    </SettingsGroup>
  );
}

interface RenameTarget {
  hostId: string;
  vendor: string;
  accountId: string;
  initial: string;
}

const renameTarget = signal<RenameTarget | null>(null);

function RenameAccountSheet() {
  const value = signal("");
  const busy = signal(false);
  const target = () => renameTarget();
  const close = () => {
    value.set("");
    renameTarget.set(null);
  };
  const submit = async () => {
    const t = target();
    if (!t) return;
    const next = (value().trim() || t.initial).trim();
    if (!next) return;
    busy.set(true);
    const ok = await renameMachineAccount(t.hostId, t.vendor, t.accountId, next);
    busy.set(false);
    if (ok) close();
  };
  return (
    <FormSheet
      testID="account-rename-sheet"
      open={target() !== null}
      icon={<Icon name="user" size={18} tone="fg" />}
      title="重命名账号"
      confirm="保存"
      busy={busy()}
      disabled={!(value().trim() || target()?.initial?.trim())}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="账号名称" hint="重命名后原邮箱会显示在名称右侧">
          <Input
            testID="account-rename-input"
            autoFocus
            value={value()}
            onChange={(e) => value.set(e.value)}
            onSubmit={() => void submit()}
            placeholder={target()?.initial ?? "输入名称"}
            class={SHEET_INPUT}
            style={{ width: 220 }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

function AccountRow(props: {
  host: CairnMachine;
  vendor: string;
  account: MachineAccountEntry;
  current: boolean;
  canReorder: boolean;
  onReorder: (draggedId: string, targetId: string, edge: "before" | "after") => void;
}) {
  const info = () => accountDisplay(props.account, props.vendor);
  const trouble = () => accountTrouble(props.account);
  const quotas = () => quotaLines(props.account);
  return (
    <ReorderableRow
      group={`account-order:${props.host.id}:${props.vendor}`}
      id={props.account.id}
      disabled={!props.canReorder || !props.host.online}
      indicatorInset={4}
      testID={`account-${props.host.id}-${props.account.id}`}
      preview={
        <View class={`h-8 flex-row items-center gap-2 rounded-[8px] bg-card px-2.5 ${ELEVATION.floating}`}>
          <SourceMark provider={props.vendor} size={14} />
          <Text class="text-[13px] text-foreground">{info().primary}</Text>
        </View>
      }
      onReorder={props.onReorder}
      class="gap-1 border-b-[0.5px] border-hairline py-2 last:border-b-0"
    >
      <View class="min-h-[30px] flex-row items-center gap-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
              {info().primary}
            </Text>
            <If when={info().secondary}>
              {(sec) => (
                <Text class="shrink text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {sec()}
                </Text>
              )}
            </If>
            <If when={props.account.hostLogin}>
              <Text class="shrink-0 rounded-[5px] bg-foreground/[0.07] px-1.5 py-[1px] text-[10.5px] text-muted-foreground">
                原有登录
              </Text>
            </If>
            <If when={props.account.plan}>
              {(plan) => (
                <Text
                  testID={`account-plan-${props.account.id}`}
                  class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] text-[10.5px] text-foreground/80"
                >
                  {plan()}
                </Text>
              )}
            </If>
          </View>
          <If when={trouble() || (!info().supportsQuota && quotas().length === 0)}>
            <Text
              class={`text-[11px] ${trouble() ? "text-status-waiting" : "text-muted-foreground"}`}
              style={{ numberOfLines: 1 }}
            >
              {trouble() ?? "不支持额度查询"}
            </Text>
          </If>
        </View>
        <If when={props.current}>
          <Text class="px-2 text-[12px] text-muted-foreground">使用中</Text>
        </If>
        <If when={!props.current}>
          <MacButton
            testID={`account-use-${props.account.id}`}
            label="使用"
            disabled={!props.host.online}
            onPress={() => void switchMachineAccount(props.host.id, props.vendor, props.account.id, info().primary)}
          />
        </If>
        <RowMenuButton
          testID={`account-menu-${props.account.id}`}
          accessibilityLabel={`${info().primary} 的更多操作`}
          onPress={() =>
            openNativeMenu([
              {
                label: "重命名…",
                disabled: !props.host.online,
                onSelect: () =>
                  renameTarget.set({
                    hostId: props.host.id,
                    vendor: props.vendor,
                    accountId: props.account.id,
                    initial: info().primary,
                  }),
              },
              {
                label: "重新登录…",
                disabled: !props.host.online,
                onSelect: () =>
                  void beginAccountLogin({
                    hostId: props.host.id,
                    hostName: hostTitle(props.host),
                    vendor: props.vendor,
                    window: "settings",
                    accountId: props.account.id,
                  }),
              },
              { type: "separator" },
              {
                label: "移除…",
                destructive: true,
                disabled: !props.host.online,
                onSelect: () => void removeAccount(props.host, props.vendor, props.account),
              },
            ])
          }
        />
      </View>
      <Each of={quotas()} key={(q) => q.id}>
        {(q) => <QuotaRow line={q()} barWidth={72} />}
      </Each>
    </ReorderableRow>
  );
}

function AutomaticSwitching() {
  const asking = signal(false);
  return (
    <If when={automaticSwitching() !== null}>
      <SettingsGroup>
        <SettingsRow
          label="额度用完自动切换"
          description="某个账号额度用完时，等当前这一轮结束，再换到同一台执行机上同一服务商的下一个账号。"
        >
          <ToggleSwitch
            testID="auto-switch-toggle"
            accessibilityLabel="额度用完自动切换账号"
            checked={Boolean(automaticSwitching()) || asking()}
            onChange={(on) => {
              if (on) asking.set(true);
              else void setAutomaticSwitching(false);
            }}
          />
        </SettingsRow>
      </SettingsGroup>
      <FormSheet
        testID="auto-switch-confirm-sheet"
        open={asking()}
        width={440}
        closeOnBackdropPress
        title="开启自动切换？"
        onClose={() => asking.set(false)}
        actions={
          <>
            <SheetButton testID="auto-switch-cancel" label="取消" onPress={() => asking.set(false)} />
            <SheetButton
              testID="auto-switch-confirm"
              label="开启"
              primary
              onPress={() => {
                void setAutomaticSwitching(true);
                asking.set(false);
              }}
            />
          </>
        }
      >
        <Text class="text-[13px] leading-[20px] text-muted-foreground">
          某个账号额度用完时，Cairn 在同一台执行机上换到同一服务商的下一个可用账号：等当前这一轮结束，重启任务，接着原来的对话继续。已暂停、冷却中或没有额度的账号会跳过。
        </Text>
      </FormSheet>
    </If>
  );
}

function VendorAccounts(props: { vendor: string }) {
  const held = () => accountsOnHosts(accountDisplayHosts(), props.vendor);
  const offers = () => signInItems(props.vendor, "settings");
  return (
    <View testID="vendor-accounts" class="gap-1">
      <View class="h-7 flex-row items-center justify-between">
        <Text class="text-[12px] font-medium text-muted-foreground">账号</Text>
        <If when={offers().length > 0}>
          <MacButton testID="account-add" label="添加账号…" menu={offers} />
        </If>
      </View>
      <If when={held().length === 0}>
        <EmptyLine testID="models-empty-accounts" text="还没有登录账号" class="py-2" />
      </If>
      <Each of={held()} key={(h) => h.host.id}>
        {(h) => (
          <View class="pt-1">
            <View class="h-6 flex-row items-center gap-1.5">
              <MachineMark machine={h().host} size={20} />
              <Text class="text-[12px] font-medium text-foreground">{hostTitle(h().host)}</Text>
              <If when={!h().host.online}>
                <Text class="text-[11px] text-muted-foreground">离线</Text>
              </If>
              <If when={h().host.id === SERVER_HOST_ID}>
                <Text class="text-[11px] text-muted-foreground">只给主对话用</Text>
              </If>
            </View>
            <View class="pl-[26px]">
              <Each of={h().slot.accounts} key={(a) => a.id}>
                {(a) => (
                  <AccountRow
                    host={h().host}
                    vendor={props.vendor}
                    account={a()}
                    canReorder={h().slot.accounts.length > 1}
                    current={h().slot.activeAccountId === a().id || h().slot.accounts.length === 1}
                    onReorder={(draggedId, targetId, edge) => {
                      const ids = h().slot.accounts.map((item) => item.id);
                      const nextIds = reorderIds(ids, draggedId, targetId, edge);
                      void reorderMachineAccounts(h().host.id, props.vendor, nextIds);
                    }}
                  />
                )}
              </Each>
              <If when={h().slot.accounts.length === 0 ? h().slot.detected : null}>
                {(found) => (
                  <View class="min-h-[38px] flex-row items-center gap-2">
                    <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                      {found().identity ?? "这台机器上已有登录"}
                    </Text>
                    <MacButton
                      testID={`account-import-${h().host.id}-${props.vendor}`}
                      label="导入"
                      disabled={!h().host.online}
                      onPress={() => void addAccount(h().host, props.vendor, "settings")}
                    />
                  </View>
                )}
              </If>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

function SourceRow(props: {
  source: Source;
  active: boolean;
  canReorder: boolean;
  onPick: () => void;
  onReorder: (draggedId: string, targetId: string, edge: "before" | "after") => void;
}) {
  return (
    <ReorderableRow
      group="provider-order"
      id={props.source.key}
      disabled={!props.canReorder}
      indicatorInset={6}
      preview={
        <View class={`h-8 flex-row items-center gap-2 rounded-[8px] bg-card px-2.5 ${ELEVATION.floating}`}>
          <SourceMark provider={props.source.key} size={15} />
          <Text class="text-[13px] text-foreground">{props.source.label}</Text>
        </View>
      }
      onReorder={props.onReorder}
    >
      <Button
        testID={`source-${props.source.key}`}
        selected={props.active}
        onPressDown={props.onPick}
        onPress={props.onPick}
        style={{ borderCurve: "continuous" }}
        class={`h-8 w-full flex-row items-center gap-2 rounded-[8px] px-2.5 ${
          props.active ? FILL.selected : "hover:bg-foreground/[0.055]"
        }`}
      >
        <SourceMark provider={props.source.key} size={15} />
        <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
          {props.source.label}
        </Text>
      </Button>
    </ReorderableRow>
  );
}

function ModelLine(props: {
  model: ModelCatalogItem;
  providerId?: string;
  subscriptionVendor?: string | null;
}) {
  const togglingFavorite = signal(false);
  const canTest = () => Boolean(props.providerId || props.subscriptionVendor) && props.model.runnable !== false;
  const favorited = () =>
    isFavoriteModel(bootstrapData()?.topModels?.models, props.model.provider, props.model.modelId);

  const onToggleFavorite = async () => {
    if (togglingFavorite()) return;
    togglingFavorite.set(true);
    await toggleFavoriteModel(props.model.provider, props.model.modelId);
    togglingFavorite.set(false);
  };

  return (
    <View class="group h-8 flex-row items-center gap-2">
      <ModelMark provider={props.model.provider} modelId={props.model.modelId} size={15} />
      <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
        {props.model.label}
      </Text>
      <If when={props.model.runnable === false}>
        <Text class="shrink-0 text-[11px] text-muted-foreground">不可用</Text>
      </If>
      <If when={props.model.runnable !== false}>
        <Button
          testID={`model-favorite-${props.model.modelId}`}
          accessibilityLabel={favorited() ? `取消收藏 ${props.model.label}` : `收藏 ${props.model.label}`}
          disabled={togglingFavorite()}
          onPress={() => void onToggleFavorite()}
          class={`h-6 w-6 shrink-0 items-center justify-center rounded-[6px] hover:bg-foreground/[0.12] ${
            favorited() ? "bg-foreground/[0.06]" : "opacity-0 group-hover:opacity-100"
          }`}
        >
          <Icon name="star" size={16} tone={favorited() ? "fg" : "muted"} />
        </Button>
      </If>
      <If when={canTest()}>
        <ConnectionTest
          inRow
          testID={`model-test-${props.model.modelId}`}
          label="测试"
          accessibilityLabel={`测试 ${props.model.label}`}
          subject={props.model.modelId}
          run={() =>
            testModelConnection({
              providerId: props.providerId,
              subscriptionVendor: props.subscriptionVendor,
              modelId: props.model.modelId,
              label: props.model.label,
            })
          }
        />
      </If>
    </View>
  );
}

function OfferModels(props: { offer: Offer; titled: boolean }) {
  const endpoint = () =>
    (bootstrapData()?.providers?.providers ?? []).find((p) => (p.providerId ?? p.id) === props.offer.key) ?? null;
  const vendor = () => accountVendorOf(props.offer.key);
  return (
    <View class="gap-0.5">
      <View class="min-h-7 flex-row items-center gap-2">
        <Text class="text-[12px] font-medium text-muted-foreground">
          {props.titled ? props.offer.label : "模型"} · {props.offer.models.length}
        </Text>
        <If when={endpoint()?.baseUrl}>
          {(url) => (
            <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {url()}
            </Text>
          )}
        </If>
      </View>
      <Each of={props.offer.models} key={(m) => m.id}>
        {(m) => (
          <ModelLine
            model={m()}
            providerId={endpoint()?.id}
            subscriptionVendor={!endpoint()?.id ? vendor() : null}
          />
        )}
      </Each>
    </View>
  );
}

function ProjectModelOverrides() {
  const resettingId = signal<string | null>(null);
  const rows = () => projectsWithModelOverride(bootstrapData()?.projects ?? []);

  const reset = async (projectId: string) => {
    if (resettingId()) return;
    resettingId.set(projectId);
    await resetProjectModelOverride(projectId);
    resettingId.set(null);
  };

  return (
    <If when={rows().length > 0}>
      <View testID="project-model-overrides">
        <SettingsGroup title="项目单独设置的模型">
          <Each of={rows()} key={(r) => r.project.id}>
            {(row) => {
              const provider = () => row().override.provider ?? "";
              const modelId = () => row().override.modelId ?? "";
              const label = () => row().override.label ?? catalogLabel(provider(), modelId());
              return (
                <SettingsRow label={row().project.name} description={label()}>
                  <View class="flex-row items-center gap-2">
                    <ModelMark provider={provider()} modelId={modelId()} size={15} />
                    <MacButton
                      testID={`project-model-reset-${row().project.id}`}
                      label="重置为默认"
                      disabled={resettingId() === row().project.id}
                      onPress={() => void reset(row().project.id)}
                    />
                  </View>
                </SettingsRow>
              );
            }}
          </Each>
        </SettingsGroup>
      </View>
    </If>
  );
}

export function ModelsSection() {
  const picked = signal("");
  const adding = signal(false);
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  effect(() => {
    if (!pendingAddProvider()) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!mounted || !pendingAddProvider()) return;
        pendingAddProvider.set(false);
        adding.set(true);
      });
    });
  });
  const filter = () => settingsQuery().trim().toLowerCase();
  const shown = computed(() =>
    sources().flatMap((s) => {
      const matches = (m: ModelCatalogItem) =>
        `${s.label} ${s.key} ${m.label} ${m.modelId}`.toLowerCase().includes(filter());
      const offers = s.offers
        .map((o) => ({ ...o, models: o.models.filter(matches) }))
        .filter((o) => o.models.length > 0);
      return !filter() || offers.length > 0 || s.label.toLowerCase().includes(filter())
        ? [{ ...s, offers }]
        : [];
    }),
  );
  const current = () => shown().find((s) => s.key === picked() || s.offers.some((offer) => offer.key === picked())) ?? shown()[0] ?? null;
  const canReorderProviders = () => !filter() && sources().length > 1;

  return (
    <View class="gap-5">
      <DefaultModel onAddProvider={() => adding.set(true)} />
      <ProjectModelOverrides />
      <View class="gap-1.5">
        <Text class="px-3.5 text-[13px] font-medium text-foreground">账号与模型</Text>
        <View
          testID="models-split-card"
          class="flex-row overflow-hidden rounded-[16px] bg-card"
          style={{ height: 460, borderCurve: "continuous" }}
        >
          <If when={sources().length === 0}>
            <View testID="models-empty-sources" class="flex-1 items-center justify-center px-8 py-10">
              <If when={!filter()}>
                <View class="w-full max-w-[340px] items-center gap-3">
                  <View
                    class="h-11 w-11 items-center justify-center rounded-[12px] border border-foreground/[0.10] bg-foreground/[0.045]"
                    style={{ borderCurve: "continuous" }}
                  >
                    <Icon name="layers" size={20} tone="muted" />
                  </View>
                  <View class="items-center gap-1">
                    <Text class="text-center text-[14px] font-medium text-foreground">
                      还没有接入模型服务商
                    </Text>
                    <Text class="text-center text-[12.5px] leading-[18px] text-muted-foreground">
                      接入订阅账号、API Key 或本地模型后即可开始对话
                    </Text>
                  </View>
                  <Button
                    testID="provider-add"
                    onPress={() => adding.set(true)}
                    style={{ borderCurve: "continuous" }}
                    class={`mt-1 h-8 flex-row items-center justify-center gap-1.5 rounded-[8px] px-3.5 ${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`}
                  >
                    <Icon name="plus" size={16} tone="primary-fg" />
                    <Text class="text-[13px] font-medium text-primary-foreground">添加服务商</Text>
                  </Button>
                  <View testID="models-empty-import-slot" class="mt-0.5 min-h-[20px] w-full items-center justify-center" />
                </View>
              </If>
              <If when={Boolean(filter())}>
                <EmptyLine text="没有匹配的模型或服务商" align="center" />
              </If>
            </View>
          </If>
          <If when={sources().length > 0}>
            <View class="w-[188px] shrink-0 border-r border-foreground/[0.10] p-2 gap-2">
              <AppScroll fadeEdges class="flex-1" contentClass="gap-0.5">
                <Each of={shown()} key={(s) => s.key}>
                  {(s) => (
                    <SourceRow
                      source={s()}
                      active={current()?.key === s().key}
                      canReorder={canReorderProviders()}
                      onPick={() => picked.set(s().key)}
                      onReorder={(draggedId, targetId, edge) => {
                        if (!canReorderProviders()) return;
                        const currentSources = sources();
                        const nextKeys = reorderIds(
                          currentSources.map((item) => item.key),
                          draggedId,
                          targetId,
                          edge,
                        );
                        const byKey = new Map(currentSources.map((item) => [item.key, item]));
                        const configured = bootstrapData()?.providers?.providers ?? [];
                        const nextOrder = buildProviderOrderPayload(
                          nextKeys.flatMap((key) => {
                            const item = byKey.get(key);
                            return item ? [item] : [];
                          }),
                          configured,
                        );
                        void reorderProviders(nextOrder);
                      }}
                    />
                  )}
                </Each>
              </AppScroll>
              <View class="shrink-0 border-t border-foreground/[0.10] pt-2">
                <Button
                  testID="provider-add"
                  onPress={() => adding.set(true)}
                  style={{ borderCurve: "continuous" }}
                  class={`h-8 w-full flex-row items-center justify-center gap-1.5 rounded-[8px] border border-foreground/[0.10] bg-foreground/[0.045] px-2.5 ${HOVER_FADE} hover:bg-foreground/[0.085] active:bg-foreground/[0.14]`}
                >
                  <Icon name="plus" size={16} tone="fg" />
                  <Text class="text-[13px] text-foreground">添加服务商…</Text>
                </Button>
              </View>
            </View>
            <AppScroll fadeEdges class="flex-1 min-w-0" contentClass="gap-3 p-3.5">
              <If when={!current()}>
                <EmptyLine
                  testID="models-empty-sources"
                  text="没有匹配的模型或服务商"
                  align="center"
                  class="py-8"
                />
              </If>
              <If when={current()?.vendor}>{(vendor) => <VendorAccounts vendor={vendor()} />}</If>
              <If when={current()}>
                {(source) => (
                  <>
                    <If when={source().offers.length === 0}>
                      <EmptyLine testID="models-empty-offers" text="还没有可用的模型" />
                    </If>
                    <Each of={source().offers} key={(o) => o.key}>
                      {(o) => <OfferModels offer={o()} titled={source().offers.length > 1} />}
                    </Each>
                  </>
                )}
              </If>
            </AppScroll>
          </If>
        </View>
      </View>
      <AutomaticSwitching />
      <AddProviderSheet open={adding()} onClose={() => adding.set(false)} onAdded={(providerId) => picked.set(providerId)} />
      <RenameAccountSheet />
    </View>
  );
}
