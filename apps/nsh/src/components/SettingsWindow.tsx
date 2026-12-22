import {
  type ScrollRef,
  computed,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { AlertDialog, Button, Input, TitleBar } from "nsh/base";
import { Window } from "nsh/desktop";
import type { ModelCatalogItem, SettingsSectionId } from "../api/types";
import { COLOR_SCHEMES } from "../lib/color-schemes";
import { deviceName, formatRelativeAge, machineActivity, providerName } from "../lib/format";
import { presentDesktopDevices } from "../lib/paired-devices";
import {
  dedupeImChannels,
  formatSecretDelivery,
  formatSecretKind,
  type ImChannelRow,
} from "../lib/settings-presenters";
import {
  appZoom,
  appsCategory,
  backgroundNotifications,
  appearanceMode,
  applyAppearance,
  applyColorScheme,
  bootstrapData,
  catalogLabel,
  checkAppUpdate,
  colorSchemeId,
  connectAndBootstrap,
  getAppVersionInfo,
  hostConfig,
  loadDailyUsage,
  loadSchedules,
  loadSettingsSection,
  notificationPermission,
  openNotificationSettings,
  setBackgroundNotifications,
  settingsQuery,
  modelCatalog,
  openOnboarding,
  saveCoordinator,
  coordinatorModelChoice,
  settingsCache,
  settingsOpen,
  settingsSection,
  signOutHost,
  stepZoom,
  answerImRequest,
  openNativeMenu,
  createPairingCode,
  openWechatLogin,
  removeDevice,
  removeIm,
  removeSecret,
  retryIm,
  secretBeingChanged,
  secretFormOpen,
  slackFormOpen,
  testTeamProvider,
} from "../store/app-store";
import { AppBrandTile, Icon, machineIconName, ModelMark, SourceMark } from "../ui/icons";
import { CopyButton } from "../ui/copy-button";
import { SkeletonRows } from "../ui/loading";
import { TooltipZoom } from "../ui/native-tooltip";
import {
  GlassCircleButton,
  MacButton,
  NativePopover,
  NavHistoryPill,
  PopoverDetailRow,
  PopoverPrimaryPill,
  SegmentedControl,
  type SettingsBadgeTone,
  SettingsGroup,
  SettingsIconBadge,
  SettingsRow,
  StatusDot,
} from "../ui/primitives";
import { HeaderSearch, RowMenuButton, ToggleSwitch } from "../ui/settings-parts";
import { AppsPageActions, AppsSection } from "./AppsSection";
import { AutomationsSection, newAutomation } from "./AutomationsSection";
import { importSkillOpen, SkillsSection } from "./SkillsSection";
import { ConnectSheets } from "./ConnectSheets";
import { ToastBanner } from "./ToastBanner";
import { UsageSection } from "./UsageSection";

type NavItem = { id: SettingsSectionId; label: string; icon: string; tone: SettingsBadgeTone };

const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: "常规",
    items: [
      { id: "general", label: "通用", icon: "settings", tone: "slate" },
      { id: "usage", label: "用量", icon: "bar-chart", tone: "blue" },
    ],
  },
  {
    title: "AI 与执行",
    items: [
      { id: "models", label: "模型", icon: "sparkles", tone: "indigo" },
      { id: "machines", label: "执行机", icon: "monitor", tone: "teal" },
      { id: "automations", label: "自动化", icon: "clock", tone: "purple" },
      { id: "skills", label: "技能", icon: "layers", tone: "indigo" },
    ],
  },
  {
    title: "集成与安全",
    items: [
      { id: "apps", label: "应用", icon: "plug", tone: "blue" },
      { id: "im", label: "聊天应用", icon: "message", tone: "green" },
      { id: "remote", label: "远程访问", icon: "globe", tone: "amber" },
      { id: "secrets", label: "密钥", icon: "key", tone: "rose" },
    ],
  },
];

const ALL_NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

function loadDataForSection(id: SettingsSectionId) {
  if (id === "usage" || id === "account") {
    void loadDailyUsage();
  } else if (id === "automations") {
    void loadSchedules();
  } else if (id === "apps" || id === "secrets" || id === "remote" || id === "im") {
    void loadSettingsSection(id);
  }
}

function userInitial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || "C";
}

const THEME_LOOKS = {
  light: { desk: "linear-gradient(135deg, #d9d9d7, #a9a9a6)", side: "#f3f2f1", main: "#ffffff", line: "#d8d8d6", box: "#f1f1f0" },
  dark: { desk: "linear-gradient(135deg, #4a4a4c, #161617)", side: "#1f1f20", main: "#111113", line: "#4b4b4e", box: "#2a2a2c" },
} as const;

function ThemePicture(props: { look: keyof typeof THEME_LOOKS; half?: boolean }) {
  const look = () => THEME_LOOKS[props.look];
  return (
    <View
      class="overflow-hidden"
      style={{
        width: 76,
        height: 50,
        backgroundImage: look().desk,
        ...(props.half ? { position: "absolute", top: 0, left: 0, clipPath: "inset(0 0 0 50%)" } : {}),
      }}
    >
      <View
        class="flex-row overflow-hidden rounded-tl-[6px]"
        style={{ position: "absolute", left: 12, top: 10, width: 70, height: 46, backgroundColor: look().main, boxShadow: "0 1px 6px #00000033" }}
      >
        <View class="flex-row gap-[2px] p-[4px]" style={{ width: 22, backgroundColor: look().side }}>
          <Each of={["#ff5f57", "#febc2e", "#28c840"]}>
            {(dot) => <View class="h-[3px] w-[3px] rounded-full" style={{ backgroundColor: dot() }} />}
          </Each>
        </View>
        <View class="flex-1 gap-[4px] p-[5px]">
          <View class="h-[2.5px] w-[26px] self-end rounded-full" style={{ backgroundColor: look().line }} />
          <View class="h-[2.5px] w-[32px] rounded-full" style={{ backgroundColor: look().line }} />
          <View class="h-[2.5px] w-[22px] rounded-full" style={{ backgroundColor: look().line }} />
          <View class="mt-[2px] h-[8px] w-[36px] rounded-full" style={{ backgroundColor: look().box }} />
        </View>
      </View>
    </View>
  );
}

