import { writeFile } from "fs/promises";
import {
  type ScrollRef,
  type WebViewRef,
  Clipboard,
  computed,
  effect,
  Scroll,
  signal,
  Text,
  View,
  WebView,
} from "nsh";
import { Button, Input, TitleBar } from "nsh/base";
import { pickSavePath, Window } from "nsh/desktop";
import type { CairnSkill, ModelCatalogItem, SettingsSectionId } from "../api/types";
import { COLOR_SCHEMES } from "../lib/color-schemes";
import { deviceName, formatCompactTokens, formatRelativeAge, machineActivity, providerName } from "../lib/format";
import {
  buildMcpDirectory,
  CATEGORY_LABELS,
  INLINE_CATEGORIES,
  MORE_CATEGORIES,
} from "../lib/mcp-directory";
import { presentDesktopDevices } from "../lib/paired-devices";
import {
  dedupeImChannels,
  formatConnectorTransport,
  formatSecretDelivery,
  formatSecretKind,
  groupSkillsBySource,
  type ImChannelRow,
} from "../lib/settings-presenters";
import {
  filterDaysByRange,
  formatUsageCostSummary,
  localDay,
  USAGE_WEEKS,
  type UsageCell,
  type UsageRange,
  usageGrid,
  usageSummary,
} from "../lib/usage-model";
import {
  buildShareCardPayload,
  buildUsageShareCardHtml,
  dataUrlToPngBytes,
  parseShareCardPngMessage,
} from "../lib/usage-share-card";
import {
  appZoom,
  appearanceMode,
  applyAppearance,
  applyColorScheme,
  bootstrapData,
  catalogLabel,
  checkAppUpdate,
  colorSchemeId,
  composioToolkits,
  connectAndBootstrap,
  conversationUsage,
  dailyUsage,
  dailyUsageError,
  dailyUsageLoading,
  getAppVersionInfo,
  hostConfig,
  loadDailyUsage,
  loadSettingsSection,
  modelCatalog,
  openOnboarding,
  saveCoordinator,
  selectedModelChoice,
  selectedModelLabel,
  settingsCache,
  settingsOpen,
  settingsSection,
  showToast,
  signOutHost,
  stepZoom,
  testTeamProvider,
} from "../store/app-store";
import { AppBrandTile, Icon, machineIconName, ModelMark, SourceMark } from "../ui/icons";
import { TooltipZoom } from "../ui/native-tooltip";
import {
  MacButton,
  NativePopover,
  NavHistoryPill,
  PopoverDetailRow,
  PopoverPrimaryPill,
  SegmentedControl,
  type SettingsBadgeTone,
  SettingsGroup,
  SettingsHeroCard,
  SettingsIconBadge,
  SettingsRow,
  StatusDot,
} from "../ui/primitives";
import { HEATMAP_BG_CLASSES } from "../ui/surface-tokens";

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
      { id: "skills", label: "技能", icon: "terminal", tone: "purple" },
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
  } else if (id === "apps" || id === "secrets" || id === "remote" || id === "im") {
    void loadSettingsSection(id);
  }
}

function userInitial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || "C";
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
      <SettingsHeroCard
        icon="settings"
        tone="slate"
        title="通用"
        description="管理服务器连接、外观主题、配色方案与界面缩放。"
      />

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
        <SettingsRow label="主题" description="控制浅色、深色或跟随 macOS 系统外观。">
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

function formatUsd(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n <= 0) return "";
  return `$${n >= 100 ? Math.round(n) : n.toFixed(2)}`;
}

function pctLabel(share: number): string {
  if (share <= 0) return "0%";
  if (share < 0.005) return "<1%";
  return `${Math.round(share * 100)}%`;
}

