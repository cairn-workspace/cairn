import { type ScrollRef, computed, Scroll, signal, Text, View } from "nsh";
import { Button, Input, TitleBar } from "nsh/base";
import { Window } from "nsh/desktop";
import type { ModelCatalogItem, SettingsSectionId } from "../api/types";
import { deviceName, formatCompactTokens, formatRelativeAge, machineActivity, providerName } from "../lib/format";
import { groupPairedDevices } from "../lib/paired-devices";
import { COLOR_SCHEMES } from "../lib/color-schemes";
import {
  appearanceMode,
  applyColorScheme,
  colorSchemeId,
  appZoom,
  applyAppearance,
  bootstrapData,
  checkAppUpdate,
  connectAndBootstrap,
  dailyUsage,
  dailyUsageError,
  dailyUsageLoading,
  getAppVersionInfo,
  hostConfig,
  loadDailyUsage,
  loadSettingsSection,
  modelCatalog,
  selectedModelLabel,
  selectedModelChoice,
  catalogLabel,
  saveCoordinator,
  openOnboarding,
  settingsCache,
  settingsOpen,
  settingsSection,
  showToast,
  signOutHost,
  stepZoom,
  testTeamProvider,
} from "../store/app-store";
import { Icon, machineIconName, ModelMark, SourceMark } from "../ui/icons";
import { HintTooltip, MacButton, SectionCard, SegmentedControl, SettingsGroup, SettingsRow, StatusBadge, StatusDot } from "../ui/primitives";

const SECTIONS: { id: SettingsSectionId; label: string; icon: string }[] = [
  { id: "account", label: "账号", icon: "user" },
  { id: "general", label: "通用", icon: "settings" },
  { id: "models", label: "模型", icon: "sparkles" },
  { id: "machines", label: "执行机", icon: "monitor" },
  { id: "skills", label: "技能", icon: "terminal" },
  { id: "apps", label: "应用", icon: "plug" },
  { id: "im", label: "聊天应用", icon: "message" },
  { id: "remote", label: "远程访问", icon: "globe" },
  { id: "secrets", label: "密钥", icon: "key" },
];

function selectSection(id: SettingsSectionId) {
  settingsSection.set(id);
  if (id === "account") {
    void loadDailyUsage();
  } else if (id === "apps" || id === "secrets" || id === "remote" || id === "im") {
    void loadSettingsSection(id);
  }
}

function userInitial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || "C";
}

function AccountSection() {
  const user = () => bootstrapData()?.user;
  const name = () => user()?.displayName ?? user()?.name ?? "Cairn";
  return (
    <View class="gap-5">
      <View class="items-center gap-1.5 pt-4 pb-1">
        <View class="h-16 w-16 rounded-full bg-muted items-center justify-center">
          <Text class="text-[26px] font-semibold text-foreground">{userInitial(name())}</Text>
        </View>
        <Text testID="account-name" class="text-[17px] font-semibold text-foreground">{name()}</Text>
        <Text class="text-[13.5px] text-muted-foreground">{user()?.email ?? hostConfig()?.url ?? ""}</Text>
      </View>
      <UsageCard />
      <SettingsGroup title="服务端">
        <SettingsRow label="当前服务器" description={hostConfig()?.source === "local-config" ? "来自本机配对" : "手动连接"}>
          <Text class="text-[13.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {hostConfig()?.url ?? "未连接"}
          </Text>
        </SettingsRow>
        <SettingsRow label="退出当前服务器" description="退出后需要重新配对或手动连接。">
          <MacButton testID="sign-out-host-btn" size="sm" label="退出…" onPress={() => void signOutHost()} />
        </SettingsRow>
      </SettingsGroup>
    </View>
  );
}