function ThemeCards() {
  return (
    <View class="flex-row items-start gap-2.5 py-1">
      <Each
        of={[
          { id: "light" as const, label: "浅色" },
          { id: "dark" as const, label: "深色" },
          { id: "system" as const, label: "跟随系统" },
        ]}
        key={(o) => o.id}
      >
        {(option) => {
          const active = () => appearanceMode() === option().id;
          return (
            <Button
              testID={`theme-btn-${option().id}`}
              accessibilityLabel={option().label}
              selected={active()}
              onPress={() => applyAppearance(option().id)}
              class="items-center gap-1.5"
            >
              <View
                class={`rounded-[10px] border-2 p-[1.5px] ${active() ? "border-switch-on" : "border-transparent hover:border-foreground/[0.12]"}`}
                style={{ borderCurve: "continuous" }}
              >
                <View class="overflow-hidden rounded-[7px]" style={{ borderCurve: "continuous" }}>
                  <ThemePicture look={option().id === "dark" ? "dark" : "light"} />
                  <If when={option().id === "system"}>
                    <ThemePicture look="dark" half />
                  </If>
                </View>
              </View>
              <Text class={`text-[12px] ${active() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                {option().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function GeneralSection() {
  const user = () => bootstrapData()?.user;
  const name = () => user()?.displayName ?? user()?.name ?? "Cairn";
  const manualUrl = signal(hostConfig()?.url ?? "");
  const manualToken = signal("");
  const switchOpen = signal(false);
  const scalePercent = () => `${Math.round(appZoom() * 100)}%`;

  return (
    <View class="gap-5">
      <SettingsGroup title="账号与连接">
        <View class="py-3 flex-row items-center gap-3.5">
          <View class="h-10 w-10 rounded-full bg-background border-[0.5px] border-hairline items-center justify-center shrink-0">
            <Text class="text-[16px] font-semibold text-foreground">{userInitial(name())}</Text>
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text testID="account-name" class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                {name()}
              </Text>
              <Text class="text-[11px] text-muted-foreground">
                {hostConfig()?.source === "local-config" ? "本机配对" : "已连接"}
              </Text>
            </View>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {user()?.email ?? hostConfig()?.url ?? "未连接服务端"}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <NativePopover
              testID="switch-server-popover"
              open={switchOpen()}
              onOpenChange={(next) => switchOpen.set(next)}
              zoom={1}
              width={340}
              estimatedHeight={220}
              placement="bottom"
              align="end"
              offset={8}
              trigger={({ measure, toggle }) => (
                <View class="relative">
                  {measure}
                  <MacButton
                    size="sm"
                    variant="subtle"
                    label="切换服务器"
                    onPress={toggle}
                  />
                </View>
              )}
            >
              <View class="p-4 gap-3">
                <View class="gap-0.5">
                  <Text class="text-[13px] font-semibold text-foreground">连接其他服务器</Text>
                  <Text class="text-[12px] text-muted-foreground">
                    输入服务端地址与可选设备令牌，切换后立即刷新。
                  </Text>
                </View>
                <View class="gap-2">
                  <Input
                    value={manualUrl()}
                    onChange={(e) => manualUrl.set(e.value)}
                    placeholder="https://your-cairn-server"
                    class="h-8 rounded-[9px] border-[0.5px] border-hairline bg-background px-2.5 text-[13px] text-foreground"
                  />
                  <Input
                    value={manualToken()}
                    onChange={(e) => manualToken.set(e.value)}
                    masked
                    placeholder="Device Token（可选，不写入日志）"
                    class="h-8 rounded-[9px] border-[0.5px] border-hairline bg-background px-2.5 text-[13px] text-foreground"
                  />
                </View>
                <PopoverPrimaryPill
                  label="连接并刷新"
                  onPress={() => {
                    if (!manualUrl().trim() || !manualToken().trim()) {
                      void connectAndBootstrap();
                    } else {
                      void connectAndBootstrap({ url: manualUrl(), token: manualToken() });
                      manualToken.set("");
                    }
                    switchOpen.set(false);
                  }}
                />
              </View>
            </NativePopover>
            <MacButton
              testID="sign-out-host-btn"
              size="sm"
              label="退出"
              onPress={() => void signOutHost()}
            />
          </View>
        </View>
      </SettingsGroup>

      <SettingsGroup title="外观">
        <SettingsRow label="主题">
          <ThemeCards />
        </SettingsRow>
        <SettingsRow label="配色" description="发送按钮、重点标记与消息气泡的强调色。">
          <View class="flex-row items-center gap-2.5">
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
                  <Text class="text-[11px] text-muted-foreground">{c().label}</Text>
                </Button>
              )}
            </Each>
          </View>
        </SettingsRow>
        <SettingsRow label="界面缩放" description="整个窗口等比缩放，也支持 ⌘+ / ⌘− / ⌘0。">
          <View class="flex-row items-center gap-1.5">
            <MacButton size="sm" label="−" onPress={() => stepZoom(-1)} />
            <Text class="w-12 text-center text-[13px] text-foreground">{scalePercent()}</Text>
            <MacButton size="sm" label="+" onPress={() => stepZoom(1)} />
          </View>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="通知">
        <SettingsRow label="后台通知" description="不在看的对话有结果，或需要你拍板时，弹出系统通知。">
          <ToggleSwitch
            testID="background-notifications"
            accessibilityLabel="后台通知"
            checked={backgroundNotifications()}
            onChange={(on) => void setBackgroundNotifications(on)}
          />
        </SettingsRow>
        <If when={backgroundNotifications() && notificationPermission() === "denied"}>
          <SettingsRow label="系统设置里关闭了 Cairn 的通知">
            <MacButton size="sm" label="打开系统设置" onPress={() => void openNotificationSettings()} />
          </SettingsRow>
        </If>
      </SettingsGroup>

      <SettingsGroup title="应用">
        <SettingsRow label="当前版本" description={`Runtime ${getAppVersionInfo().nshVersion}`}>
          <View class="flex-row items-center gap-2">
            <Text class="text-[13px] text-muted-foreground">{getAppVersionInfo().version ?? "0.1.0"}</Text>
            <MacButton testID="check-update-btn" size="sm" label="检查更新…" onPress={() => void checkAppUpdate(false)} />
          </View>
        </SettingsRow>
        <SettingsRow label="引导流程" description="重新查看首次启动的模型、工具与权限引导。">
          <MacButton testID="reopen-onboarding-btn" size="sm" label="重新体验" onPress={() => openOnboarding()} />
        </SettingsRow>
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
  const settings = () => bootstrapData()?.routingSettings;
  const rule = () => settings()?.rules.find((r) => r.use === "coordinator");
  const destination = () => rule() ?? settings()?.coordinatorDefault;
  const runnableGroups = computed(() => {
    const destProv = destination()?.provider ?? "";
    return groups()
      .filter((g) => g.runnable !== false && g.models.length > 0)
      .sort((a, b) => (a.key === destProv ? -1 : b.key === destProv ? 1 : 0));
  });
  const unavailableGroups = computed(() =>
    groups().filter((g) => g.runnable === false || g.models.length === 0),
  );
  const customProviders = () => bootstrapData()?.providers?.providers ?? [];
  const selectedKey = signal("");
  const showUnavailable = signal(false);
  const filter = () => settingsQuery().trim().toLowerCase();
  const favorites = () => catalog().find((g) => g.key === "favorites")?.models ?? [];
  const searchResults = computed(() =>
    groups()
      .map((g) => ({
        ...g,
        models: g.models.filter((m) =>
          [g.label, g.key, m.label, m.modelId].join(" ").toLowerCase().includes(filter()),
        ),
      }))
      .filter((g) => g.models.length > 0 || (g.label.toLowerCase().includes(filter()) && !filter())),
  );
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

  const effectiveKey = () => {
    const cur = selectedKey();
    if (cur === "favorites" && favorites().length > 0) return "favorites";
    if (cur && groups().some((g) => g.key === cur)) return cur;
    const destProv = destination()?.provider;
    if (destProv && runnableGroups().some((g) => g.key === destProv)) return destProv;
    if (favorites().length > 0) return "favorites";
    return runnableGroups()[0]?.key ?? groups()[0]?.key ?? "";
  };

  const activeGroup = computed(() => groups().find((g) => g.key === effectiveKey()) ?? null);
  const activeCustom = computed(() => {
    const k = effectiveKey();
    return customProviders().find((p) => (p.providerId ?? p.id) === k) ?? null;
  });

  const reset = () => {
    editing.set(false);
    draft.set(null);
    settingsQuery.set("");
    error.set("");
  };
  const begin = () => {
    version.set(rule()?.updatedAt);
    draft.set({ provider: provider(), modelId: modelId(), level: level() });
    settingsQuery.set("");
    error.set("");
    editing.set(true);
    if (!provider() && favorites().length > 0) {
      selectedKey.set("favorites");
    }
  };
  const pick = (model: ModelCatalogItem) => {
    if (!editing()) {
      version.set(rule()?.updatedAt);
      editing.set(true);
    }
    draft.set({ provider: model.provider, modelId: model.modelId, level: null });
    error.set("");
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
      editing() ? "" : `思考 ${effortLabels[level() ?? "auto"] ?? level()}`,
    ]
      .filter(Boolean)
      .join(" · ");

  return (
    <View class="gap-4">
      <SettingsGroup title="当前路由">
        <View class="min-h-[54px] flex-row items-center gap-3 py-2.5 border-b-[0.5px] border-hairline">
          <ModelIcon model={modelId()} provider={provider()} />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-[13px] font-medium text-foreground">主对话默认模型</Text>
              <If when={Boolean(issue()) && !editing()}>
                <Text class="text-[11px] font-medium text-status-waiting">需检查</Text>
              </If>
            </View>
            <If when={Boolean(modelId())}>
              <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {routeInfo()}
              </Text>
            </If>
          </View>
          <Text class="text-[13px] font-semibold text-foreground max-w-[180px]" style={{ numberOfLines: 1 }}>
            {entry()?.label ||
              catalogLabel(provider(), modelId()) ||
              (settings() ? "未配置模型" : "路由不可用")}
          </Text>
          <If when={!editing()}>
            <MacButton size="sm" testID="route-edit" label="更改" onPress={begin} />
          </If>
        </View>

        <If when={editing()}>
          <View class="py-3 gap-2.5">
            <If when={Boolean(entry()?.thinkingLevels?.length)}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[12px] text-muted-foreground">思考强度</Text>
                <SegmentedControl
                  testIDPrefix="route-level"
                  value={level() ?? "auto"}
                  options={["auto", ...(entry()?.thinkingLevels ?? []).filter((v) => v !== "auto")].map((v) => ({
                    id: v,
                    label: effortLabels[v] ?? v,
                  }))}
                  onChange={(v) =>
                    draft.update((d) => (d ? { ...d, level: v === "auto" ? null : v } : d))
                  }
                />
              </View>
            </If>
            <If when={Boolean(error())}>
              <Text class="text-status-error text-[12px]">{error()}</Text>
            </If>
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 text-[12px] text-muted-foreground">
                在下方选择目标模型后点击保存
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
          </View>
        </If>

        <If when={!editing()}>
          <View class="min-h-[44px] flex-row items-center gap-2.5 py-2">
            <Text class="flex-1 text-[13px] text-muted-foreground">当前主对话会话</Text>
            <ModelIcon
              model={coordinatorModelChoice()?.modelId ?? ""}
              provider={coordinatorModelChoice()?.provider ?? ""}
            />
            <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
              {coordinatorModelChoice()?.label ?? "自动路由"}
            </Text>
          </View>
        </If>
      </SettingsGroup>

      <View
        class="rounded-[16px] bg-card overflow-hidden"
        style={{ borderCurve: "continuous" }}
      >
        <If when={Boolean(filter())}>
          <View class="p-2 gap-1">
            <If when={searchResults().length === 0}>
              <Text class="py-8 text-center text-[13px] text-muted-foreground">
                没有匹配的模型或服务商
              </Text>
            </If>
            <Each of={searchResults()} key={(g) => g.key}>
              {(g) => (
                <View class="gap-0.5 pb-1.5">
                  <View class="flex-row items-center gap-2 px-2.5 pt-1.5 pb-1">
                    <ProviderIcon provider={g().key} size={13} />
                    <Text class="text-[12px] font-medium text-muted-foreground flex-1">
                      {g().label}
                    </Text>
                    <If when={g().runnable === false}>
                      <Text class="text-[11px] text-muted-foreground">不可用</Text>
                    </If>
                  </View>
                  <Each of={g().models} key={(m) => m.id}>
                    {(m) => {
                      const chosen = () => m().provider === provider() && m().modelId === modelId();
                      return (
                        <Button
                          testID={`route-model-${m().id}`}
                          disabled={saving() || m().runnable === false}
                          onPress={() => pick(m())}
                          style={{ borderCurve: "continuous" }}
                          class={`h-9 rounded-[9px] px-2.5 flex-row items-center gap-2.5 ${
                            chosen() ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
                          }`}
                        >
                          <ModelIcon model={m().modelId} provider={m().provider} />
                          <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                            {m().label}
                          </Text>
                          <If when={m().runnable === false}>
                            <Text class="text-[11px] text-muted-foreground">不可用</Text>
                          </If>
                          <If when={chosen()}>
                            <Icon name="check" size={13} tone="fg" />
                          </If>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={!filter()}>
          <View class="flex-row min-h-[340px]">
            <View class="w-[196px] border-r-[0.5px] border-hairline p-2 gap-0.5 shrink-0">
              <If when={favorites().length > 0}>
                <Button
                  testID="source-favorites"
                  onPressDown={() => selectedKey.set("favorites")}
                  onPress={() => selectedKey.set("favorites")}
                  style={{ borderCurve: "continuous" }}
                  class={`h-9 px-2.5 rounded-[9px] flex-row items-center gap-2 ${
                    effectiveKey() === "favorites" ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
                  }`}
                >
                  <Icon name="star" size={14} tone={effectiveKey() === "favorites" ? "fg" : "muted"} />
                  <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                    常用模型
                  </Text>
                  <Text class="text-[11px] text-muted-foreground">{favorites().length}</Text>
                </Button>
              </If>

              <Each of={runnableGroups()} key={(g) => g.key}>
                {(g) => {
                  const active = () => effectiveKey() === g().key;
                  const isCurrent = () => provider() === g().key;
                  return (
                    <Button
                      testID={`source-${g().key}`}
                      onPressDown={() => selectedKey.set(g().key)}
                      onPress={() => selectedKey.set(g().key)}
                      style={{ borderCurve: "continuous" }}
                      class={`h-9 px-2.5 rounded-[9px] flex-row items-center gap-2 ${
                        active() ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
                      }`}
                    >
                      <ProviderIcon provider={g().key} size={14} />
                      <Text class={`flex-1 text-[13px] ${active() ? "font-medium text-foreground" : "text-foreground"}`} style={{ numberOfLines: 1 }}>
                        {g().label}
                      </Text>
                      <If when={isCurrent()}>
                        <StatusDot tone="running" size={5} />
                      </If>
                      <Text class="text-[11px] text-muted-foreground">{g().models.length}</Text>
                    </Button>
                  );
                }}
              </Each>

              <If when={unavailableGroups().length > 0}>
                <View class="pt-2 mt-1 border-t-[0.5px] border-hairline gap-0.5">
                  <Button
                    testID="source-unavailable-toggle"
                    onPressDown={() => showUnavailable.update((v) => !v)}
                    onPress={() => showUnavailable.update((v) => !v)}
                    style={{ borderCurve: "continuous" }}
                    class="h-8 px-2 rounded-[8px] flex-row items-center gap-1.5 hover:bg-foreground/[0.04]"
                  >
                    <Icon name={showUnavailable() ? "chevron-down" : "chevron-right"} size={12} tone="muted" />
                    <Text class="text-[12px] text-muted-foreground flex-1">
                      不可用
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">{unavailableGroups().length}</Text>
                  </Button>
                  <If when={showUnavailable()}>
                    <Each of={unavailableGroups()} key={(g) => g.key}>
                      {(g) => {
                        const active = () => effectiveKey() === g().key;
                        return (
                          <Button
                            testID={`source-${g().key}`}
                            onPressDown={() => selectedKey.set(g().key)}
                            onPress={() => selectedKey.set(g().key)}
                            style={{ borderCurve: "continuous" }}
                            class={`h-8 px-2.5 rounded-[8px] flex-row items-center gap-2 opacity-70 ${
                              active() ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
                            }`}
                          >
                            <ProviderIcon provider={g().key} size={13} />
                            <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                              {g().label}
                            </Text>
                            <Text class="text-[11px] text-muted-foreground">{g().models.length}</Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </If>
                </View>
              </If>
            </View>

            <View class="flex-1 min-w-0 p-3 gap-2">
              <If when={effectiveKey() === "favorites"}>
                <View class="flex-row items-center justify-between px-1.5 pb-1 border-b-[0.5px] border-hairline">
                  <Text class="text-[13px] font-semibold text-foreground">常用模型</Text>
                  <Text class="text-[12px] text-muted-foreground">{favorites().length} 个</Text>
                </View>
                <View class="gap-0.5">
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
                          disabled={saving() || !match() || match()?.runnable === false}
                          onPress={() => pick(m())}
                          style={{ borderCurve: "continuous" }}
                          class={`h-9 rounded-[9px] px-2.5 flex-row items-center gap-2.5 ${
                            chosen() ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
                          }`}
                        >
                          <ModelIcon model={m().modelId} provider={m().provider} />
                          <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                            {m().label}
                          </Text>
                          <If when={chosen()}>
                            <Icon name="check" tone="fg" size={13} />
                          </If>
                          <Text class="text-[12px] text-muted-foreground">{providerName(m().provider)}</Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <If when={effectiveKey() !== "favorites" ? activeGroup() : null}>
                {(g) => (
                  <View class="gap-2">
                    <View class="flex-row items-center justify-between gap-2 px-1.5 pb-1.5 border-b-[0.5px] border-hairline">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <ProviderIcon provider={g().key} size={15} />
                        <Text class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                          {g().label}
                        </Text>
                        <If when={g().runnable === false}>
                          <Text class="text-[11px] text-muted-foreground">当前不可用</Text>
                        </If>
                      </View>
                      <If when={Boolean(activeCustom()?.id)}>
                        <MacButton
                          size="sm"
                          label="测试连接"
                          onPress={() =>
                            void testTeamProvider(
                              activeCustom()!.id!,
                              activeCustom()!.label ?? activeCustom()!.name ?? g().label,
                            )
                          }
                        />
                      </If>
                      <Text class="text-[12px] text-muted-foreground shrink-0">{g().models.length} 个</Text>
                    </View>
                    <If when={Boolean(activeCustom()?.baseUrl)}>
                      <Text class="px-1.5 text-[11px] text-muted-foreground font-mono" style={{ numberOfLines: 1 }}>
                        {activeCustom()!.baseUrl}
                      </Text>
                    </If>
                    <View class="gap-0.5">
                      <Each of={g().models} key={(m) => m.id}>
                        {(m) => {
                          const chosen = () => m().provider === provider() && m().modelId === modelId();
                          return (
                            <Button
                              testID={`route-model-${m().id}`}
                              disabled={saving() || m().runnable === false}
                              onPress={() => pick(m())}
                              style={{ borderCurve: "continuous" }}
                              class={`h-9 rounded-[9px] px-2.5 flex-row items-center gap-2.5 ${
                                chosen() ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
                              }`}
                            >
                              <ModelIcon model={m().modelId} provider={m().provider} />
                              <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                                {m().label}
                              </Text>
                              <If when={m().runnable === false}>
                                <Text class="text-[11px] text-muted-foreground">不可用</Text>
                              </If>
                              <If when={chosen()}>
                                <Icon name="check" size={13} tone="fg" />
                              </If>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </View>
                )}
              </If>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}

function MachinesSection() {
  const list = () => bootstrapData()?.machines ?? [];
  const inspectedId = signal("");

  return (
    <View class="gap-4">
      <View class="flex-row items-center justify-between">
        <Text class="text-[12px] text-muted-foreground">
          {`${list().filter((m) => m.online).length}/${list().length} 台在线`}
        </Text>
        <MacButton size="sm" label="刷新" onPress={() => void connectAndBootstrap()} />
      </View>

      <If when={!list().length}>
        <SettingsGroup>
          <View class="py-8 items-center gap-2">
            <Icon name="monitor" size={22} tone="muted" />
            <Text class="text-[13px] font-medium text-foreground">暂无执行机</Text>
            <Text class="text-[12px] text-muted-foreground">在目标设备上运行 Runner 并完成配对后将显示在这里。</Text>
          </View>
        </SettingsGroup>
      </If>

      <If when={list().length > 0}>
        <SettingsGroup>
          <Each of={list()} key={(m) => m.id}>
            {(m) => {
              const cap = () => m().capabilities;
              const hardware = () => cap()?.hardware;
              const installed = () => (cap()?.runtimes ?? []).filter((r) => r.installState === "available");
              const specLine = () =>
                [
                  cap()?.osPlatform === "darwin" ? "macOS" : cap()?.osPlatform === "linux" ? "Linux" : cap()?.osPlatform,
                  cap()?.arch,
                  hardware()?.cpuCores ? `${hardware()?.cpuCores} 核` : "",
                  hardware()?.memoryTotalMb ? `${Math.max(1, Math.round((hardware()?.memoryTotalMb ?? 0) / 1024))} GB` : "",
                  hardware()?.diskFreeMb !== undefined ? `余 ${Number(((hardware()?.diskFreeMb ?? 0) / 1024).toFixed(0))} GB` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
              const accounts = () =>
                Object.entries(m().capabilities?.accounts ?? {}).flatMap(([vendor, slot]) =>
                  (slot?.accounts ?? []).map((a) => ({ vendor, account: a })),
                );
              const isOpen = () => inspectedId() === m().id;
              return (
                <NativePopover
                  testID={`machine-detail-${m().id}`}
                  open={isOpen()}
                  onOpenChange={(next) => {
                    if (next) inspectedId.set(m().id);
                    else if (inspectedId() === m().id) inspectedId.set("");
                  }}
                  zoom={1}
                  width={360}
                  estimatedHeight={240}
                  placement="bottom"
                  align="end"
                  offset={6}
                  trigger={({ measure, toggle }) => (
                    <Button
                      testID={`inspect-${m().id}`}
                      onPress={toggle}
                      class="relative flex-row items-center gap-3 py-3 border-b-[0.5px] border-hairline last:border-b-0 hover:bg-foreground/[0.045]"
                    >
                      {measure}
                      <View class="relative items-center justify-center shrink-0" style={{ width: 20, height: 20 }}>
                        <Icon name={machineIconName(m())} size={18} tone={m().online ? "fg" : "muted"} />
                        <View
                          class={`h-2 w-2 rounded-full border border-card ${m().online ? "bg-status-running" : m().starting ? "bg-status-waiting" : "bg-muted-foreground/45"}`}
                          style={{ position: "absolute", right: -2, bottom: -1 }}
                        />
                      </View>
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-2">
                          <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {deviceName(m())}
                          </Text>
                          <If when={m().acceptsAutoDispatch === false}>
                            <Text class="text-[11px] text-status-waiting">已暂停派单</Text>
                          </If>
                        </View>
                        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {specLine() || m().hostname || m().id}
                        </Text>
                      </View>
                      <Text class="text-[12px] text-muted-foreground shrink-0">
                        {m().online ? machineActivity(m()) : m().starting ? "启动中" : "离线"}
                      </Text>
                      <Icon name="chevron-right" size={13} tone="muted" />
                    </Button>
                  )}
                >
                  <View class="p-4 gap-3">
                    <View class="flex-row items-center justify-between gap-2 pb-2 border-b-[0.5px] border-hairline">
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <StatusDot tone={m().online ? "running" : m().starting ? "waiting" : "neutral"} size={7} />
                        <Text class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                          {deviceName(m())}
                        </Text>
                      </View>
                      <Text class="text-[11px] text-muted-foreground shrink-0">
                        {m().online ? machineActivity(m()) : m().starting ? "启动中" : "离线"}
                      </Text>
                    </View>
                    <View class="gap-0.5">
                      <PopoverDetailRow label="主机名" value={m().hostname ?? m().id} mono />
                      <PopoverDetailRow label="CLI 版本" value={m().latestCliVersion ?? "—"} mono />
                      <If when={Boolean(specLine())}>
                        <PopoverDetailRow label="硬件配置" value={specLine()} />
                      </If>
                      <If when={Boolean(m().syncHealth)}>
                        <PopoverDetailRow
                          label="同步状态"
                          value={`${m().syncHealth?.syncedSkillsCount} 技能 · ${m().syncHealth?.syncedMcpCount} MCP`}
                        />
                      </If>
                    </View>
                    <If when={installed().length > 0}>
                      <View class="gap-1">
                        <Text class="text-[12px] font-medium text-muted-foreground">运行环境</Text>
                        <Each of={installed()} key={(r) => r.runtime}>
                          {(r) => (
                            <View class="h-8 flex-row items-center gap-2.5 border-b-[0.5px] border-hairline/70 last:border-b-0">
                              <ProviderIcon provider={r().runtime} size={14} />
                              <Text class="flex-1 text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                                {providerName(r().runtime)}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground font-mono">{r().version ?? ""}</Text>
                              <Text class="w-14 text-right text-[11px] text-muted-foreground">
                                {r().authState === "logged_in"
                                  ? "已登录"
                                  : r().authState === "logged_out"
                                    ? "未登录"
                                    : r().authState === "unsupported"
                                      ? "无需登录"
                                      : "未知"}
                              </Text>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={accounts().length > 0}>
                      <View class="gap-1">
                        <Text class="text-[12px] font-medium text-muted-foreground">托管账号</Text>
                        <Each of={accounts()} key={(a) => `${a.vendor}:${a.account.id}`}>
                          {(a) => (
                            <View class="h-8 flex-row items-center gap-2.5 border-b-[0.5px] border-hairline/70 last:border-b-0">
                              <ProviderIcon provider={a().vendor} size={14} />
                              <Text class="flex-1 text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                                {a().account.identity ?? a().account.id}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground">{a().account.plan ?? ""}</Text>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>
                </NativePopover>
              );
            }}
          </Each>
        </SettingsGroup>
      </If>
    </View>
  );
}

async function confirmThen(title: string, description: string, action: string, run: () => Promise<unknown>) {
  const answer = await AlertDialog.show({
    title,
    description,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "confirm", label: action, role: "destructive" },
    ],
  });
  if (answer.action === "confirm") await run();
}

const IM_STATUS_LABELS: Record<string, string> = {
  ready: "已连接",
  connecting: "正在连接",
  degraded: "连接不稳定",
  expired: "登录已过期",
  error: "连接出错",
};
const imStatusLabel = (status: string) => IM_STATUS_LABELS[status] ?? status;

function ImSection() {
  const entry = () => settingsCache().im;
  const managedKey = signal("");
  const connections = () => {
    const arr = (entry()?.data as { connections?: unknown[] } | undefined)?.connections ?? [];
    return arr.map((item, i) => {
      const r = item as Record<string, unknown>;
      return {
        id: String(r.id ?? i),
        platform: String(r.platform ?? "im"),
        label: String(r.accountLabel ?? r.platform ?? "IM"),
        status: String(r.status ?? "pending"),
      };
    });
  };
  const channels = (): ImChannelRow[] => dedupeImChannels(connections());
  const requests = () =>
    ((entry()?.data as { requests?: Record<string, unknown>[] } | undefined)?.requests ?? [])
      .filter((r) => r.status === "pending")
      .map((r) => ({ id: String(r.id), name: String(r.senderName ?? r.senderId ?? ""), platform: String(r.platform ?? "") }));

  return (
    <View class="gap-4">
      <If when={Boolean(entry()?.error)}>
        <SettingsGroup>
          <SettingsRow label="读取失败" description={entry()?.error ?? ""}>
            <MacButton size="sm" label="重试" onPress={() => void loadSettingsSection("im")} />
          </SettingsRow>
        </SettingsGroup>
      </If>

      <If when={requests().length > 0}>
        <SettingsGroup title="想和 Coordinator 说话的人">
          <Each of={requests()} key={(r) => r.id}>
            {(r) => (
              <SettingsRow label={r().name} description={`来自${r().platform === "wechat" ? "微信" : "Slack"}`}>
                <View class="flex-row gap-2">
                  <MacButton size="sm" label="拒绝" onPress={() => void answerImRequest(r().id, "reject")} />
                  <MacButton testID={`im-approve-${r().id}`} size="sm" label="允许" onPress={() => void answerImRequest(r().id, "approve")} />
                </View>
              </SettingsRow>
            )}
          </Each>
        </SettingsGroup>
      </If>

      <SettingsGroup title="聊天通道">
        <Each of={channels()} key={(ch) => ch.key}>
          {(ch) => {
            const isOpen = () => managedKey() === ch().key;
            return (
              <View class="min-h-[58px] flex-row items-center gap-3 py-2.5 border-b-[0.5px] border-hairline last:border-b-0">
                <AppBrandTile slug={ch().slug} name={ch().name} size={32} />
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-[13px] font-medium text-foreground">{ch().name}</Text>
                    <If when={ch().connected}>
                      <StatusDot tone={ch().statusTone} size={6} />
                      <Text class="text-[11px] text-muted-foreground">{ch().statusLabel}</Text>
                    </If>
                  </View>
                  <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {ch().accountLabel}
                  </Text>
                </View>
                <If when={!ch().connected}>
                  <MacButton
                    testID={`im-connect-${ch().key}`}
                    size="sm"
                    label="连接"
                    onPress={() => (ch().key === "wechat" ? void openWechatLogin() : slackFormOpen.set(true))}
                  />
                </If>
                <If when={ch().connected}>
                  <NativePopover
                    testID={`im-detail-${ch().key}`}
                    open={isOpen()}
                    onOpenChange={(next) => {
                      if (next) managedKey.set(ch().key);
                      else if (managedKey() === ch().key) managedKey.set("");
                    }}
                    zoom={1}
                    width={320}
                    estimatedHeight={150}
                    placement="bottom"
                    align="end"
                    offset={6}
                    trigger={({ measure, toggle }) => (
                      <View class="relative">
                        {measure}
                        <MacButton size="sm" label="管理" onPress={toggle} />
                      </View>
                    )}
                  >
                    <View class="p-4 gap-2.5">
                      <View class="flex-row items-center gap-2 pb-2 border-b-[0.5px] border-hairline">
                        <AppBrandTile slug={ch().slug} name={ch().name} size={26} />
                        <Text class="text-[13px] font-semibold text-foreground">{ch().name}</Text>
                      </View>
                      <Each of={ch().rawConnections} key={(c) => c.id}>
                        {(c) => (
                          <View class="flex-row items-center gap-2">
                            <View class="min-w-0 flex-1">
                              <Text class="text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                                {c().label}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground">{imStatusLabel(c().status)}</Text>
                            </View>
                            <If when={c().status !== "ready"}>
                              <MacButton size="sm" label="重新连接" onPress={() => void retryIm(c().id)} />
                            </If>
                            <MacButton
                              testID={`im-remove-${c().id}`}
                              size="sm"
                              label="断开"
                              onPress={() => {
                                managedKey.set("");
                                void confirmThen(`断开 ${c().label}？`, "断开后不再收发这个账号的消息。", "断开", () => removeIm(c().id));
                              }}
                            />
                          </View>
                        )}
                      </Each>
                      <MacButton
                        size="sm"
                        label="再加一个账号"
                        onPress={() => {
                          managedKey.set("");
                          if (ch().key === "wechat") void openWechatLogin();
                          else slackFormOpen.set(true);
                        }}
                      />
                    </View>
                  </NativePopover>
                </If>
              </View>
            );
          }}
        </Each>
      </SettingsGroup>
    </View>
  );
}

function RemoteSection() {
  const showWebSessions = signal(false);
  const entry = () => settingsCache().remote;
  const routes = () => {
    const raw = (entry()?.data as { routes?: Record<string, unknown> } | undefined)?.routes;
    if (!raw || typeof raw !== "object") return [];
    const list: { label: string; url: string }[] = [];
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v.startsWith("http")) list.push({ label: k, url: v });
      else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === "string" && item.startsWith("http")) list.push({ label: k, url: item });
          else if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
            const obj = item as { label?: string; kind?: string; url: string };
            list.push({ label: obj.label ?? obj.kind ?? k, url: obj.url });
          }
        }
      }
    }
    if (list.length === 0 && hostConfig()?.url) list.push({ label: "当前服务端", url: hostConfig()!.url });
    return list;
  };

  const presented = () => {
    const raw = (entry()?.data as { devices?: unknown } | undefined)?.devices;
    const devs = Array.isArray(raw) ? raw : ((raw as { devices?: unknown[] } | undefined)?.devices ?? []);
    const records = devs.map((item, i) => {
      const r = item as Record<string, unknown>;
      return {
        id: String(r.id ?? i),
        name: String(r.name ?? ""),
        lastSeenAt: typeof r.lastSeenAt === "number" ? r.lastSeenAt : null,
        current: r.current === true,
      };
    });
    return presentDesktopDevices(records, Date.now());
  };

  return (
    <View class="gap-4">
      <If when={Boolean(entry()?.error)}>
        <SettingsGroup>
          <SettingsRow label="读取失败" description={entry()?.error ?? ""}>
            <MacButton size="sm" label="重试" onPress={() => void loadSettingsSection("remote")} />
          </SettingsRow>
        </SettingsGroup>
      </If>

      <SettingsGroup title="访问地址">
        <If when={routes().length === 0}>
          <SettingsRow label="暂未检测到远程地址" description="连接局域网或开启 Tailscale 后自动显示" />
        </If>
        <Each of={routes()} key={(r) => `${r.label}:${r.url}`}>
          {(r) => (
            <SettingsRow label={r().url} description={r().label}>
              <CopyButton testID={`copy-route-${r().label}`} text={() => r().url} label="复制地址" copiedLabel="已复制地址" />
            </SettingsRow>
          )}
        </Each>
      </SettingsGroup>

      <SettingsGroup title={`已配对设备 · ${presented().devices.length}`}>
        <If when={entry()?.loading && presented().devices.length === 0}>
          <SkeletonRows label="正在读取设备" count={2} />
        </If>
        <If when={!entry()?.loading && presented().devices.length === 0}>
          <SettingsRow label="暂无其他设备" description="点右上角的加号，添加另一台 Mac 或手机" />
        </If>
        <Each of={presented().devices} key={(d) => d.name}>
          {(d) => (
            <View class="min-h-[48px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0">
              <Icon name={d().icon} size={16} tone={d().current ? "fg" : "muted"} />
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
                  {d().name}
                </Text>
                <Text class="text-[12px] text-muted-foreground">
                  {d().lastSeenAt ? `最近连接 ${formatRelativeAge(d().lastSeenAt)}` : "从未连接"}
                </Text>
              </View>
              <Text class="text-[12px] text-muted-foreground">
                {d().current ? "当前设备" : d().activeRecently ? "近期活跃" : "闲置"}
              </Text>
              <If when={!d().current}>
                <RowMenuButton
                  testID={`device-menu-${d().ids[0]}`}
                  accessibilityLabel={`${d().name} 的更多操作`}
                  onPress={() =>
                    openNativeMenu([
                      {
                        label: "移除设备…",
                        onSelect: () =>
                          void confirmThen(
                            `移除 ${d().name}？`,
                            d().pairings > 1
                              ? `它有 ${d().pairings} 次配对，会一起移除，之后要重新配对才能连接。`
                              : "这台设备要重新配对才能再连接。",
                            "移除",
                            () => removeDevice(d().ids),
                          ),
                      },
                    ])
                  }
                />
              </If>
            </View>
          )}
        </Each>
      </SettingsGroup>

      <If when={presented().webSessions.length > 0}>
        <View class="gap-1.5">
          <Button
            onPress={() => showWebSessions.update((v) => !v)}
            class="flex-row items-center gap-1.5 px-1.5 py-0.5 self-start"
          >
            <Icon name={showWebSessions() ? "chevron-down" : "chevron-right"} size={12} tone="muted" />
            <Text class="text-[12px] text-muted-foreground">
              其他网页会话 · {presented().webSessions.length}
            </Text>
          </Button>
          <If when={showWebSessions()}>
            <SettingsGroup>
              <Each of={presented().webSessions} key={(d) => d.name}>
                {(d) => (
                  <SettingsRow
                    label={d().name}
                    description={d().lastSeenAt ? `最近连接 ${formatRelativeAge(d().lastSeenAt)}` : "从未连接"}
                  >
                    <Text class="text-[12px] text-muted-foreground">
                      {d().activeRecently ? "近期活跃" : "闲置"}
                    </Text>
                  </SettingsRow>
                )}
              </Each>
            </SettingsGroup>
          </If>
        </View>
      </If>
    </View>
  );
}

function SecretsSection() {
  const inspectedId = signal("");
  const entry = () => settingsCache().secrets;
  const rows = () => {
    const data = entry()?.data;
    const arr = Array.isArray(data) ? data : ((data as { secrets?: unknown[] } | undefined)?.secrets ?? []);
    const q = settingsQuery().trim().toLowerCase();
    return arr
      .map((item, i) => {
        const r = item as Record<string, unknown>;
        return {
          id: String(r.id ?? i),
          name: String(r.name ?? "SECRET"),
          delivery: String(r.delivery ?? "env"),
          kind: String(r.kind ?? "secret"),
        };
      })
      .filter((r) => !q || `${r.name} ${r.delivery} ${r.kind}`.toLowerCase().includes(q));
  };

  return (
    <View class="gap-4">
      <SettingsGroup>
        <View class="h-8 border-b-[0.5px] border-hairline flex-row items-center">
          <Text class="flex-1 text-[11px] font-medium text-muted-foreground">名称</Text>
          <Text class="w-24 text-[11px] font-medium text-muted-foreground">使用方式</Text>
          <Text class="w-24 text-right text-[11px] font-medium text-muted-foreground">类型</Text>
          <View class="w-5" />
        </View>
        <If when={entry()?.loading && rows().length === 0}>
          <SkeletonRows label="正在读取密钥" icon={false} />
        </If>
        <If when={Boolean(entry()?.error)}>
          <View class="py-4 flex-row items-center justify-between">
            <Text class="text-[13px] text-status-error">读取失败：{entry()?.error}</Text>
            <MacButton size="sm" label="重试" onPress={() => void loadSettingsSection("secrets")} />
          </View>
        </If>
        <If when={!entry()?.loading && !entry()?.error && rows().length === 0}>
          <View class="py-10 items-center gap-1.5">
            <Icon name="key" size={18} tone="muted" />
            <Text class="text-[13px] text-foreground">暂无密钥</Text>
            <Text class="text-[12px] text-muted-foreground">仅保存于服务端加密存储，客户端不回显明文</Text>
          </View>
        </If>
        <Each of={rows()} key={(r) => r.id}>
          {(r) => {
            const isOpen = () => inspectedId() === r().id;
            return (
              <NativePopover
                testID={`secret-detail-${r().id}`}
                open={isOpen()}
                onOpenChange={(next) => {
                  if (next) inspectedId.set(r().id);
                  else if (inspectedId() === r().id) inspectedId.set("");
                }}
                zoom={1}
                width={340}
                estimatedHeight={170}
                placement="bottom"
                align="end"
                offset={6}
                trigger={({ measure, toggle }) => (
                  <Button
                    testID={`secret-row-${r().id}`}
                    onPress={toggle}
                    class="relative h-11 flex-row items-center border-b-[0.5px] border-hairline last:border-b-0 hover:bg-foreground/[0.045]"
                  >
                    {measure}
                    <Text class="flex-1 text-[13px] font-mono text-foreground" style={{ numberOfLines: 1 }}>
                      {r().name}
                    </Text>
                    <Text class="w-24 text-[12px] text-muted-foreground">
                      {formatSecretDelivery(r().delivery)}
                    </Text>
                    <Text class="w-24 text-right text-[12px] text-muted-foreground">
                      {formatSecretKind(r().kind)}
                    </Text>
                    <View class="w-5 items-end">
                      <Icon name="chevron-right" size={13} tone="muted" />
                    </View>
                  </Button>
                )}
              >
                <View class="p-4 gap-2.5">
                  <View class="gap-0.5 pb-2 border-b-[0.5px] border-hairline">
                    <Text class="text-[13px] font-semibold font-mono text-foreground">{r().name}</Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {formatSecretDelivery(r().delivery)} · {formatSecretKind(r().kind)}
                    </Text>
                  </View>
                  <View class="gap-0.5">
                    <PopoverDetailRow label="delivery" value={r().delivery} mono />
                    <PopoverDetailRow label="kind" value={r().kind} mono />
                    <PopoverDetailRow label="id" value={r().id} mono />
                  </View>
                  <View class="flex-row justify-end gap-2">
                    <MacButton
                      testID="secret-delete"
                      size="sm"
                      label="删除…"
                      onPress={() => {
                        inspectedId.set("");
                        void confirmThen(`删除 ${r().name}？`, "用到它的任务会读不到这个值。", "删除", () => removeSecret(r().id));
                      }}
                    />
                    <MacButton
                      testID="secret-change"
                      size="sm"
                      label="更换值…"
                      onPress={() => {
                        inspectedId.set("");
                        secretBeingChanged.set({ id: r().id, name: r().name });
                      }}
                    />
                  </View>
                </View>
              </NativePopover>
            );
          }}
        </Each>
      </SettingsGroup>
    </View>
  );
}

const SEARCH_HINT: Partial<Record<SettingsSectionId, string>> = {
  apps: "搜索应用",
  automations: "搜索自动化",
  skills: "搜索技能",
  models: "搜索模型或服务商",
  secrets: "搜索密钥名称",
};

function PageActions(props: { section: SettingsSectionId }) {
  const hint = () => SEARCH_HINT[props.section];
  return (
    <View class="flex-row items-center gap-1.5">
      <If when={hint()}>
        {(text) => (
          <HeaderSearch
            testID={`${props.section}-search`}
            value={settingsQuery()}
            placeholder={text()}
            onChange={(v) => settingsQuery.set(v)}
          />
        )}
      </If>
      <If when={props.section === "apps"}>
        <AppsPageActions />
      </If>
      <If when={props.section === "automations"}>
        <GlassCircleButton testID="automation-new" icon="plus" accessibilityLabel="新建自动化" onPress={() => newAutomation()} />
      </If>
      <If when={props.section === "secrets"}>
        <GlassCircleButton testID="secret-new" icon="plus" accessibilityLabel="新增密钥" onPress={() => secretFormOpen.set(true)} />
      </If>
      <If when={props.section === "remote"}>
        <GlassCircleButton testID="pairing-new" icon="plus" accessibilityLabel="添加设备" onPress={() => void createPairingCode()} />
      </If>
      <If when={props.section === "skills"}>
        <GlassCircleButton testID="skill-import" icon="plus" accessibilityLabel="导入技能" onPress={() => importSkillOpen.set(true)} />
      </If>
    </View>
  );
}

export function SettingsWindow() {
  let scroll: ScrollRef | undefined;
  const history = signal<SettingsSectionId[]>(["general"]);
  const histIdx = signal(0);

  const activeId = () => (settingsSection() === "account" ? "usage" : settingsSection());
  const currentTitle = () => ALL_NAV_ITEMS.find((s) => s.id === activeId())?.label ?? "设置";
  const userName = () => {
    const u = bootstrapData()?.user;
    return u?.displayName ?? u?.name ?? "Cairn";
  };

  const resetPage = () => {
    settingsQuery.set("");
    appsCategory.set("all");
  };

  const navigateTo = (raw: SettingsSectionId) => {
    const id: SettingsSectionId = raw === "account" ? "usage" : raw;
    if (activeId() !== id) resetPage();
    if (activeId() !== id) {
      const next = history().slice(0, histIdx() + 1);
      next.push(id);
      history.set(next);
      histIdx.set(next.length - 1);
    }
    settingsSection.set(id);
    loadDataForSection(id);
    scroll?.scrollTo({ y: 0, animated: false });
  };

  const goBack = () => {
    const i = histIdx();
    if (i <= 0) return;
    const prev = history()[i - 1]!;
    histIdx.set(i - 1);
    resetPage();
    settingsSection.set(prev);
    loadDataForSection(prev);
    scroll?.scrollTo({ y: 0, animated: false });
  };

  const goForward = () => {
    const i = histIdx();
    const list = history();
    if (i >= list.length - 1) return;
    const next = list[i + 1]!;
    histIdx.set(i + 1);
    resetPage();
    settingsSection.set(next);
    loadDataForSection(next);
    scroll?.scrollTo({ y: 0, animated: false });
  };

  return (
    <Window
      id="settings"
      open={settingsOpen()}
      onOpenChange={(e) => settingsOpen.set(e.open)}
      onClosePress={() => settingsOpen.set(false)}
      title="Cairn 设置"
      defaultSize={{ width: 960, height: 720 }}
      minSize={{ width: 680, height: 460 }}
      backdrop="sidebar"
      titleBar={{ style: "hidden", height: 52, controlsOffset: { x: 19, y: 19 } }}
    >
      <TooltipZoom.Provider value={() => 1}>
        <View testID="settings-window" class="flex-1 flex-row bg-background">
          <View
            macos={{
              backdrop: {
                material: "sidebar",
                blending: "behindWindow",
                state: "followsWindowActiveState",
              },
            }}
            class="w-[212px] bg-sidebar-tint border-r-[0.5px] border-sidebar-border shrink-0"
          >
            <TitleBar class="h-[52px] w-full" />
            <Scroll class="flex-1" contentClass="px-2.5 pb-4 gap-3.5">
              <Button
                onPressDown={() => navigateTo("general")}
                onPress={() => navigateTo("general")}
                style={{ borderCurve: "continuous" }}
                class="flex-row items-center gap-2.5 rounded-[10px] px-2 py-2 hover:bg-foreground/[0.04]"
              >
                <View class="h-8 w-8 rounded-full bg-background border-[0.5px] border-hairline items-center justify-center shrink-0">
                  <Text class="text-[13px] font-semibold text-foreground">{userInitial(userName())}</Text>
                </View>
                <View class="flex-1 min-w-0">
                  <Text class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                    {userName()}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {hostConfig()?.source === "local-config" ? "本机配对" : "Cairn 账号"}
                  </Text>
                </View>
              </Button>

              <Each of={NAV_GROUPS} key={(g) => g.title}>
                {(group) => (
                  <View class="gap-0.5">
                    <Text class="px-2.5 pb-1 text-[11px] font-semibold text-muted-foreground">
                      {group().title}
                    </Text>
                    <Each of={group().items} key={(s) => s.id}>
                      {(sec) => {
                        const active = () => activeId() === sec().id;
                        return (
                          <Button
                            testID={`settings-nav-${sec().id}`}
                            onPressDown={() => navigateTo(sec().id)}
                            onPress={() => navigateTo(sec().id)}
                            style={{ borderCurve: "continuous" }}
                            class={`h-8 flex-row items-center gap-2.5 rounded-[9px] px-2 ${
                              active() ? "bg-foreground/[0.09]" : "hover:bg-foreground/[0.04]"
                            }`}
                          >
                            <SettingsIconBadge icon={sec().icon} tone={sec().tone} size={22} />
                            <Text
                              class={`text-[13px] ${
                                active() ? "font-semibold text-foreground" : "text-sidebar-foreground"
                              }`}
                            >
                              {sec().label}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
            </Scroll>
          </View>

          <View class="flex-1 min-w-0 bg-background">
            <TitleBar class="h-[52px] w-full">
              <View class="flex-1 flex-row items-center gap-3 pl-2.5 pr-2">
                <NavHistoryPill
                  canBack={histIdx() > 0}
                  canForward={histIdx() < history().length - 1}
                  onBack={goBack}
                  onForward={goForward}
                />
                <Text class="min-w-0 flex-1 text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {currentTitle()}
                </Text>
                <Each of={[activeId()]} key={(id) => id}>
                  {(id) => <PageActions section={id()} />}
                </Each>
              </View>
            </TitleBar>
            <Scroll
              ref={(ref) => {
                scroll = ref;
              }}
              fadingEdgeLength={{ start: 14, end: 0 }}
              class="flex-1"
              contentClass="px-6 pb-8 pt-2 gap-4 max-w-[820px] w-full"
            >
              <If when={activeId() === "general"}>
                <GeneralSection />
              </If>
              <If when={activeId() === "usage"}>
                <UsageSection />
              </If>
              <If when={activeId() === "models"}>
                <ModelsSection scrollToRoute={() => scroll?.scrollTo({ y: 0, animated: true })} />
              </If>
              <If when={activeId() === "machines"}>
                <MachinesSection />
              </If>
              <If when={activeId() === "automations"}>
                <AutomationsSection />
              </If>
              <If when={activeId() === "skills"}>
                <SkillsSection />
              </If>
              <If when={activeId() === "apps"}>
                <AppsSection />
              </If>
              <If when={activeId() === "im"}>
                <ImSection />
              </If>
              <If when={activeId() === "remote"}>
                <RemoteSection />
              </If>
              <If when={activeId() === "secrets"}>
                <SecretsSection />
              </If>
            </Scroll>
          </View>
        </View>
        <ConnectSheets />
        <ToastBanner />
      </TooltipZoom.Provider>
    </Window>
  );
}