function UsageSection() {
  const range = signal<UsageRange>("year");
  const hoveredCell = signal<UsageCell | null>(null);
  const selectedDate = signal<string | null>(null);
  const shareOpen = signal(false);
  const shareTheme = signal<"dark" | "light">("dark");
  const hideProjects = signal(true);
  const initialShareHtml = signal("");
  const pngDataUrl = signal<string | null>(null);
  const savingPng = signal(false);
  let shareWebView: WebViewRef | undefined;

  const today = () => localDay();
  const rawDays = () => dailyUsage()?.days ?? [];
  const filteredDays = () => filterDaysByRange(rawDays(), today(), range());
  const shownWeeks = () => (range() === "30d" ? 5 : range() === "90d" ? 13 : USAGE_WEEKS);
  const grid = () => usageGrid(rawDays(), today(), shownWeeks());
  const knownProjects = () => [
    ...(dailyUsage()?.projects ?? []),
    ...(bootstrapData()?.projects ?? []).map((p) => ({ id: p.id, name: p.name })),
  ];
  const summary = () =>
    usageSummary(filteredDays(), {
      models: dailyUsage()?.models,
      projects: knownProjects(),
      today: today(),
    });
  const costInfo = () => formatUsageCostSummary(summary());
  const activeDay = () => {
    const sel = selectedDate();
    if (!sel) return null;
    for (const w of grid().weeks) {
      for (const c of w) if (c.date === sel) return c;
    }
    return null;
  };
  const focusCell = () => hoveredCell() ?? activeDay();
  const rangeLabel = () => (range() === "30d" ? "近 30 天" : range() === "90d" ? "近 90 天" : "过去一年");
  const cellSize = () => (shownWeeks() >= 50 ? 9.5 : shownWeeks() >= 13 ? 13 : 16);
  const cellGap = () => (shownWeeks() >= 50 ? 2 : 3);
  const dailyAvg = () =>
    summary().usedDays > 0 ? Math.round(summary().total / summary().usedDays) : 0;
  const totalCostNote = () => {
    const info = costInfo();
    const coordPct = summary().total > 0 ? pctLabel(summary().coordinator / summary().total) : "0%";
    if (info.display && !info.isPartial) return `标价 ${info.display} · 主对话 ${coordPct}`;
    if (info.display && info.isPartial) return `部分标价 ${info.display} · 主对话 ${coordPct}`;
    if (info.isPartial) return `仅部分有标价 · 主对话 ${coordPct}`;
    return `主对话 ${coordPct}`;
  };
  const readoutText = () => {
    const c = focusCell();
    if (!c) {
      const monthPrefix = today().slice(0, 7);
      const monthDays = rawDays().filter((d) => d.date.startsWith(monthPrefix));
      const mTotal = monthDays.reduce((a, d) => a + (d.coordinator ?? 0) + (d.tasks ?? 0), 0);
      const mCoord = monthDays.reduce((a, d) => a + (d.coordinator ?? 0), 0);
      const mTask = monthDays.reduce((a, d) => a + (d.tasks ?? 0), 0);
      return `本月 · ${formatCompactTokens(mTotal)} token · 主对话 ${formatCompactTokens(mCoord)} · 任务 ${formatCompactTokens(mTask)}`;
    }
    if (!c.day || c.total === 0) return `${c.date} · 没有用量`;
    const costStr = formatUsd(c.day.cost ?? null);
    return [
      c.date,
      `${formatCompactTokens(c.total)} token`,
      `主对话 ${formatCompactTokens(c.day.coordinator)}`,
      `任务 ${formatCompactTokens(c.day.tasks)}`,
      costStr ? `约 ${costStr}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };

  const tokenMixParts = () => [
    { label: "输入", value: summary().input, cls: HEATMAP_BG_CLASSES[4] },
    { label: "输出", value: summary().output, cls: HEATMAP_BG_CLASSES[3] },
    { label: "缓存读取", value: summary().cacheRead, cls: HEATMAP_BG_CLASSES[2] },
    { label: "缓存写入", value: summary().cacheWrite, cls: HEATMAP_BG_CLASSES[1] },
  ];

  const topConversations = () => (conversationUsage()?.conversations ?? []).slice(0, 8);
  const maxModelTokens = () => Math.max(1, ...(summary().models.slice(0, 6).map((m) => m.tokens)));
  const maxProviderTokens = () => Math.max(1, ...(summary().providers.slice(0, 5).map((p) => p.tokens)));
  const maxProjectTokens = () => Math.max(1, ...(summary().projects.slice(0, 5).map((p) => p.tokens)));

  const sharePayload = () =>
    buildShareCardPayload(
      {
        days: rawDays(),
        models: dailyUsage()?.models,
        projects: knownProjects(),
      },
      today(),
      {
        theme: shareTheme(),
        hideProjectNames: hideProjects(),
        rangeLabel: "过去一年",
        userName: bootstrapData()?.user?.displayName ?? bootstrapData()?.user?.name ?? undefined,
      },
    );

  const pushShareUpdate = () => {
    if (!shareOpen() || !shareWebView) return;
    shareWebView.postMessage(
      JSON.stringify({
        type: "update-share-card",
        payload: sharePayload(),
      }),
    );
  };

  effect(() => {
    shareTheme();
    hideProjects();
    rawDays();
    if (shareOpen()) {
      pushShareUpdate();
    }
  });

  const openSharePopover = () => {
    if (shareOpen()) {
      shareOpen.set(false);
      return;
    }
    initialShareHtml.set(buildUsageShareCardHtml(sharePayload()));
    pngDataUrl.set(null);
    shareOpen.set(true);
  };

  const copySharePng = async () => {
    const url = pngDataUrl();
    if (!url) {
      showToast("分享图仍在渲染，请稍候");
      return;
    }
    try {
      await Clipboard.writeImage(url);
      showToast("已复制高清分享图到剪贴板");
    } catch (err) {
      showToast(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const saveSharePng = async () => {
    const url = pngDataUrl();
    if (!url) {
      showToast("分享图仍在渲染，请稍候");
      return;
    }
    savingPng.set(true);
    try {
      const target = await pickSavePath({
        fileName: `cairn-usage-${today()}.png`,
        title: "导出用量分享图",
        buttonLabel: "保存 PNG",
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!target) return;
      const bytes = dataUrlToPngBytes(url);
      await writeFile(target, bytes);
      showToast(`已保存 PNG：${target.split("/").pop() ?? target}`);
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      savingPng.set(false);
    }
  };

  return (
    <View testID="settings-usage-section" class="gap-4">
      <SettingsHeroCard
        icon="bar-chart"
        tone="blue"
        title="用量"
        description="追踪过去一年活跃热力图、缓存命中与各模型消耗分布。"
      />

      <View class="flex-row items-center justify-between gap-2">
        <SegmentedControl
          testIDPrefix="usage-range"
          value={range()}
          options={[
            { id: "30d", label: "近 30 天" },
            { id: "90d", label: "近 90 天" },
            { id: "year", label: "过去一年" },
          ]}
          onChange={(id) => {
            range.set(id as UsageRange);
            hoveredCell.set(null);
            selectedDate.set(null);
          }}
        />
        <View class="flex-row items-center gap-2">
          <NativePopover
            testID="usage-share-popover"
            open={shareOpen()}
            onOpenChange={(next) => {
              shareOpen.set(next);
              if (!next) shareWebView = undefined;
            }}
            holdOpen={savingPng()}
            zoom={1}
            width={540}
            estimatedHeight={468}
            placement="bottom"
            align="end"
            offset={8}
            trigger={({ measure }) => (
              <View class="relative">
                {measure}
                <MacButton
                  testID="usage-export-open-btn"
                  size="sm"
                  variant={shareOpen() ? "primary" : "default"}
                  label="导出分享图…"
                  onPress={openSharePopover}
                />
              </View>
            )}
          >
            <View class="p-4 gap-3">
              <View class="flex-row items-center justify-between gap-2">
                <SegmentedControl
                  testIDPrefix="usage-share-theme"
                  value={shareTheme()}
                  options={[
                    { id: "dark", label: "深色" },
                    { id: "light", label: "浅色" },
                  ]}
                  onChange={(id) => {
                    shareTheme.set(id as "dark" | "light");
                  }}
                />
                <Button
                  testID="usage-share-privacy-toggle"
                  onPressDown={() => hideProjects.update((v) => !v)}
                  style={{ borderCurve: "continuous" }}
                  class={`h-7 px-3 rounded-[9px] border-[0.5px] items-center justify-center ${
                    hideProjects()
                      ? "bg-foreground/[0.09] border-foreground/[0.14]"
                      : "bg-transparent border-hairline hover:bg-foreground/[0.04]"
                  }`}
                >
                  <Text class="text-[12px] font-medium text-foreground">
                    {hideProjects() ? "星号打码已开启" : "星号打码"}
                  </Text>
                </Button>
              </View>

              <View
                class="w-full rounded-[12px] overflow-hidden border-[0.5px] border-hairline"
                style={{ height: 336, borderCurve: "continuous" }}
              >
                <WebView
                  testID="usage-share-webview"
                  ref={(r) => {
                    shareWebView = r;
                  }}
                  html={initialShareHtml()}
                  allowNavigation={[]}
                  incognito
                  onLoad={() => pushShareUpdate()}
                  onMessage={(e) => {
                    const url = parseShareCardPngMessage(e.data);
                    if (url) pngDataUrl.set(url);
                  }}
                  class="flex-1"
                />
              </View>

              <View class="flex-row items-center gap-2">
                <Button
                  testID="usage-export-copy-png"
                  disabled={!pngDataUrl()}
                  onPress={() => void copySharePng()}
                  class={`h-9 rounded-full px-4 border-[0.5px] border-button-border bg-button shadow-sm items-center justify-center shrink-0 ${
                    !pngDataUrl() ? "opacity-45" : "active:bg-button-active"
                  }`}
                >
                  <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    复制图片
                  </Text>
                </Button>
                <View class="flex-1">
                  <PopoverPrimaryPill
                    testID="usage-export-save-png"
                    icon="download"
                    label={savingPng() ? "保存中…" : "保存 PNG…"}
                    disabled={!pngDataUrl() || savingPng()}
                    onPress={() => void saveSharePng()}
                  />
                </View>
              </View>
            </View>
          </NativePopover>
          <MacButton size="sm" label="刷新" onPress={() => void loadDailyUsage()} />
        </View>
      </View>

      <View
        testID="usage-heatmap-card"
        class="rounded-[16px] border-[0.5px] border-hairline bg-card overflow-hidden"
        style={{ borderCurve: "continuous" }}
      >
        <View class="p-4 gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-[13px] font-medium text-foreground">活跃热力图</Text>
              <Text testID="usage-readout" class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {readoutText()}
              </Text>
            </View>
            <View class="flex-row items-center gap-1 shrink-0">
              <Text class="text-[11px] text-muted-foreground pr-0.5">少</Text>
              <Each of={HEATMAP_BG_CLASSES} key={(cls) => cls}>
                {(cls) => (
                  <View
                    class={`rounded-[2.5px] ${cls()}`}
                    style={{ width: 9.5, height: 9.5 }}
                  />
                )}
              </Each>
              <Text class="text-[11px] text-muted-foreground pl-0.5">多</Text>
            </View>
          </View>

          <If when={dailyUsageLoading() && rawDays().length === 0}>
            <Text class="py-10 text-center text-[13px] text-muted-foreground">正在读取用量…</Text>
          </If>
          <If when={Boolean(dailyUsageError())}>
            <Text class="py-6 text-[13px] text-status-error">读取失败：{dailyUsageError()}</Text>
          </If>
          <If when={!dailyUsageError() && (rawDays().length > 0 || !dailyUsageLoading())}>
            <Scroll horizontal contentClass="pb-0.5">
              <View testID="usage-heatmap-grid" class="flex-row gap-1.5">
                <View class="pt-[15px]" style={{ gap: cellGap() }}>
                  <Each of={["一", "", "三", "", "五", "", ""]} key={(l, i) => `${i}:${l}`}>
                    {(label) => (
                      <View
                        class="items-end justify-center pr-0.5"
                        style={{ height: cellSize(), width: 16 }}
                      >
                        <Text class="text-[11px] text-muted-foreground">{label()}</Text>
                      </View>
                    )}
                  </Each>
                </View>
                <View class="gap-1">
                  <View
                    class="relative"
                    style={{
                      height: 14,
                      width: grid().weeks.length * (cellSize() + cellGap()),
                    }}
                  >
                    <Each of={grid().monthStarts} key={(_, i) => String(i)}>
                      {(m, idx) => (
                        <If when={m() !== null}>
                          <Text
                            class="text-[11px] text-muted-foreground"
                            style={{
                              position: "absolute",
                              left: idx() * (cellSize() + cellGap()),
                              top: 0,
                              width: 32,
                              numberOfLines: 1,
                            }}
                          >
                            {m()}月
                          </Text>
                        </If>
                      )}
                    </Each>
                  </View>
                  <View class="flex-row" style={{ gap: cellGap() }}>
                    <Each of={grid().weeks} key={(w, i) => w[0]?.date ?? String(i)}>
                      {(week) => (
                        <View style={{ gap: cellGap() }}>
                          <Each of={week()} key={(c) => c.date}>
                            {(c) => (
                              <Button
                                disabled={c().future}
                                accessibilityLabel={`${c().date} ${formatCompactTokens(c().total)}`}
                                onMouseEnter={() => {
                                  if (!c().future) hoveredCell.set(c());
                                }}
                                onMouseLeave={() => hoveredCell.set(null)}
                                onPressDown={() => {
                                  if (c().future) return;
                                  selectedDate.set(selectedDate() === c().date ? null : c().date);
                                }}
                                class={`${
                                  c().future ? "bg-transparent" : HEATMAP_BG_CLASSES[c().level]
                                } ${
                                  selectedDate() === c().date ? "border border-foreground" : ""
                                }`}
                                style={{
                                  width: cellSize(),
                                  height: cellSize(),
                                  borderRadius: 2.5,
                                }}
                              />
                            )}
                          </Each>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </View>
            </Scroll>
          </If>
        </View>

        <View class="flex-row border-t-[0.5px] border-hairline">
          <View class="flex-1 p-3.5 gap-1 border-r-[0.5px] border-hairline">
            <Text class="text-[12px] text-muted-foreground">{rangeLabel()}总用量</Text>
            <Text class="text-[22px] font-semibold text-foreground leading-[26px]">
              {formatCompactTokens(summary().total)}
            </Text>
            <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {totalCostNote()}
            </Text>
          </View>
          <View class="flex-1 p-3.5 gap-1 border-r-[0.5px] border-hairline">
            <Text class="text-[12px] text-muted-foreground">活跃天数</Text>
            <Text class="text-[22px] font-semibold text-foreground leading-[26px]">
              {summary().usedDays} 天
            </Text>
            <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              最长连续 {summary().longestStreak} 天
            </Text>
          </View>
          <View class="flex-1 p-3.5 gap-1 border-r-[0.5px] border-hairline">
            <Text class="text-[12px] text-muted-foreground">活跃日均</Text>
            <Text class="text-[22px] font-semibold text-foreground leading-[26px]">
              {formatCompactTokens(dailyAvg())}
            </Text>
            <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              共运行 {summary().tasksRun} 个任务
            </Text>
          </View>
          <View class="flex-1 p-3.5 gap-1">
            <Text class="text-[12px] text-muted-foreground">缓存命中率</Text>
            <Text class="text-[22px] font-semibold text-foreground leading-[26px]">
              {summary().cacheHit === null ? "0%" : pctLabel(summary().cacheHit!)}
            </Text>
            <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              读取 {formatCompactTokens(summary().cacheRead)}
            </Text>
          </View>
        </View>

        <View class="border-t-[0.5px] border-hairline px-4 py-3 gap-2">
          <View class="h-1.5 flex-row gap-[1px] rounded-full overflow-hidden bg-heat-0">
            <Each of={tokenMixParts()} key={(p) => p.label}>
              {(p) => (
                <If when={p().value > 0}>
                  <View class={p().cls} style={{ flexGrow: p().value }} />
                </If>
              )}
            </Each>
          </View>
          <View class="flex-row flex-wrap gap-x-4 gap-y-1">
            <Each of={tokenMixParts()} key={(p) => p.label}>
              {(p) => (
                <View class="flex-row items-center gap-1.5">
                  <View class={`h-2 w-2 rounded-[2px] ${p().cls}`} />
                  <Text class="text-[12px] text-muted-foreground">{p().label}</Text>
                  <Text class="text-[12px] font-medium text-foreground">{formatCompactTokens(p().value)}</Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>

      <View class="flex-row gap-3">
        <View
          testID="usage-rank-projects"
          class="flex-1 rounded-[16px] border-[0.5px] border-hairline bg-card p-4 gap-2.5"
          style={{ borderCurve: "continuous" }}
        >
          <Text class="text-[13px] font-medium text-foreground">按项目</Text>
          <If when={summary().projects.length === 0}>
            <Text class="py-3 text-[12px] text-muted-foreground">暂无项目用量记录</Text>
          </If>
          <Each of={summary().projects.slice(0, 5)} key={(p) => p.id}>
            {(p) => (
              <View class="gap-1">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-[12px] text-foreground flex-1" style={{ numberOfLines: 1 }}>
                    {p().name}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">{formatCompactTokens(p().tokens)}</Text>
                </View>
                <View class="h-1 rounded-full bg-heat-0 overflow-hidden">
                  <View
                    class="h-1 rounded-full bg-heat-3"
                    style={{ width: `${Math.max(4, Math.round((p().tokens / maxProjectTokens()) * 100))}%` }}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>

        <View
          testID="usage-rank-providers"
          class="flex-1 rounded-[16px] border-[0.5px] border-hairline bg-card p-4 gap-2.5"
          style={{ borderCurve: "continuous" }}
        >
          <Text class="text-[13px] font-medium text-foreground">按服务商</Text>
          <If when={summary().providers.length === 0}>
            <Text class="py-3 text-[12px] text-muted-foreground">暂无服务商用量记录</Text>
          </If>
          <Each of={summary().providers.slice(0, 5)} key={(p) => p.provider}>
            {(p) => (
              <View class="gap-1">
                <View class="flex-row items-center gap-2">
                  <SourceMark provider={p().provider} size={13} />
                  <Text class="text-[12px] text-foreground flex-1" style={{ numberOfLines: 1 }}>
                    {p().label}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground">{formatCompactTokens(p().tokens)}</Text>
                </View>
                <View class="h-1 rounded-full bg-heat-0 overflow-hidden">
                  <View
                    class="h-1 rounded-full bg-heat-3"
                    style={{ width: `${Math.max(4, Math.round((p().tokens / maxProviderTokens()) * 100))}%` }}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </View>

      <View
        testID="usage-rank-models"
        class="rounded-[16px] border-[0.5px] border-hairline bg-card p-4 gap-2.5"
        style={{ borderCurve: "continuous" }}
      >
        <Text class="text-[13px] font-medium text-foreground">按模型</Text>
        <If when={summary().models.length === 0}>
          <Text class="py-3 text-[12px] text-muted-foreground">暂无模型用量记录</Text>
        </If>
        <Each of={summary().models.slice(0, 6)} key={(m) => m.key}>
          {(m) => (
            <View class="gap-1">
              <View class="flex-row items-center gap-2">
                <ModelMark provider={m().provider} modelId={m().key} size={14} />
                <Text class="text-[12px] text-foreground flex-1" style={{ numberOfLines: 1 }}>
                  {m().name}
                </Text>
                <Text class="text-[11px] text-muted-foreground">{providerName(m().provider)}</Text>
                <Text class="w-14 text-right text-[12px] text-foreground">{formatCompactTokens(m().tokens)}</Text>
              </View>
              <View class="h-1 rounded-full bg-heat-0 overflow-hidden">
                <View
                  class="h-1 rounded-full bg-heat-2"
                  style={{ width: `${Math.max(4, Math.round((m().tokens / maxModelTokens()) * 100))}%` }}
                />
              </View>
            </View>
          )}
        </Each>
      </View>

      <If when={topConversations().length > 0}>
        <View
          testID="usage-rank-conversations"
          class="rounded-[16px] border-[0.5px] border-hairline bg-card px-4 py-2.5 overflow-hidden"
          style={{ borderCurve: "continuous" }}
        >
          <Text class="py-1.5 text-[13px] font-medium text-foreground">高频会话</Text>
          <Each of={topConversations()} key={(c) => c.id}>
            {(c) => (
              <View class="min-h-[40px] flex-row items-center gap-2.5 py-1.5 border-t-[0.5px] border-hairline">
                <Text class="flex-1 text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                  {c().title || "未命名会话"}
                </Text>
                <Text class="text-[11px] text-muted-foreground rounded-[6px] bg-foreground/[0.05] px-1.5 py-0.5">
                  {c().kind === "coordinator" ? "主对话" : "任务"}
                </Text>
                <If when={c().cost !== null && c().cost! > 0}>
                  <Text class="w-12 text-right text-[11px] text-muted-foreground">{formatUsd(c().cost)}</Text>
                </If>
                <Text class="w-14 text-right text-[12px] font-medium text-foreground">
                  {formatCompactTokens(c().tokens)}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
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
  const query = signal("");
  const selectedKey = signal("");
  const showUnavailable = signal(false);
  const filter = () => query().trim().toLowerCase();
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
    query.set("");
    error.set("");
  };
  const begin = () => {
    version.set(rule()?.updatedAt);
    draft.set({ provider: provider(), modelId: modelId(), level: level() });
    query.set("");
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
      <SettingsHeroCard
        icon="sparkles"
        tone="indigo"
        title="模型"
        description="先确认当前使用的默认模型与会话路由，在下方按服务商浏览切换。"
      />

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
              model={selectedModelChoice()?.modelId ?? ""}
              provider={selectedModelChoice()?.provider ?? ""}
            />
            <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
              {selectedModelLabel()}
            </Text>
          </View>
        </If>
      </SettingsGroup>

      <View
        class="rounded-[16px] border-[0.5px] border-hairline bg-card overflow-hidden"
        style={{ borderCurve: "continuous" }}
      >
        <View class="p-3 border-b-[0.5px] border-hairline">
          <View
            class="h-8 flex-row items-center gap-2 rounded-[9px] bg-foreground/[0.05] px-2.5"
            style={{ borderCurve: "continuous" }}
          >
            <Icon name="search" size={14} tone="muted" />
            <Input
              testID="catalog-search"
              value={query()}
              onChange={(e) => query.set(e.value)}
              placeholder="搜索模型或服务商…"
              class="flex-1 h-7 text-[13px] text-foreground"
            />
            <If when={Boolean(query())}>
              <Button testID="catalog-clear" accessibilityLabel="清除搜索" onPress={() => query.set("")}>
                <Icon name="close" size={13} tone="muted" />
              </Button>
            </If>
          </View>
        </View>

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
      <SettingsHeroCard
        icon="monitor"
        tone="teal"
        title="执行机"
        description={`${list().filter((m) => m.online).length}/${list().length} 台在线，点击设备查看运行环境与托管账号。`}
        trailing={<MacButton size="sm" label="刷新" onPress={() => void connectAndBootstrap()} />}
      />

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
                      class="relative flex-row items-center gap-3 py-3 border-b-[0.5px] border-hairline last:border-b-0 hover:bg-foreground/[0.02]"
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

function SkillsSection() {
  const query = signal("");
  const inspectedId = signal("");
  const allSkills = () => bootstrapData()?.skills ?? [];
  const filteredSkills = () => {
    const q = query().trim().toLowerCase();
    return allSkills().filter(
      (s) =>
        !q ||
        (s.name ?? s.slug ?? "").toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q),
    );
  };
  const skillGroups = () => groupSkillsBySource(filteredSkills());
  const skillKey = (s: CairnSkill) => s.id ?? s.slug ?? s.name ?? "";

  return (
    <View class="gap-4">
      <SettingsHeroCard
        icon="terminal"
        tone="purple"
        title="技能"
        description={`共 ${allSkills().length} 个技能，按来源自动分组，点击查看完整说明。`}
      />

      <View
        class="h-8 flex-row items-center gap-2 rounded-[9px] bg-foreground/[0.05] px-2.5"
        style={{ borderCurve: "continuous" }}
      >
        <Icon name="search" size={14} tone="muted" />
        <Input
          value={query()}
          onChange={(e) => query.set(e.value)}
          placeholder="搜索已安装技能…"
          class="flex-1 h-7 text-[13px] text-foreground"
        />
      </View>

      <If when={filteredSkills().length === 0}>
        <SettingsGroup>
          <Text class="py-8 text-center text-[13px] text-muted-foreground">没有匹配的技能</Text>
        </SettingsGroup>
      </If>

      <Each of={skillGroups()} key={(g) => g.key}>
        {(g) => (
          <SettingsGroup title={`${g().title} · ${g().items.length}`}>
            <Each of={g().items} key={(s) => skillKey(s)}>
              {(s) => {
                const sid = () => skillKey(s());
                const isOpen = () => inspectedId() === sid();
                return (
                  <NativePopover
                    testID={`skill-detail-${sid()}`}
                    open={isOpen()}
                    onOpenChange={(next) => {
                      if (next) inspectedId.set(sid());
                      else if (inspectedId() === sid()) inspectedId.set("");
                    }}
                    zoom={1}
                    width={360}
                    estimatedHeight={170}
                    placement="bottom"
                    align="end"
                    offset={6}
                    trigger={({ measure, toggle }) => (
                      <Button
                        testID={`skill-row-${sid()}`}
                        onPress={toggle}
                        class="relative flex-row items-center gap-3 py-2.5 border-b-[0.5px] border-hairline last:border-b-0 hover:bg-foreground/[0.02]"
                      >
                        {measure}
                        <Icon name="terminal" size={15} tone="muted" />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-[13px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
                            {s().name ?? s().slug}
                          </Text>
                          <If when={Boolean(s().description)}>
                            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                              {s().description}
                            </Text>
                          </If>
                        </View>
                        <Icon name="chevron-right" size={13} tone="muted" />
                      </Button>
                    )}
                  >
                    <View class="p-4 gap-3">
                      <View class="gap-0.5 pb-2 border-b-[0.5px] border-hairline">
                        <Text class="text-[13px] font-semibold text-foreground">
                          {s().name ?? s().slug}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground">{g().title}</Text>
                      </View>
                      <Text class="text-[12px] text-foreground leading-[18px]">
                        {s().description || "暂无技能描述"}
                      </Text>
                      <If when={Boolean(s().slug)}>
                        <PopoverDetailRow label="标识" value={s().slug!} mono />
                      </If>
                    </View>
                  </NativePopover>
                );
              }}
            </Each>
          </SettingsGroup>
        )}
      </Each>

      <SettingsGroup title="全局指令">
        <SettingsRow label="AGENTS.md" description="所有主对话与任务会话默认继承">
          <MacButton
            size="sm"
            label="编辑"
            onPress={() => showToast("写操作将在定稿后第二波接入")}
          />
        </SettingsRow>
      </SettingsGroup>
    </View>
  );
}

function AppsSection() {
  const PAGE_SIZE = 40;
  const query = signal("");
  const category = signal<(typeof INLINE_CATEGORIES)[number] | (typeof MORE_CATEGORIES)[number]>("all");
  const moreCatsOpen = signal(false);
  const inspectedAppId = signal("");
  const visibleCount = signal(PAGE_SIZE);
  const entry = () => settingsCache().apps;

  const connected = () => {
    const data = entry()?.data;
    if (!data) return [];
    const arr = Array.isArray(data) ? data : ((data as { connectors?: unknown[] }).connectors ?? []);
    return arr.map((item, i) => {
      const r = item as Record<string, unknown>;
      return {
        id: String(r.id ?? i),
        catalogId: typeof r.catalogId === "string" ? r.catalogId : undefined,
        slug: String(r.slug ?? r.label ?? r.name ?? "mcp").toLowerCase(),
        title: String(r.label ?? r.slug ?? r.name ?? "MCP"),
        subtitle: String(r.url ?? r.command ?? ""),
        transport: String(r.transport ?? "mcp"),
      };
    });
  };

  const filteredConnected = () => {
    const q = query().trim().toLowerCase();
    return connected().filter((c) => !q || `${c.title} ${c.subtitle}`.toLowerCase().includes(q));
  };

  const catalogAll = () =>
    buildMcpDirectory(connected(), {
      query: query(),
      category: category(),
      composio: composioToolkits(),
    });
  const visibleCatalog = () => catalogAll().slice(0, visibleCount());
  const resetPaging = () => visibleCount.set(PAGE_SIZE);

  return (
    <View testID="settings-apps-section" class="gap-4">
      <SettingsHeroCard
        icon="plug"
        tone="blue"
        title="应用"
        description="管理已连接的工具与服务，或浏览 2,175+ 可连接目录。"
      />

      <View
        class="h-8 flex-row items-center gap-2 rounded-[9px] bg-foreground/[0.05] px-2.5"
        style={{ borderCurve: "continuous" }}
      >
        <Icon name="search" size={14} tone="muted" />
        <Input
          testID="apps-catalog-search"
          value={query()}
          onChange={(e) => {
            query.set(e.value);
            resetPaging();
          }}
          placeholder="搜索 2,175+ 应用与连接器…"
          class="flex-1 h-7 text-[13px] text-foreground"
        />
      </View>

      <View class="flex-row flex-wrap items-center gap-1.5">
        <Each of={INLINE_CATEGORIES} key={(c) => c}>
          {(c) => (
            <Button
              onPressDown={() => {
                category.set(c());
                resetPaging();
              }}
              style={{ borderCurve: "continuous" }}
              class={`h-7 px-2.5 rounded-full items-center justify-center ${
                category() === c() ? "bg-foreground/[0.09]" : "hover:bg-foreground/[0.04]"
              }`}
            >
              <Text class={`text-[12px] ${category() === c() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                {CATEGORY_LABELS[c()]}
              </Text>
            </Button>
          )}
        </Each>
        <NativePopover
          testID="apps-more-cats-popover"
          open={moreCatsOpen()}
          onOpenChange={(next) => moreCatsOpen.set(next)}
          zoom={1}
          width={280}
          estimatedHeight={180}
          placement="bottom"
          align="start"
          offset={6}
          trigger={({ measure, toggle }) => (
            <Button
              onPressDown={toggle}
              style={{ borderCurve: "continuous" }}
              class="relative h-7 px-2.5 rounded-full flex-row items-center gap-1 hover:bg-foreground/[0.04]"
            >
              {measure}
              <Text class="text-[12px] text-muted-foreground">更多分类</Text>
              <Icon name="chevron-down" size={12} tone="muted" />
            </Button>
          )}
        >
          <View class="p-3 flex-row flex-wrap gap-1.5">
            <Each of={MORE_CATEGORIES} key={(c) => c}>
              {(c) => (
                <Button
                  onPressDown={() => {
                    category.set(c());
                    resetPaging();
                    moreCatsOpen.set(false);
                  }}
                  style={{ borderCurve: "continuous" }}
                  class={`h-7 px-2.5 rounded-full items-center justify-center ${
                    category() === c() ? "bg-foreground/[0.09]" : "hover:bg-foreground/[0.04]"
                  }`}
                >
                  <Text class={`text-[12px] ${category() === c() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                    {CATEGORY_LABELS[c()]}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </NativePopover>
      </View>

      <If when={Boolean(entry()?.error)}>
        <SettingsGroup>
          <SettingsRow label="读取失败" description={entry()?.error ?? ""}>
            <MacButton size="sm" label="重试" onPress={() => void loadSettingsSection("apps")} />
          </SettingsRow>
        </SettingsGroup>
      </If>

      <If when={category() === "all"}>
        <SettingsGroup title={`已连接 · ${filteredConnected().length}`}>
          <If when={entry()?.loading && connected().length === 0}>
            <Text class="py-6 text-[13px] text-muted-foreground">正在读取已连接应用…</Text>
          </If>
          <If when={!entry()?.loading && filteredConnected().length === 0}>
            <Text class="py-6 text-[13px] text-muted-foreground">暂无已连接应用</Text>
          </If>
          <Each of={filteredConnected()} key={(c) => c.id}>
            {(c) => {
              const isOpen = () => inspectedAppId() === c().id;
              return (
                <NativePopover
                  testID={`app-detail-${c().id}`}
                  open={isOpen()}
                  onOpenChange={(next) => {
                    if (next) inspectedAppId.set(c().id);
                    else if (inspectedAppId() === c().id) inspectedAppId.set("");
                  }}
                  zoom={1}
                  width={340}
                  estimatedHeight={160}
                  placement="bottom"
                  align="end"
                  offset={6}
                  trigger={({ measure, toggle }) => (
                    <Button
                      testID={`app-row-${c().id}`}
                      onPress={toggle}
                      class="relative min-h-[50px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0 hover:bg-foreground/[0.02]"
                    >
                      {measure}
                      <AppBrandTile slug={c().slug} name={c().title} size={30} />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-[13px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
                          {c().title}
                        </Text>
                        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {formatConnectorTransport(c().transport)}
                        </Text>
                      </View>
                      <Icon name="chevron-right" size={13} tone="muted" />
                    </Button>
                  )}
                >
                  <View class="p-4 gap-2.5">
                    <View class="flex-row items-center gap-2.5 pb-2 border-b-[0.5px] border-hairline">
                      <AppBrandTile slug={c().slug} name={c().title} size={28} />
                      <View class="flex-1 min-w-0">
                        <Text class="text-[13px] font-semibold text-foreground">{c().title}</Text>
                        <Text class="text-[11px] text-muted-foreground">
                          {formatConnectorTransport(c().transport)}
                        </Text>
                      </View>
                    </View>
                    <View class="gap-0.5">
                      <PopoverDetailRow label="传输协议" value={c().transport} mono />
                      <If when={Boolean(c().subtitle)}>
                        <PopoverDetailRow label="入口地址" value={c().subtitle} mono />
                      </If>
                      <PopoverDetailRow label="连接 ID" value={c().id} mono />
                    </View>
                  </View>
                </NativePopover>
              );
            }}
          </Each>
        </SettingsGroup>
      </If>

      <View class="gap-1.5">
        <Text testID="apps-catalog-count" class="px-1.5 text-[12px] font-medium text-muted-foreground">
          可连接目录 · {catalogAll().length}
        </Text>
        <SettingsGroup>
          <If when={catalogAll().length === 0}>
            <Text class="py-6 text-[13px] text-muted-foreground">没有匹配的可连接应用</Text>
          </If>
          <Each of={visibleCatalog()} key={(item) => `${item.source}:${item.id}`}>
            {(item) => (
              <View class="min-h-[52px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0">
                <AppBrandTile
                  slug={item().id}
                  name={item().name}
                  logoUrl={item().logoUrl}
                  size={30}
                />
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[13px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
                    {item().name}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {item().description || item().categories.map((c) => CATEGORY_LABELS[c]).join(" · ")}
                  </Text>
                </View>
                <MacButton
                  size="sm"
                  label="连接"
                  onPress={() => showToast(`${item().name} 接入表单将在第二波接线`)}
                />
              </View>
            )}
          </Each>
        </SettingsGroup>
        <If when={catalogAll().length > visibleCount()}>
          <MacButton
            testID="apps-load-more-btn"
            size="sm"
            label={`加载更多（已显示 ${visibleCatalog().length} / ${catalogAll().length}）`}
            onPress={() => visibleCount.update((n) => n + PAGE_SIZE)}
            class="self-start"
          />
        </If>
      </View>
    </View>
  );
}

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

  return (
    <View class="gap-4">
      <SettingsHeroCard
        icon="message"
        tone="green"
        title="聊天应用"
        description="绑定 Slack 或微信后，可直接在聊天应用里向 Cairn 下达任务并接收回复。"
      />

      <If when={Boolean(entry()?.error)}>
        <SettingsGroup>
          <SettingsRow label="读取失败" description={entry()?.error ?? ""}>
            <MacButton size="sm" label="重试" onPress={() => void loadSettingsSection("im")} />
          </SettingsRow>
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
                    size="sm"
                    label="连接"
                    onPress={() =>
                      showToast(
                        ch().key === "wechat"
                          ? "微信扫码登录将在第二波接线"
                          : `${ch().name} 配置表单将在第二波接线`,
                      )
                    }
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
                          <PopoverDetailRow
                            label={c().label}
                            value={c().status === "ready" ? "已连接" : c().status}
                          />
                        )}
                      </Each>
                      <PopoverPrimaryPill
                        label="配置将在第二波接线"
                        disabled
                        onPress={() => managedKey.set("")}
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
      <SettingsHeroCard
        icon="globe"
        tone="amber"
        title="远程访问"
        description="查看局域网或 Tailscale 访问地址，管理已配对桌面设备。"
      />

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
              <MacButton
                size="sm"
                label="复制"
                onPress={() => {
                  void Clipboard.writeText(r().url);
                  showToast("已复制地址");
                }}
              />
            </SettingsRow>
          )}
        </Each>
      </SettingsGroup>

      <SettingsGroup title={`已配对设备 · ${presented().devices.length}`}>
        <If when={entry()?.loading && presented().devices.length === 0}>
          <SettingsRow label="正在读取设备…" />
        </If>
        <If when={!entry()?.loading && presented().devices.length === 0}>
          <SettingsRow label="暂无其他设备" description="生成配对码即可绑定新的 Mac">
            <MacButton size="sm" label="生成配对码" onPress={() => showToast("配对码创建将在第二波接线")} />
          </SettingsRow>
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
  const query = signal("");
  const inspectedId = signal("");
  const entry = () => settingsCache().secrets;
  const rows = () => {
    const data = entry()?.data;
    const arr = Array.isArray(data) ? data : ((data as { secrets?: unknown[] } | undefined)?.secrets ?? []);
    const q = query().trim().toLowerCase();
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
      <SettingsHeroCard
        icon="key"
        tone="rose"
        title="密钥"
        description="仅保存于服务端加密存储，客户端不回显明文；点击条目查看技术参数。"
      />

      <View class="flex-row items-center gap-2.5">
        <View
          class="flex-1 h-8 flex-row items-center gap-2 rounded-[9px] bg-foreground/[0.05] px-2.5"
          style={{ borderCurve: "continuous" }}
        >
          <Icon name="search" size={14} tone="muted" />
          <Input
            value={query()}
            onChange={(e) => query.set(e.value)}
            placeholder="搜索密钥名称…"
            class="flex-1 h-7 text-[13px] text-foreground"
          />
        </View>
        <MacButton
          size="sm"
          label="新增密钥"
          onPress={() => showToast("密钥新增/编辑表单将在第二波接线")}
        />
      </View>

      <SettingsGroup>
        <View class="h-8 border-b-[0.5px] border-hairline flex-row items-center">
          <Text class="flex-1 text-[11px] font-medium text-muted-foreground">名称</Text>
          <Text class="w-24 text-[11px] font-medium text-muted-foreground">使用方式</Text>
          <Text class="w-24 text-right text-[11px] font-medium text-muted-foreground">类型</Text>
          <View class="w-5" />
        </View>
        <If when={entry()?.loading && rows().length === 0}>
          <Text class="py-8 text-center text-[13px] text-muted-foreground">正在读取密钥…</Text>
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
                    class="relative h-11 flex-row items-center border-b-[0.5px] border-hairline last:border-b-0 hover:bg-foreground/[0.02]"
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
                </View>
              </NativePopover>
            );
          }}
        </Each>
      </SettingsGroup>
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

  const navigateTo = (raw: SettingsSectionId) => {
    const id: SettingsSectionId = raw === "account" ? "usage" : raw;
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
      titleBar={{ style: "hidden", height: 44, controlsOffset: { x: 14, y: 14 } }}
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
            <TitleBar class="h-11 w-full" />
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
            <TitleBar class="h-12 w-full">
              <View class="flex-1 flex-row items-center gap-3 px-6">
                <NavHistoryPill
                  canBack={histIdx() > 0}
                  canForward={histIdx() < history().length - 1}
                  onBack={goBack}
                  onForward={goForward}
                />
                <Text class="text-[16px] font-semibold text-foreground">{currentTitle()}</Text>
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
      </TooltipZoom.Provider>
    </Window>
  );
}