function UsageCard() {
  const days = () => dailyUsage()?.days ?? [];
  const total = () => days().reduce((acc, d) => acc + (d.coordinator ?? 0) + (d.tasks ?? 0), 0);
  const coordinatorTotal = () => days().reduce((acc, d) => acc + (d.coordinator ?? 0), 0);
  const taskTotal = () => days().reduce((acc, d) => acc + (d.tasks ?? 0), 0);
  const maxDay = () => Math.max(1, ...days().map((d) => (d.coordinator ?? 0) + (d.tasks ?? 0)));
  const CHART_HEIGHT = 120;
  return (
    <View testID="settings-usage-section" class="gap-2">
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-[14px] font-semibold text-foreground">Token 用量 · 近 14 天</Text>
        <MacButton size="sm" variant="subtle" label="刷新" onPress={() => void loadDailyUsage()} />
      </View>
      <View class="rounded-xl bg-card/85 border border-hairline p-4 gap-3">
        <View class="flex-row items-end justify-between gap-4">
          <Text class="text-[34px] font-semibold text-foreground leading-[38px]">{formatCompactTokens(total())}</Text>
          <View class="gap-1 items-end">
            <View class="flex-row items-center gap-1.5">
              <View class="h-2 w-2 rounded-[2px] bg-foreground" />
              <Text class="text-[12.5px] text-muted-foreground">主对话 {formatCompactTokens(coordinatorTotal())}</Text>
            </View>
            <View class="flex-row items-center gap-1.5">
              <View class="h-2 w-2 rounded-[2px] bg-muted-foreground/50" />
              <Text class="text-[12.5px] text-muted-foreground">任务 {formatCompactTokens(taskTotal())}</Text>
            </View>
          </View>
        </View>
        <If when={dailyUsageLoading() && days().length === 0}>
          <Text class="text-[13px] text-muted-foreground">正在读取用量…</Text>
        </If>
        <If when={dailyUsageError()}>
          <Text class="text-[13px] text-status-error">读取失败：{dailyUsageError()}</Text>
        </If>
        <View class="flex-row items-end gap-1.5" style={{ height: CHART_HEIGHT }}>
          <Each of={days()} key={(d) => d.date}>
            {(d) => {
              const h = (v: number) => (v / maxDay()) * CHART_HEIGHT;
              return (
                <View
                  class="flex-1 justify-end"
                  style={{ height: CHART_HEIGHT }}
                  tooltip={<HintTooltip text={`${d().date} · 主对话 ${formatCompactTokens(d().coordinator)} · 任务 ${formatCompactTokens(d().tasks)}`} />}
                >
                  <View class="w-full rounded-t-[3px] bg-muted-foreground/50" style={{ height: h(d().tasks ?? 0) }} />
                  <View class="w-full bg-foreground" style={{ height: h(d().coordinator ?? 0) }} />
                </View>
              );
            }}
          </Each>
        </View>
        <View class="flex-row justify-between">
          <Text class="text-[11.5px] text-muted-foreground">{days()[0]?.date.slice(5) ?? ""}</Text>
          <Text class="text-[11.5px] text-muted-foreground">{days().at(-1)?.date.slice(5) ?? ""}</Text>
        </View>
      </View>
    </View>
  );
}

function GeneralSection() {
  const manualUrl = signal(hostConfig()?.url ?? "");
  const manualToken = signal("");
  const scalePercent = () => `${Math.round(appZoom() * 100)}%`;
  return (
    <View class="gap-5">
      <SettingsGroup title="外观">
        <SettingsRow label="主题">
          <SegmentedControl
            testIDPrefix="theme-btn"
            value={appearanceMode()}
            options={[
              { id: "light", label: "浅色" },
              { id: "dark", label: "深色" },
              { id: "system", label: "跟随系统" },
            ]}
            onChange={(id) => applyAppearance(id as "light" | "dark" | "system")}
          />
        </SettingsRow>
        <SettingsRow label="配色" description="按钮、发送键和你的消息气泡的颜色。">
          <View class="flex-row items-center gap-2">
            <Each of={COLOR_SCHEMES} key={(c) => c.id}>
              {(c) => (
                <Button
                  testID={`scheme-btn-${c().id}`}
                  accessibilityLabel={c().label}
                  selected={colorSchemeId() === c().id}
                  onPress={() => applyColorScheme(c().id)}
                  class="items-center gap-1"
                >
                  <View
                    class={`h-7 w-7 rounded-full items-center justify-center border-2 ${
                      colorSchemeId() === c().id ? "border-foreground/70" : "border-transparent"
                    }`}
                  >
                    <View class="h-5 w-5 rounded-full" style={{ backgroundColor: c().swatch }} />
                  </View>
                  <Text class="text-[11.5px] text-muted-foreground">{c().label}</Text>
                </Button>
              )}
            </Each>
          </View>
        </SettingsRow>
        <SettingsRow label="界面缩放" description="整个窗口一起放大缩小，也可以用 ⌘+、⌘− 和 ⌘0。">
          <View class="flex-row items-center gap-1.5">
            <MacButton size="sm" label="−" onPress={() => stepZoom(-1)} />
            <Text class="w-12 text-center text-[13.5px] text-foreground">{scalePercent()}</Text>
            <MacButton size="sm" label="+" onPress={() => stepZoom(1)} />
          </View>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="应用">
        <SettingsRow label="版本" description={`Runtime ${getAppVersionInfo().nshVersion}`}>
          <View class="flex-row items-center gap-2">
            <Text class="text-[13.5px] text-muted-foreground">{getAppVersionInfo().version ?? "0.1.0"}</Text>
            <MacButton testID="check-update-btn" size="sm" label="检查更新…" onPress={() => void checkAppUpdate(false)} />
          </View>
        </SettingsRow>
        <SettingsRow label="引导流程" description="重新看一遍首次使用的介绍。">
          <MacButton testID="reopen-onboarding-btn" size="sm" label="重新体验" onPress={() => openOnboarding()} />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="连接其他服务器">
        <View class="gap-2 py-2.5">
          <Input
            value={manualUrl()}
            onChange={(e) => manualUrl.set(e.value)}
            placeholder="https://your-cairn-server"
            class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13.5px] text-foreground"
          />
          <Input
            value={manualToken()}
            onChange={(e) => manualToken.set(e.value)}
            masked
            placeholder="Device Token（可选，不会显示或写入日志）"
            class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13.5px] text-foreground"
          />
          <MacButton
            label="连接并刷新"
            size="sm"
            class="self-end"
            onPress={() => {
              if (!manualUrl().trim() || !manualToken().trim()) {
                void connectAndBootstrap();
                return;
              }
              void connectAndBootstrap({ url: manualUrl(), token: manualToken() });
              manualToken.set("");
            }}
          />
        </View>
      </SettingsGroup>
    </View>
  );
}

const effortLabels: Record<string, string> = {
  auto: "默认",
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

function ModelIcon(props: { model: string; provider: string }) {
  return <ModelMark provider={props.provider} modelId={props.model} size={16} />;
}

function ProviderIcon(props: { provider: string; size: number }) {
  return <SourceMark provider={props.provider} size={props.size} />;
}

function ModelsSection(props: { scrollToRoute: () => void }) {
  const catalog = computed(() => modelCatalog());
  const groups = computed(() => catalog().filter((g) => g.key !== "favorites" && g.key !== "auto"));
  const customProviders = () => bootstrapData()?.providers?.providers ?? [];
  const query = signal("");
  const expanded = signal("");
  const filter = () => query().trim().toLowerCase();
  const favorites = () => catalog().find((g) => g.key === "favorites")?.models ?? [];
  const sources = computed(() =>
    groups()
      .map((g) => ({
        ...g,
        models: g.models.filter((m) =>
          [g.label, g.key, m.label, m.modelId].join(" ").toLowerCase().includes(filter()),
        ),
      }))
      .filter((g) => g.models.length || !filter()),
  );
  const settings = () => bootstrapData()?.routingSettings;
  const rule = () => settings()?.rules.find((r) => r.use === "coordinator");
  const destination = () => rule() ?? settings()?.coordinatorDefault;
  const issue = () => settings()?.ruleIssues?.find((i) => i.use === "coordinator");
  const machine = () => bootstrapData()?.machines.find((m) => m.id === rule()?.machineId);
  const editing = signal(false);
  const saving = signal(false);
  const error = signal("");
  const version = signal<number | undefined>(undefined);
  const draft = signal<{ provider: string; modelId: string; level: string | null } | null>(null);
  const selected = () => draft() ?? destination();
  const provider = () => selected()?.provider ?? "";
  const modelId = () => selected()?.modelId ?? "";
  const entry = computed(() =>
    groups()
      .find((g) => g.key === provider())
      ?.models.find((m) => m.modelId === modelId()),
  );
  const level = () => (draft() ? draft()!.level : (rule()?.thinkingLevel ?? null));
  const reset = () => {
    editing.set(false);
    draft.set(null);
    expanded.set("");
    query.set("");
    error.set("");
  };
  const begin = () => {
    version.set(rule()?.updatedAt);
    draft.set({ provider: provider(), modelId: modelId(), level: level() });
    query.set("");
    expanded.set("");
    editing.set(true);
  };
  const pick = (model: ModelCatalogItem) => {
    draft.set({ provider: model.provider, modelId: model.modelId, level: null });
    error.set("");
    query.set("");
    expanded.set("");
    props.scrollToRoute();
  };
  const save = async () => {
    if (!draft() || saving() || !entry() || entry()?.runnable === false) return;
    saving.set(true);
    try {
      await saveCoordinator(provider(), modelId(), level(), version());
      reset();
    } catch (e) {
      error.set(
        String(e).includes("409")
          ? "路由已被更新，请取消后重新选择。"
          : "路由保存失败，请检查连接后重试。",
      );
    } finally {
      saving.set(false);
    }
  };
  const routeInfo = () =>
    [
      providerName(provider()),
      rule()?.machineId ? (machine() ? deviceName(machine()) : "指定设备不可用") : "自动选择执行机",
      editing() ? "" : "思考 " + (effortLabels[level() ?? "auto"] ?? level()),
    ]
      .filter(Boolean)
      .join("   ·   ");
  return (
    <View class="gap-3">
      <View class="rounded-2xl border border-hairline bg-card px-4 py-3 gap-3">
        <View class="flex-row items-center gap-3">
          <View class="w-10 h-10 items-center justify-center rounded-xl bg-muted">
            <Icon name="sparkles" size={20} tone="fg" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-[12.5px] font-medium text-muted-foreground">Coordinator</Text>
            <Text class="text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {entry()?.label ||
                catalogLabel(provider(), modelId()) ||
                (settings() ? "未配置模型" : "路由信息不可用")}
            </Text>
            <If when={Boolean(modelId())}>
              <Text class="text-[13px] text-muted-foreground">{routeInfo()}</Text>
            </If>
          </View>
          <If when={!editing()}>
            <MacButton size="sm" testID="route-edit" label="更改模型" onPress={begin} />
          </If>
        </View>
        <If when={Boolean(issue()) && !editing()}>
          <StatusBadge label="路由需检查" tone="waiting" />
        </If>
        <If when={editing()}>
          <If when={Boolean(entry()?.thinkingLevels?.length)}>
            <View class="flex-row flex-wrap gap-1.5 items-center">
              <Text class="text-[13px] text-muted-foreground mr-2">思考强度</Text>
              <Each
                of={["auto", ...(entry()?.thinkingLevels ?? []).filter((v) => v !== "auto")]}
                key={(v) => v}
              >
                {(v) => (
                  <MacButton
                    size="sm"
                    testID={`route-level-${v()}`}
                    disabled={saving()}
                    variant={(level() ?? "auto") === v() ? "primary" : "subtle"}
                    label={effortLabels[v()] ?? v()}
                    onPress={() =>
                      draft.update((d) => (d ? { ...d, level: v() === "auto" ? null : v() } : d))
                    }
                  />
                )}
              </Each>
            </View>
          </If>
          <If when={Boolean(error())}>
            <Text class="text-status-error text-[13px]">{error()}</Text>
          </If>
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 text-[13px] text-muted-foreground">
              从下方选择团队的 Coordinator 模型
            </Text>
            <MacButton size="sm" testID="route-cancel" label="取消" disabled={saving()} onPress={reset} />
            <MacButton
              size="sm"
              testID="route-save"
              variant="primary"
              label={saving() ? "保存中…" : "保存"}
              disabled={
                !entry() ||
                entry()?.runnable === false ||
                saving() ||
                (provider() === rule()?.provider &&
                  modelId() === rule()?.modelId &&
                  level() === rule()?.thinkingLevel)
              }
              onPress={() => void save()}
            />
          </View>
        </If>
        <If when={!editing()}>
          <View class="flex-row items-center border-t border-hairline pt-2 gap-2">
            <Text class="flex-1 text-[13px] text-muted-foreground">当前会话</Text>
            <ModelIcon
              model={selectedModelChoice()?.modelId ?? ""}
              provider={selectedModelChoice()?.provider ?? ""}
            />
            <Text class="text-[14px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {selectedModelLabel()}
            </Text>
          </View>
        </If>
      </View>
      <View class="h-8 flex-row items-center gap-2 rounded-xl bg-muted px-3">
        <Icon name="search" size={16} tone="muted" />
        <Input
          testID="catalog-search"
          value={query()}
          onChange={(e) => query.set(e.value)}
          placeholder="搜索模型、标识或服务商"
          class="flex-1 h-8 text-[14px] text-foreground"
        />
        <If when={Boolean(query())}>
          <Button testID="catalog-clear" accessibilityLabel="清除搜索" onPress={() => query.set("")}>
            <Icon name="close" size={16} />
          </Button>
        </If>
      </View>
      <If when={!filter() && favorites().length > 0}>
        <View class="gap-1.5">
          <Text class="px-1 text-[13px] font-medium text-muted-foreground">
            常用模型 {favorites().length}
          </Text>
          <View class="rounded-xl bg-card border border-hairline p-1">
            <Each of={favorites()} key={(m) => m.id}>
              {(m) => {
                const match = () =>
                  groups()
                    .find((g) => g.key === m().provider)
                    ?.models.find((item) => item.modelId === m().modelId);
                const chosen = () => m().provider === provider() && m().modelId === modelId();
                return (
                  <Button
                    testID={`favorite-${m().id}`}
                    disabled={!editing() || saving() || !match() || match()?.runnable === false}
                    onPress={() => pick(m())}
                    class={`flex-row h-8 rounded-lg items-center gap-2.5 px-2.5 ${editing() ? (chosen() ? "bg-accent-soft" : "hover:bg-muted") : ""}`}
                  >
                    <ModelIcon model={m().modelId} provider={m().provider} />
                    <Text class="flex-1 text-[14px] text-foreground" style={{ numberOfLines: 1 }}>
                      {m().label}
                    </Text>
                    <If when={editing() && chosen()}>
                      <Icon name="check" tone="accent" size={16} />
                    </If>
                    <Text class="text-[13px] text-muted-foreground">{providerName(m().provider)}</Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>
      </If>
      <View class="gap-1.5">
        <Text class="px-1 text-[13px] font-medium text-muted-foreground">
          {filter() ? "搜索结果" : "模型来源"} {sources().length}
        </Text>
        <View class="rounded-xl bg-card border border-hairline p-1">
          <If when={!sources().length}>
            <Text class="p-3 text-[14px] text-muted-foreground">
              {filter() ? "没有匹配的模型或服务商" : "暂无模型来源"}
            </Text>
          </If>
          <Each of={sources()} key={(g) => g.key}>
            {(g) => {
              const open = () => Boolean(filter()) || expanded() === g().key;
              return (
                <View>
                  <Button
                    testID={`source-${g().key}`}
                    disabled={Boolean(filter())}
                    onPress={() => expanded.set(open() ? "" : g().key)}
                    class="flex-row items-center gap-2.5 rounded-lg px-2.5 h-9 hover:bg-muted"
                  >
                    <ProviderIcon provider={g().key} size={16} />
                    <Text class="flex-1 text-[14px] font-medium text-foreground">{g().label}</Text>
                    <Text class="text-[13px] text-muted-foreground">
                      {g().runnable === false ? "不可用   " : ""}
                      {g().models.length} 个模型
                    </Text>
                    <Icon name={open() ? "chevron-down" : "chevron-right"} size={14} tone="muted" />
                  </Button>
                  <If when={open()}>
                    <View class="ml-4 pl-2 border-l border-border">
                      <Each of={g().models} key={(m) => m.id}>
                        {(m) => (
                          <Button
                            testID={`route-model-${m().id}`}
                            disabled={!editing() || saving() || m().runnable === false}
                            onPress={() => pick(m())}
                            class={`h-8 px-2 rounded-lg flex-row items-center gap-2 ${editing() ? "hover:bg-muted" : ""}`}
                          >
                            <Text
                              class="flex-1 text-[13.5px] text-foreground"
                              style={{ numberOfLines: 1 }}
                            >
                              {m().label}
                            </Text>
                            <If when={m().runnable === false}>
                              <Text class="text-[12px] text-muted-foreground">不可用</Text>
                            </If>
                            <If when={m().provider === provider() && m().modelId === modelId()}>
                              <Icon name="check" size={16} tone="accent" />
                            </If>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </View>
      <If when={!filter() && customProviders().length > 0}>
        <SectionCard title={`自定义服务商（${customProviders().length}）`}>
          <Each of={customProviders()} key={(p) => p.id ?? p.providerId ?? p.name ?? ""}>
            {(p) => (
              <View class="flex-row items-center justify-between gap-2 py-1">
                <View class="flex-1 min-w-0">
                  <Text class="text-[14px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    {p().label ?? p().name ?? p().providerId ?? p().id}
                  </Text>
                  <If when={Boolean(p().baseUrl)}>
                    <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {p().baseUrl}
                    </Text>
                  </If>
                </View>
                <StatusBadge
                  label={p().enabled === false ? "停用" : `${p().models?.length ?? 0} 模型`}
                  tone={p().enabled === false ? "done" : "running"}
                />
                <If when={Boolean(p().id)}>
                  <MacButton
                    size="sm"
                    label="测试"
                    onPress={() =>
                      void testTeamProvider(p().id!, p().label ?? p().name ?? p().providerId ?? p().id!)
                    }
                  />
                </If>
              </View>
            )}
          </Each>
        </SectionCard>
      </If>
    </View>
  );
}

function MachinesSection() {
  const list = () => bootstrapData()?.machines ?? [];
  const inspected = signal("");
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between px-2 py-1">
        <Text class="text-[16px] font-semibold text-foreground">已接入的设备</Text>
        <Text class="text-[13px] text-muted-foreground">
          {list().filter((m) => m.online).length} / {list().length} 在线
        </Text>
      </View>
      <If when={!list().length}>
        <Text class="px-2 text-muted-foreground">暂无执行机</Text>
      </If>
      <Each of={list()} key={(m) => m.id}>
        {(m) => {
          const open = () => inspected() === m().id;
          const cap = () => m().capabilities;
          const hardware = () => cap()?.hardware;
          const installed = () => (cap()?.runtimes ?? []).filter((r) => r.installState === "available");
          const specs = () =>
            [
              cap()?.osPlatform === "darwin"
                ? "macOS"
                : cap()?.osPlatform === "linux"
                  ? "Linux"
                  : cap()?.osPlatform,
              cap()?.arch,
              hardware()?.cpuCores ? `${hardware()?.cpuCores} 核` : "",
              hardware()?.memoryTotalMb
                ? `${Math.max(1, Math.round((hardware()?.memoryTotalMb ?? 0) / 1024))} GB 内存`
                : "",
            ]
              .filter(Boolean)
              .join("  ·  ");
          const accounts = () =>
            Object.entries(m().capabilities?.accounts ?? {}).flatMap(([vendor, slot]) =>
              (slot?.accounts ?? []).map((a) => ({ vendor, account: a })),
            );
          return (
            <View class="rounded-2xl bg-card border border-hairline p-1">
              <Button
                testID={`inspect-${m().id}`}
                onPress={() => inspected.set(open() ? "" : m().id)}
                class="flex-row items-center gap-3 p-3 rounded-xl hover:bg-muted"
              >
                <View
                  class="w-11 h-11 rounded-xl items-center justify-center bg-muted"
                >
                  <Icon name={machineIconName(m())} size={22} tone={m().online ? "fg" : "muted"} />
                </View>
                <View class="flex-1 min-w-0 gap-1">
                  <Text class="text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                    {deviceName(m())}
                  </Text>
                  <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {specs() || m().hostname || m().id}
                  </Text>
                  <If when={m().acceptsAutoDispatch === false}>
                    <Text class="text-[12.5px] text-muted-foreground">已暂停自动任务</Text>
                  </If>
                </View>
                <View class="items-end gap-1">
                  <View class="flex-row items-center gap-1.5">
                    <StatusDot tone={m().online ? "running" : m().starting ? "waiting" : "neutral"} />
                    <Text class="text-[13px] text-foreground">
                      {m().online ? "在线" : m().starting ? "启动中" : "离线"}
                    </Text>
                  </View>
                  <If when={m().online}>
                    <Text class="text-[12.5px] text-muted-foreground">{machineActivity(m())}</Text>
                  </If>
                </View>
                <Icon name={open() ? "chevron-down" : "chevron-right"} size={15} tone="muted" />
              </Button>
              <If when={open()}>
                <View
                  testID={`machine-detail-${m().id}`}
                  class="mx-3 border-t border-hairline py-3 gap-3"
                >
                  <View class="flex-row items-center gap-3">
                    <Text class="flex-1 text-[13px] text-muted-foreground">{m().hostname ?? m().id}</Text>
                    <Text class="text-[13px] text-foreground">CLI {m().latestCliVersion ?? "—"}</Text>
                  </View>
                  <If when={hardware()?.diskFreeMb !== undefined}>
                    <View class="flex-row justify-between">
                      <Text class="text-[13px] text-muted-foreground">数据磁盘</Text>
                      <Text class="text-[13px] text-foreground">
                        剩余 {Number(((hardware()?.diskFreeMb ?? 0) / 1024).toFixed(1))} GB
                      </Text>
                    </View>
                  </If>
                  <If when={Boolean(m().syncHealth)}>
                    <View class="flex-row justify-between">
                      <Text class="text-[13px] text-muted-foreground">已同步</Text>
                      <Text class="text-[13px] text-foreground">
                        {m().syncHealth?.syncedSkillsCount} 个技能 · {m().syncHealth?.syncedMcpCount} 个
                        MCP
                      </Text>
                    </View>
                  </If>
                  <If when={installed().length > 0}>
                    <Text class="pt-2 border-t border-hairline text-[13px] font-semibold text-muted-foreground">
                      已安装的运行环境 {installed().length}
                    </Text>
                    <Each of={installed()} key={(r) => r.runtime}>
                      {(r) => (
                        <View class="flex-row items-center gap-3">
                          <ProviderIcon provider={r().runtime} size={16} />
                          <Text class="flex-1 text-[14px] text-foreground" style={{ numberOfLines: 1 }}>
                            {providerName(r().runtime)}
                          </Text>
                          <Text class="text-[13px] text-muted-foreground">{r().version ?? ""}</Text>
                          <Text class="text-[13px] text-muted-foreground">
                            {r().authState === "logged_in"
                              ? "已登录"
                              : r().authState === "logged_out"
                                ? "未登录"
                                : r().authState === "unsupported"
                                  ? "无需登录"
                                  : "状态未知"}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </If>
                  <If when={Boolean(m().enabledRuntimes?.length) && !cap()?.runtimes}>
                    <Text class="text-[13px] text-foreground">
                      已启用 {m().enabledRuntimes?.join("  ·  ")}
                    </Text>
                  </If>
                  <If when={accounts().length > 0}>
                    <Text class="pt-2 border-t border-hairline text-[13px] font-semibold text-muted-foreground">
                      账号
                    </Text>
                  </If>
                  <Each of={accounts()} key={(a) => a.vendor + ":" + a.account.id}>
                    {(a) => (
                      <View class="flex-row items-center gap-3">
                        <Text class="text-[13px] text-muted-foreground">{providerName(a().vendor)}</Text>
                        <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                          {a().account.identity ?? a().account.id}
                        </Text>
                        <Text class="text-[13px] text-muted-foreground">{a().account.plan ?? ""}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function SkillsSection() {
  const query = signal("");
  const skills = () => {
    const q = query().trim().toLowerCase();
    return (bootstrapData()?.skills ?? []).filter(
      (s) =>
        !q ||
        (s.name ?? s.slug ?? "").toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q),
    );
  };
  return (
    <View class="gap-3">
      <Input
        value={query()}
        onChange={(e) => query.set(e.value)}
        placeholder="搜索技能…"
        class="h-8 rounded-xl border border-hairline bg-card/85 px-2.5 text-[13.5px] text-foreground"
      />
      <SectionCard title={`已安装技能（${skills().length}）`}>
        <Each of={skills()} key={(s) => s.id ?? s.slug ?? s.name ?? ""}>
          {(s) => (
            <View class="flex-row items-center justify-between gap-2 py-1">
              <View class="flex-1 min-w-0">
                <Text class="text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {s().name ?? s().slug}
                </Text>
                <If when={s().description}>
                  <Text class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {s().description}
                  </Text>
                </If>
              </View>
              <StatusBadge label={s().source ?? "已安装"} tone="done" />
            </View>
          )}
        </Each>
      </SectionCard>
    </View>
  );
}

function RemoteFetchedSection(props: { section: "apps" | "secrets" | "remote" | "im"; title: string }) {
  const entry = () => settingsCache()[props.section];

  const rows = (): {
    id: string;
    title: string;
    subtitle: string;
    badge: string;
    tone: "running" | "done" | "waiting";
  }[] => {
    const data = entry()?.data;
    if (!data) return [];
    if (props.section === "apps") {
      const arr = Array.isArray(data) ? data : ((data as { connectors?: unknown[] }).connectors ?? []);
      return arr.map((item, i) => {
        const r = item as Record<string, unknown>;
        return {
          id: String(r.id ?? i),
          title: String(r.label ?? r.slug ?? r.name ?? "MCP"),
          subtitle: String(r.url ?? r.command ?? r.transport ?? ""),
          badge: String(r.transport ?? "mcp"),
          tone: "running",
        };
      });
    }
    if (props.section === "secrets") {
      const arr = Array.isArray(data) ? data : ((data as { secrets?: unknown[] }).secrets ?? []);
      return arr.map((item, i) => {
        const r = item as Record<string, unknown>;
        return {
          id: String(r.id ?? i),
          title: String(r.name ?? "SECRET"),
          subtitle: String(r.delivery ?? r.kind ?? "env"),
          badge: String(r.kind ?? "env"),
          tone: "done",
        };
      });
    }
    if (props.section === "im") {
      const arr = (data as { connections?: unknown[] }).connections ?? [];
      return arr.map((item, i) => {
        const r = item as Record<string, unknown>;
        const ok = r.status === "ready";
        return {
          id: String(r.id ?? i),
          title: String(r.accountLabel ?? r.platform ?? "IM"),
          subtitle: String(r.platform ?? ""),
          badge: ok ? "已就绪" : String(r.status ?? "待配置"),
          tone: ok ? "running" : "waiting",
        };
      });
    }
    const devs = (data as { devices?: unknown[] }).devices;
    const records = (Array.isArray(devs) ? devs : []).map((item, i) => {
      const r = item as Record<string, unknown>;
      return {
        id: String(r.id ?? i),
        name: String(r.name ?? ""),
        lastSeenAt: typeof r.lastSeenAt === "number" ? r.lastSeenAt : null,
        current: r.current === true,
      };
    });
    return groupPairedDevices(records, Date.now()).map((g) => ({
      id: g.name,
      title: g.name,
      subtitle: [
        g.lastSeenAt ? `最近连接 ${formatRelativeAge(g.lastSeenAt)}` : "从未连接",
        g.pairings > 1 ? `配对过 ${g.pairings} 次` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      badge: g.current ? "本机" : g.activeRecently ? "活跃" : "闲置",
      tone: g.current || g.activeRecently ? "running" : "done",
    }));
  };

  return (
    <View class="gap-5">
      <SettingsGroup title={props.title}>
        <If when={entry()?.loading && rows().length === 0}>
          <SettingsRow label="正在读取…" />
        </If>
        <If when={Boolean(entry()?.error)}>
          <SettingsRow label="读取失败" description={entry()?.error ?? ""}>
            <MacButton size="sm" label="重试" onPress={() => void loadSettingsSection(props.section)} />
          </SettingsRow>
        </If>
        <If when={!entry()?.loading && !entry()?.error && rows().length === 0}>
          <SettingsRow label="暂无记录" />
        </If>
        <Each of={rows()} key={(r) => r.id}>
          {(r) => (
            <SettingsRow label={r().title} description={r().subtitle || undefined}>
              <StatusBadge label={r().badge} tone={r().tone} />
            </SettingsRow>
          )}
        </Each>
      </SettingsGroup>
    </View>
  );
}

export function SettingsWindow() {
  let scroll: ScrollRef | undefined;
  return (
    <Window
      id="settings"
      open={settingsOpen()}
      onOpenChange={(e) => settingsOpen.set(e.open)}
      onClosePress={() => settingsOpen.set(false)}
      title="Cairn 设置"
      defaultSize={{ width: 860, height: 666 }}
      minSize={{ width: 640, height: 420 }}
      backdrop="sidebar"
      titleBar={{ style: "hidden", height: 44, controlsOffset: { x: 14, y: 14 } }}
    >
      <View testID="settings-window" class="flex-1 flex-row bg-background">
        <View
          macos={{
            backdrop: {
              material: "sidebar",
              blending: "behindWindow",
              state: "followsWindowActiveState",
            },
          }}
          class="w-48 bg-sidebar-tint border-r border-sidebar-border shrink-0"
        >
          <TitleBar class="h-11 w-full" />
          <Scroll class="flex-1" contentClass="px-2.5 pb-3 gap-0.5">
            <Button
              testID="settings-nav-account"
              onPressDown={() => selectSection("account")}
              onPress={() => selectSection("account")}
              class={`h-12 mb-2 flex-row items-center gap-2.5 rounded-[10px] px-2 ${
                settingsSection() === "account" ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/55"
              }`}
            >
              <View class="h-8 w-8 rounded-full bg-muted items-center justify-center">
                <Text class="text-[14px] font-semibold text-foreground">
                  {userInitial(bootstrapData()?.user?.displayName ?? bootstrapData()?.user?.name ?? "")}
                </Text>
              </View>
              <View class="flex-1 min-w-0">
                <Text class="text-[14px] font-medium text-sidebar-foreground" style={{ numberOfLines: 1 }}>
                  {bootstrapData()?.user?.displayName ?? bootstrapData()?.user?.name ?? "Cairn"}
                </Text>
                <Text class="text-[12px] text-muted-foreground">账号与用量</Text>
              </View>
            </Button>
            <Each of={SECTIONS.filter((s) => s.id !== "account")} key={(s) => s.id}>
              {(sec) => (
                <Button
                  testID={`settings-nav-${sec().id}`}
                  onPressDown={() => selectSection(sec().id)}
                  onPress={() => selectSection(sec().id)}
                  class={`h-8 flex-row items-center gap-2.5 rounded-[10px] px-2 ${
                    settingsSection() === sec().id ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/55"
                  }`}
                >
                  <View class="h-[22px] w-[22px] rounded-[6px] bg-foreground/10 items-center justify-center">
                    <Icon name={sec().icon} size={15} tone="fg" />
                  </View>
                  <Text
                    class={`text-[14px] ${
                      settingsSection() === sec().id
                        ? "font-medium text-sidebar-accent-foreground"
                        : "text-sidebar-foreground"
                    }`}
                  >
                    {sec().label}
                  </Text>
                </Button>
              )}
            </Each>
          </Scroll>
        </View>

        <View class="flex-1 min-w-0">
          <TitleBar class="h-11 w-full">
            <View class="flex-1 flex-row items-center px-5">
              <Text class="text-[15px] font-semibold text-foreground">
                {settingsSection() === "account" ? "" : (SECTIONS.find((s) => s.id === settingsSection())?.label ?? "设置")}
              </Text>
            </View>
          </TitleBar>
          <Scroll
            ref={(ref) => {
              scroll = ref;
            }}
            class="flex-1"
            contentClass="px-5 pb-5 pt-2 gap-3 max-w-[780px] w-full"
          >
            <If when={settingsSection() === "account"}>
              <AccountSection />
            </If>
            <If when={settingsSection() === "general"}>
              <GeneralSection />
            </If>
            <If when={settingsSection() === "models"}>
              <ModelsSection scrollToRoute={() => scroll?.scrollTo({ y: 0, animated: true })} />
            </If>
            <If when={settingsSection() === "machines"}>
              <MachinesSection />
            </If>
            <If when={settingsSection() === "skills"}>
              <SkillsSection />
            </If>
            <If when={settingsSection() === "apps"}>
              <RemoteFetchedSection section="apps" title="MCP 连接器" />
            </If>
            <If when={settingsSection() === "im"}>
              <RemoteFetchedSection section="im" title="已连接的聊天应用" />
            </If>
            <If when={settingsSection() === "remote"}>
              <RemoteFetchedSection section="remote" title="已配对设备" />
            </If>
            <If when={settingsSection() === "secrets"}>
              <RemoteFetchedSection section="secrets" title="环境变量与密钥" />
            </If>
          </Scroll>
        </View>
      </View>
    </Window>
  );
}
