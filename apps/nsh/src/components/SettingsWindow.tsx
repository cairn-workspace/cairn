import { type ScrollRef, platform, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { Window } from "nsh/desktop";
import type { HostContent } from "../api/auth-and-machines";
import { canUseThisComputer, type LocalAwakeMode } from "../api/this-computer";
import { openCairnDocs } from "../lib/docs-links";
import { keepAwakeActive, keepAwakeError, keepAwakeMode, setKeepAwakeMode } from "../lib/keep-awake";
import type { SettingsSectionId } from "../api/types";
import { COLOR_SCHEMES } from "../lib/color-schemes";
import { shortcutText } from "../ui/key-cap";
import { THEME_PREVIEW_LOOKS, THEME_PREVIEW_SHADOW, TRAFFIC_LIGHT_DOTS } from "../ui/surface-tokens";
import { deviceName, formatRelativeAge } from "../lib/format";
import { presentDesktopDevices } from "../lib/paired-devices";
import {
  dedupeImChannels,
  formatSecretDelivery,
  formatSecretKind,
  type ImChannelRow,
} from "../lib/settings-presenters";
import { formatUpdatePercent } from "../lib/app-update";
import {
  appReleaseChannel,
  appUpdatePhase,
  appUpdateProgress,
  appUpdateSnapshot,
  appZoom,
  appsCategory,
  awakeModeLabel,
  backgroundNotifications,
  appearanceMode,
  applyAppearance,
  applyColorScheme,
  bootstrapData,
  cancelAppUpdate,
  checkAppUpdate,
  relaunchIntoUpdate,
  clearUnlockCredentials,
  colorSchemeId,
  connectionError,
  getAppVersionInfo,
  hostConfig,
  hostTrayState,
  leaveOccupiedServer,
  loadUnlockStatus,
  localHostBridgeActive,
  localRunnerError,
  localRunnerManaged,
  moveToServer,
  occupiedServer,
  pairingBusy,
  removeSavedHost,
  replaceOccupiedServer,
  runnerStateLabel,
  saveUnlockCredentials,
  savedHosts,
  useOccupiedServer,
  selfMachineId,
  setRunsTasksHere,
  type SignIn,
  signInTo,
  switchingHostId,
  switchToSavedHost,
  toggleLocalRunner,
  togglingLocalRunner,
  unlockBusy,
  unlockError,
  unlockStatus,
  loadDailyUsage,
  loadSchedules,
  loadServerAccounts,
  loadSettingsSection,
  refreshBootstrapQuiet,
  notificationPermission,
  openNotificationSettings,
  setBackgroundNotifications,
  settingsQuery,
  openOnboarding,
  isDevelopmentBuild,
  settingsCache,
  settingsOpen,
  settingsSection,
  shortcutsOpen,
  traceLocale,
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
} from "../store/app-store";
import { FoldChevron } from "../ui/fold-chevron";
import { AppBrandTile, DeviceMark, Icon, UpdateProgressRing } from "../ui/icons";
import { AccountFace } from "../ui/account-face";
import { SearchField } from "../ui/search-field";
import { CopyButton } from "../ui/copy-button";
import { InlineError } from "../ui/feedback";
import { SkeletonRows, Spinner } from "../ui/loading";
import { NativePressButton } from "../ui/floating-primitives";
import { TooltipZoom } from "../ui/native-tooltip";
import {
  LocalBadge,
  GlassCircleButton,
  MacButton,
  NativePopover,
  NavHistoryPill,
  PopoverDetailRow,
  PopUpButton,
  SettingsGroup,
  SettingsIconBadge,
  SettingsPressRow,
  SettingsRow,
  StatusDot,
} from "../ui/primitives";
import type { BadgeGlyph } from "../ui/badge-glyphs";
import { SHEET_INPUT } from "../ui/fields";
import { FormSheet, HeaderSearch, RowMenuButton, SheetRow, ToggleSwitch, SheetButton, SheetCard, SheetChoice, SheetFooter } from "../ui/settings-parts";
import { desktopWindowTitleBar, TopBar, TopBarScroll } from "../ui/top-bar";
import { SignInForm } from "./SignInForm";
import { AccountLoginSheet } from "./AccountLoginSheet";
import { CreateProjectSheet } from "./CreateProjectSheet";
import { MachinesPageActions, MachinesSection } from "./MachinesSection";
import { ProjectsSection } from "./ProjectsSection";
import { ModelsSection } from "./ModelsSection";
import { ShortcutsSheet } from "./ShortcutsSheet";
import { AppsPageActions, AppsSection } from "./AppsSection";
import { GitPageActions, GitSection } from "./GitSection";
import { AutomationsSection, newAutomationMenu } from "./AutomationsSection";
import { importSkillOpen, SkillsSection } from "./SkillsSection";
import { ConnectSheets } from "./ConnectSheets";
import { worktreesOpen } from "../store/git-settings";
import { loadWebSearch } from "../store/web-search";
import { ToastBanner } from "./ToastBanner";
import { UsageSection } from "./UsageSection";
import { VoiceSection } from "./VoiceSection";
import { WebSearchSection } from "./WebSearchSection";
import { FILL } from "../ui/surface-tokens";
import { phrase } from "../lib/phrase";

type NavItem = { id: SettingsSectionId; label: string; icon: BadgeGlyph };

const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: "常规",
    items: [
      { id: "general", label: "通用", icon: "settings" },
      { id: "projects", label: "项目", icon: "folder" },
      { id: "usage", label: "用量", icon: "bar-chart" },
    ],
  },
  {
    title: "AI 与执行",
    items: [
      { id: "models", label: "模型与账号", icon: "models" },
      { id: "machines", label: "设备", icon: "monitor" },
      { id: "voice", label: "语音输入", icon: "microphone" },
      { id: "automations", label: "自动化", icon: "clock" },
      { id: "skills", label: "技能", icon: "layers" },
    ],
  },
  {
    title: "集成与安全",
    items: [
      { id: "git", label: "Git", icon: "git-branch" },
      { id: "apps", label: "应用", icon: "plug" },
      { id: "web-search", label: "联网搜索", icon: "search" },
      { id: "im", label: "聊天应用", icon: "message" },
      { id: "remote", label: "远程访问", icon: "globe" },
      { id: "secrets", label: "密钥", icon: "key" },
    ],
  },
];

const ALL_NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

function loadDataForSection(id: SettingsSectionId) {
  if (id === "usage" || id === "account") {
    void loadDailyUsage();
  } else if (id === "automations") {
    void loadSchedules();
  } else if (id === "models") {
    void loadServerAccounts();
    void refreshBootstrapQuiet();
  } else if (id === "git") {
    void refreshBootstrapQuiet();
  } else if (id === "web-search") {
    void loadWebSearch();
  } else if (id === "apps" || id === "secrets" || id === "remote" || id === "im") {
    void loadSettingsSection(id);
  }
}

function ThemePicture(props: { look: keyof typeof THEME_PREVIEW_LOOKS; half?: boolean }) {
  const look = () => THEME_PREVIEW_LOOKS[props.look];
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
        style={{ position: "absolute", left: 12, top: 10, width: 70, height: 46, backgroundColor: look().main, boxShadow: THEME_PREVIEW_SHADOW }}
      >
        <View class="flex-row gap-[2px] p-[4px]" style={{ width: 22, backgroundColor: look().side }}>
          <Each of={TRAFFIC_LIGHT_DOTS}>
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

function OccupiedServer(props: { content: Partial<HostContent>; onDone: () => void; onCancel: () => void }) {
  const found = () =>
    [
      [props.content.projects, "个项目"],
      [props.content.tasks, "个任务"],
      [props.content.messages, "条消息"],
    ]
      .filter(([n]) => Number(n) > 0)
      .map(([n, unit]) => `${n} ${unit}`)
      .join("、");
  const keep = signal<"here" | "server">("here");
  const finish = async () => {
    if (await (keep() === "here" ? replaceOccupiedServer() : useOccupiedServer())) props.onDone();
  };
  return (
    <View testID="occupied-server">
      <Text class="pb-4 text-[13px] leading-[19px] text-muted-foreground">
        {`服务器上${found() ? `有 ${found()}` : "已有设置或技能"}，尚未改动。选择保留哪一份。`}
      </Text>
      <SheetCard>
        <SheetChoice
          testID="occupied-replace"
          label="本机内容"
          hint="服务器原有内容先备份，再替换"
          selected={keep() === "here"}
          disabled={pairingBusy()}
          onPress={() => keep.set("here")}
        />
        <SheetChoice
          testID="occupied-use"
          label="服务器内容"
          hint="本机内容保留，不合并"
          selected={keep() === "server"}
          disabled={pairingBusy()}
          onPress={() => keep.set("server")}
        />
      </SheetCard>
      <If when={connectionError()}>
        {(message) => <Text testID="occupied-error" role="alert" class="pt-3 text-[13px] leading-[19px] text-status-error">{message()}</Text>}
      </If>
      <SheetFooter
        testID="occupied"
        leading={<SheetButton testID="occupied-other" disabled={pairingBusy()} label="更换服务器" onPress={leaveOccupiedServer} />}
        confirm={keep() === "here" ? "备份并替换" : "使用服务器内容"}
        busy={pairingBusy()}
        onConfirm={() => void finish()}
        onCancel={props.onCancel}
      />
    </View>
  );
}

const accountDetail = () => {
  const login = bootstrapData()?.githubLogin;
  return login ? `GitHub · ${login}` : (bootstrapData()?.user?.email ?? null);
};

function GeneralSection() {
  const user = () => bootstrapData()?.user;
  const name = () => user()?.displayName ?? user()?.name ?? "Cairn";
  const serverSheet = signal<"move" | "switch" | null>(null);
  const moving = () => serverSheet() === "move";
  const here = () => hostConfig()?.source === "this-computer";
  const openServerSheet = (move: boolean) => {
    connectionError.set(null);
    serverSheet.set(move ? "move" : "switch");
  };
  const closeServerSheet = () => {
    leaveOccupiedServer();
    serverSheet.set(null);
  };
  const submitServer = async (signIn: SignIn) => {
    const connected = await (moving() ? moveToServer(signIn) : signInTo(signIn));
    if (connected) serverSheet.set(null);
    return connected;
  };
  const changingRunner = signal(false);
  const setRunner = async (on: boolean) => {
    changingRunner.set(true);
    await setRunsTasksHere(on);
    changingRunner.set(false);
  };
  const unlockSheetOpen = signal(false);
  const unlockUserInput = signal("");
  const unlockPasswordInput = signal("");
  if (canUseThisComputer() && platform.os === "macos" && !unlockStatus()) {
    void loadUnlockStatus();
  }
  const closeUnlockSheet = () => {
    unlockSheetOpen.set(false);
    unlockPasswordInput.set("");
  };
  const openUnlockSheet = () => {
    unlockUserInput.set(unlockStatus()?.username ?? unlockStatus()?.defaultUsername ?? "");
    unlockPasswordInput.set("");
    unlockSheetOpen.set(true);
  };
  const submitUnlock = async () => {
    const password = unlockPasswordInput();
    const username = unlockUserInput().trim();
    unlockPasswordInput.set("");
    if (!password) return;
    const saved = await saveUnlockCredentials({ ...(username ? { username } : {}), password });
    if (saved) closeUnlockSheet();
  };
  const isCurrentSavedHost = (entry: { id: string; url: string; source: string }) => {
    const active = hostConfig();
    if (!active) return false;
    if (active.source === "this-computer" || entry.source === "this-computer") {
      return active.source === entry.source;
    }
    return active.id === entry.id || active.url.replace(/\/+$/, "") === entry.url.replace(/\/+$/, "");
  };
  const awakeSummary = () => {
    const mode = keepAwakeMode();
    if (mode === "off") return "按系统设置休眠";
    if (keepAwakeActive()) return "已生效";
    return "执行机运行后生效";
  };
  const unlockSummary = () => {
    const st = unlockStatus();
    if (!st) return "正在读取钥匙串…";
    if (!st.supported) return "仅支持 macOS";
    if (st.enabled) return `已保存到钥匙串${st.username ? `（${st.username}）` : ""}`;
    return "未保存";
  };
  const localRunnerChecked = () => {
    const state = hostTrayState()?.runner;
    return state === "on" || state === "starting";
  };
  const scalePercent = () => `${Math.round(appZoom() * 100)}%`;

  return (
    <View class="gap-5">
      <FormSheet
        testID="macos-unlock-sheet"
        open={unlockSheetOpen()}
        title="保存 macOS 解锁凭据"
        width={400}
        confirm="保存到钥匙串"
        busy={unlockBusy()}
        disabled={unlockPasswordInput().length === 0}
        onConfirm={() => void submitUnlock()}
        onClose={closeUnlockSheet}
      >
        <View class="gap-3">
          <SheetRow label="用户名">
            <Input
              testID="macos-unlock-user-input"
              value={unlockUserInput()}
              onChange={(e) => unlockUserInput.set(e.value)}
              placeholder={unlockStatus()?.defaultUsername ?? "macOS 用户名"}
              class={SHEET_INPUT}
            />
          </SheetRow>
          <SheetRow label="登录密码" hint="只存入本机钥匙串">
            <Input
              testID="macos-unlock-password-input"
              value={unlockPasswordInput()}
              masked
              onChange={(e) => unlockPasswordInput.set(e.value)}
              placeholder="登录密码"
              submitBehavior="submit"
              onSubmit={() => void submitUnlock()}
              class={SHEET_INPUT}
            />
          </SheetRow>
        </View>
      </FormSheet>
      <FormSheet
        testID="server-sheet"
        open={serverSheet() !== null}
        title={occupiedServer() ? "服务器上已有内容" : moving() ? "迁移到服务器" : "切换服务器"}
        icon={<Icon name="server" size={20} tone="fg" />}
        ownFooter
        onClose={closeServerSheet}
      >
        <If when={occupiedServer()}>
          {(target) => <OccupiedServer content={target().content} onDone={closeServerSheet} onCancel={closeServerSheet} />}
        </If>
        <If when={!occupiedServer()}>
        <Text class="pb-4 text-[13px] leading-[19px] text-muted-foreground">
          {moving()
            ? "项目、对话和任务迁移到服务器，任务仍在本机执行，本机内容保留。"
            : "登录后立即切换。"}
        </Text>
        <SignInForm label={moving() ? "迁移" : "连接"} onSubmit={submitServer} onCancel={closeServerSheet} />
        </If>
      </FormSheet>
      <SettingsGroup title="账号与连接">
        <View class="py-3 flex-row items-center gap-3.5">
          <AccountFace name={name()} picture={user()?.avatarUrl} size={40} />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text testID="account-name" class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                {name()}
              </Text>
              <If when={here()}>
                <LocalBadge />
              </If>
              <If when={!here()}>
                <Text class="text-[11px] text-muted-foreground">
                  {hostConfig()?.source === "local-config" ? "本机配对" : "已连接"}
                </Text>
              </If>
            </View>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {accountDetail() ?? (here() ? "连接 GitHub 后显示 GitHub 账号" : (hostConfig()?.url ?? "未连接服务器"))}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={!here()}>
              <MacButton testID="switch-server-btn" label="切换服务器…" onPress={() => openServerSheet(false)} />
            </If>
            <MacButton
              testID="sign-out-host-btn"
             
              label="退出"
              onPress={() => void signOutHost()}
            />
          </View>
        </View>
        <If when={here()}>
          <SettingsRow label="数据位置：本机" description="关机或合盖后任务会停止；迁移到服务器后可持续运行、多端使用">
            <MacButton testID="move-to-server-btn" label="迁移到服务器…" onPress={() => openServerSheet(true)} />
          </SettingsRow>
        </If>
        <If when={canUseThisComputer() && !here() && (hostConfig()?.runsTasksHere || selfMachineId() === null)}>
          <SettingsRow label="本机执行任务" description="Cairn 运行时接收服务器派发的任务">
            <ToggleSwitch
              testID="runs-tasks-here"
              accessibilityLabel="本机执行任务"
              checked={Boolean(hostConfig()?.runsTasksHere)}
              disabled={changingRunner()}
              onChange={(on) => void setRunner(on)}
            />
          </SettingsRow>
        </If>
      </SettingsGroup>

      <If when={savedHosts().length > 1}>
        <SettingsGroup title="已保存的服务器">
          <View testID="saved-hosts-list">
            <Each of={savedHosts()} key={(h) => h.id}>
              {(entry) => {
                const current = () => isCurrentSavedHost(entry());
                return (
                  <View
                    testID={`saved-host-${entry().id}`}
                    class="min-h-[46px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0"
                  >
                    <StatusDot tone={current() ? "running" : "neutral"} size={7} />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                        {entry().name}
                      </Text>
                      <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {entry().source === "this-computer" ? "数据保存在本机" : entry().url}
                      </Text>
                    </View>
                    <If when={current()}>
                      <Text class="text-[12px] text-muted-foreground">当前</Text>
                    </If>
                    <If when={!current()}>
                      <View class="flex-row items-center gap-2 shrink-0">
                        <MacButton
                          testID={`switch-saved-host-${entry().id}`}
                          label="切换"
                          busy={switchingHostId() === entry().id}
                          disabled={switchingHostId() !== null && switchingHostId() !== entry().id}
                          onPress={() => void switchToSavedHost(entry().id)}
                        />
                        <MacButton
                          testID={`remove-saved-host-${entry().id}`}
                          label="移除"
                          disabled={switchingHostId() !== null}
                          onPress={() => void removeSavedHost(entry().id)}
                        />
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </SettingsGroup>
      </If>

      <If when={localHostBridgeActive() || platform.os === "macos"}>
        <SettingsGroup title="本机控制">
          <View testID="local-host-controls">
            <SettingsRow label="防休眠" description={awakeSummary()}>
              <PopUpButton
                testID="awake-mode-picker"
                accessibilityLabel="防休眠模式"
                value={awakeModeLabel(keepAwakeMode())}
                items={() => {
                  const modes: LocalAwakeMode[] = ["off", "when_runner_active", "always"];
                  return modes.map((mode) => ({
                    label: awakeModeLabel(mode),
                    checked: keepAwakeMode() === mode,
                    onSelect: () => void setKeepAwakeMode(mode),
                  }));
                }}
              />
            </SettingsRow>
            <If when={Boolean(keepAwakeError())}>
              <View class="py-2">
                <InlineError testID="awake-error" message={keepAwakeError()!} />
              </View>
            </If>
            <If when={canUseThisComputer() && platform.os === "macos"}>
              <SettingsRow label="自动解锁凭据" description={unlockSummary()}>
                <View class="flex-row items-center gap-2 shrink-0">
                  <MacButton
                    testID="macos-unlock-save-btn"
                    label={unlockStatus()?.enabled ? "更新…" : "保存…"}
                    disabled={unlockBusy()}
                    onPress={openUnlockSheet}
                  />
                  <If when={Boolean(unlockStatus()?.enabled)}>
                    <MacButton
                      testID="macos-unlock-clear-btn"
                      label="清除"
                      busy={unlockBusy()}
                      onPress={() => void clearUnlockCredentials()}
                    />
                  </If>
                </View>
              </SettingsRow>
              <If when={Boolean(unlockError())}>
                <View class="py-2">
                  <InlineError testID="macos-unlock-error" message={unlockError()!} />
                </View>
              </If>
            </If>
            <If when={localRunnerManaged()}>
              <SettingsRow
                label="本机执行机"
                description={`当前状态：${runnerStateLabel(hostTrayState()?.runner)}`}
              >
                <ToggleSwitch
                  testID="local-runner-toggle"
                  accessibilityLabel="开关本机执行机"
                  checked={localRunnerChecked()}
                  disabled={togglingLocalRunner()}
                  onChange={(on) => void toggleLocalRunner(on)}
                />
              </SettingsRow>
              <If when={Boolean(localRunnerError())}>
                <View class="py-2">
                  <InlineError testID="local-runner-error" message={localRunnerError()!} />
                </View>
              </If>
            </If>
          </View>
        </SettingsGroup>
      </If>

      <SettingsGroup title="外观">
        <SettingsRow label="主题">
          <ThemeCards />
        </SettingsRow>
        <SettingsRow label="配色" description="发送按钮、标记和气泡的强调色">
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
        <SettingsRow label="界面缩放" description={shortcutText("⌘+ / ⌘− / ⌘0")}>
          <View class="flex-row items-center gap-1.5">
            <MacButton label="−" onPress={() => stepZoom(-1)} />
            <Text class="w-12 text-center text-[13px] text-foreground">{scalePercent()}</Text>
            <MacButton label="+" onPress={() => stepZoom(1)} />
          </View>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="通知">
        <SettingsRow label="后台通知" description="后台对话完成或等待确认时通知">
          <ToggleSwitch
            testID="background-notifications"
            accessibilityLabel="后台通知"
            checked={backgroundNotifications()}
            onChange={(on) => void setBackgroundNotifications(on)}
          />
        </SettingsRow>
        <If when={backgroundNotifications() && notificationPermission() === "denied"}>
          <SettingsRow label="系统设置里关闭了 Cairn 的通知">
            <MacButton label="打开系统设置" onPress={() => void openNotificationSettings()} />
          </SettingsRow>
        </If>
      </SettingsGroup>

      <SettingsGroup title="应用">
        <GeneralUpdateRow />
        <If when={isDevelopmentBuild()}>
          <SettingsRow label="引导流程" description="模型、工具与权限设置">
            <MacButton testID="reopen-onboarding-btn" label="重新打开" onPress={() => openOnboarding()} />
          </SettingsRow>
        </If>
        <SettingsRow label="使用文档" description="官网完整手册与故障排查">
          <MacButton testID="open-docs-btn" label="打开…" onPress={() => void openCairnDocs(traceLocale())} />
        </SettingsRow>
        <SettingsRow label="键盘快捷键" description={shortcutText("⌘/")}>
          <MacButton testID="open-shortcuts-btn" label="查看…" onPress={() => shortcutsOpen.set(true)} />
        </SettingsRow>
      </SettingsGroup>
    </View>
  );
}

function GeneralUpdateRow() {
  const open = signal(false);
  const state = () => appUpdateSnapshot();
  const phase = () => appUpdatePhase();
  const pct = () => formatUpdatePercent(appUpdateProgress());
  const progressWidth = (): `${number}%` => `${Math.round(Math.max(0, Math.min(1, appUpdateProgress() ?? 0)) * 100)}%`;
  const triggerLabel = () => {
    switch (phase()) {
      case "checking":
        return "检查中…";
      case "downloading":
        return pct() ? `下载中 ${pct()}` : "下载中…";
      case "ready":
        return state().version ? `新版本 ${state().version}` : "有新版本";
      case "installing":
        return "更新中…";
      case "failed":
        return "更新失败";
      case "idle":
        return "检查更新…";
    }
  };
  const statusText = () => {
    switch (phase()) {
      case "checking":
        return "正在检查新版本…";
      case "downloading":
        return pct() ? `正在下载新版本（${pct()}）` : "正在下载新版本…";
      case "ready":
        return "已下载完成，重启后即可使用新版本";
      case "installing":
        return "正在重启并更新 Cairn…";
      case "failed":
        return state().error ? `更新失败：${state().error}` : "检查或下载失败";
      case "idle":
        return "已是最新版本，将在后台自动检查";
    }
  };
  const singleAction = () => {
    switch (phase()) {
      case "checking":
        return { label: "检查中…", primary: false, busy: true, onPress: () => {} };
      case "downloading":
        return { label: "取消下载", primary: false, busy: false, onPress: () => cancelAppUpdate() };
      case "ready":
        return { label: "重启并更新", primary: true, busy: false, onPress: () => void relaunchIntoUpdate() };
      case "installing":
        return { label: "正在重启…", primary: true, busy: true, onPress: () => {} };
      case "failed":
        return { label: "重试", primary: false, busy: false, onPress: () => void checkAppUpdate(true) };
      case "idle":
        return { label: "检查更新", primary: false, busy: false, onPress: () => void checkAppUpdate(true) };
    }
  };
  const currentVersion = () => getAppVersionInfo().version ?? "开发版本";

  return (
    <SettingsRow label="当前版本">
      <View class="flex-row items-center gap-2">
        <Text testID="settings-current-version" class="text-[13px] text-muted-foreground">
          {`${currentVersion()} · ${appReleaseChannel()}`}
        </Text>
        <NativePopover
          testID="settings-update-popover"
          open={open()}
          onOpenChange={(next) => open.set(next)}
          zoom={appZoom()}
          width={264}
          estimatedHeight={phase() === "downloading" ? 132 : 118}
          placement="bottom"
          align="end"
          offset={6}
          trigger={({ measure, toggle, warmAnchor }) => (
            <NativePressButton
              testID="check-update-btn"
              active={open()}
              onHover={warmAnchor}
              onPressDown={toggle}
              class="h-[28px] flex-row items-center gap-1.5 rounded-[7px] bg-foreground/[0.06] px-2.5"
            >
              {measure}
              <If when={phase() === "downloading" && appUpdateProgress() !== null}>
                <UpdateProgressRing progress={appUpdateProgress()!} size={14} />
              </If>
              <If when={phase() === "checking" || phase() === "installing" || (phase() === "downloading" && appUpdateProgress() === null)}>
                <Spinner size={12} />
              </If>
              <If when={phase() === "failed"}>
                <Icon name="x-circle" size={12} tone="error" />
              </If>
              <Text class={`text-[12px] font-medium ${phase() === "failed" ? "text-status-error" : "text-foreground"}`}>
                {triggerLabel()}
              </Text>
            </NativePressButton>
          )}
        >
          <View class="gap-3 p-3.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-[13px] font-semibold text-foreground">
                {state().version ? `Cairn ${state().version}` : `Cairn ${currentVersion()}`}
              </Text>
              <Text class="text-[11px] font-medium text-muted-foreground">{appReleaseChannel()}</Text>
            </View>
            <View class="gap-2">
              <Text class={`text-[12px] leading-4 ${phase() === "failed" ? "text-status-error" : "text-muted-foreground"}`}>
                {statusText()}
              </Text>
              <If when={phase() === "downloading" && appUpdateProgress() !== null}>
                <View testID="settings-update-progress" class="h-[3px] w-full overflow-hidden rounded-full bg-foreground/[0.08]">
                  <View class="h-full rounded-full bg-update-accent" style={{ width: progressWidth() }} />
                </View>
              </If>
            </View>
            <View class="flex-row justify-end">
              <MacButton
                testID="settings-update-action"
                label={singleAction().label}
                variant={singleAction().primary ? "primary" : "default"}
                busy={singleAction().busy}
                onPress={singleAction().onPress}
              />
            </View>
          </View>
        </NativePopover>
      </View>
    </SettingsRow>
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
        <InlineError
          testID="im-load-error"
          message="读取失败"
          detail={entry()?.error ?? ""}
          onRetry={() => void loadSettingsSection("im", { force: true })}
        />
      </If>

      <If when={requests().length > 0}>
        <SettingsGroup title="待批准的联系人">
          <Each of={requests()} key={(r) => r.id}>
            {(r) => (
              <SettingsRow label={r().name} description={`来自${r().platform === "wechat" ? "微信" : "Slack"}`}>
                <View class="flex-row gap-2">
                  <MacButton label="拒绝" onPress={() => void answerImRequest(r().id, "reject")} />
                  <MacButton testID={`im-approve-${r().id}`} label="允许" onPress={() => void answerImRequest(r().id, "approve")} />
                </View>
              </SettingsRow>
            )}
          </Each>
        </SettingsGroup>
      </If>

      <SettingsGroup title="聊天通道">
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label="正在读取聊天应用" count={2} />
        </If>
        <Each of={entry()?.data ? channels() : []} key={(ch) => ch.key}>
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
                        <MacButton label="管理" onPress={toggle} />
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
                              <MacButton label="重新连接" onPress={() => void retryIm(c().id)} />
                            </If>
                            <MacButton
                              testID={`im-remove-${c().id}`}
                             
                              label="断开"
                              onPress={() => {
                                managedKey.set("");
                                void confirmThen(phrase`断开 ${c().label}？`, "断开后不再收发这个账号的消息。", "断开", () => removeIm(c().id));
                              }}
                            />
                          </View>
                        )}
                      </Each>
                      <MacButton
                       
                        label="添加账号"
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
    if (list.length === 0 && hostConfig()?.url) list.push({ label: "当前服务器", url: hostConfig()!.url });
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
        <InlineError
          testID="remote-load-error"
          message="读取失败"
          detail={entry()?.error ?? ""}
          onRetry={() => void loadSettingsSection("remote", { force: true })}
        />
      </If>

      <SettingsGroup title="访问地址">
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label="正在读取地址" count={1} icon={false} />
        </If>
        <If when={Boolean(entry()?.data) && routes().length === 0}>
          <SettingsRow label="暂未检测到远程地址" description="连接局域网或开启 Tailscale 后自动显示" />
        </If>
        <Each of={entry()?.data ? routes() : []} key={(r) => `${r.label}:${r.url}`}>
          {(r) => (
            <SettingsRow label={r().url} description={r().label}>
              <CopyButton testID={`copy-route-${r().label}`} text={() => r().url} label="复制地址" copiedLabel="已复制地址" />
            </SettingsRow>
          )}
        </Each>
      </SettingsGroup>

      <SettingsGroup title={entry()?.data ? `已配对设备 · ${presented().devices.length}` : "已配对设备"}>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label="正在读取设备" count={2} />
        </If>
        <If when={Boolean(entry()?.data) && presented().devices.length === 0}>
          <SettingsRow label="暂无其他设备" description="点右上角 + 添加" />
        </If>
        <Each of={presented().devices} key={(d) => d.name}>
          {(d) => (
            <View class="min-h-[48px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0">
              <DeviceMark name={d().name} size={28} />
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
                            phrase`移除 ${d().name}？`,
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
            <FoldChevron open={showWebSessions()} />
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
        <View class="h-8 border-b-[0.5px] border-hairline flex-row items-center gap-3">
          <Text class="flex-1 text-[11px] font-medium text-muted-foreground">名称</Text>
          <Text class="w-24 text-[11px] font-medium text-muted-foreground">使用方式</Text>
          <Text class="w-24 text-right text-[11px] font-medium text-muted-foreground">类型</Text>
          <View class="w-5" />
        </View>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label="正在读取密钥" icon={false} />
        </If>
        <If when={Boolean(entry()?.error)}>
          <InlineError
            testID="secrets-load-error"
            message={`读取失败：${entry()?.error}`}
            onRetry={() => void loadSettingsSection("secrets", { force: true })}
          />
        </If>
        <If when={Boolean(entry()?.data) && rows().length === 0}>
          <View class="py-10 items-center gap-1.5">
            <Icon name="key" size={18} tone="muted" />
            <Text class="text-[13px] text-foreground">暂无密钥</Text>
            <Text class="text-[12px] text-muted-foreground">仅保存于服务器加密存储，客户端不回显明文</Text>
          </View>
        </If>
        <Each of={rows()} key={(r) => r.id}>
          {(r, index) => {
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
                  <SettingsPressRow testID={`secret-row-${r().id}`} last={index() === rows().length - 1} onPress={toggle}>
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
                      <Icon name="chevron-right" size={16} tone="muted" />
                    </View>
                  </SettingsPressRow>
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
                     
                      label="删除…"
                      onPress={() => {
                        inspectedId.set("");
                        void confirmThen(phrase`删除 ${r().name}？`, "用到它的任务会读不到这个值。", "删除", () => removeSecret(r().id));
                      }}
                    />
                    <MacButton
                      testID="secret-change"
                     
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
  git: "搜索分支或任务",
  apps: "搜索应用",
  automations: "搜索自动化",
  skills: "搜索技能",
  models: "搜索模型或服务商",
  secrets: "搜索密钥名称",
};

const createProjectInSettings = signal(false);

function PageActions(props: { section: SettingsSectionId }) {
  const plainGitPage = () => props.section === "git" && !worktreesOpen();
  const hint = () => (plainGitPage() ? undefined : SEARCH_HINT[props.section]);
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
      <If when={props.section === "projects"}>
        <GlassCircleButton testID="projects-new" icon="plus" accessibilityLabel="新建项目" onPress={() => createProjectInSettings.set(true)} />
      </If>
      <If when={props.section === "apps"}>
        <AppsPageActions />
      </If>
      <If when={props.section === "machines"}>
        <MachinesPageActions />
      </If>
      <If when={props.section === "git" && worktreesOpen()}>
        <GitPageActions />
      </If>
      <If when={props.section === "automations"}>
        <GlassCircleButton testID="automation-new" icon="plus" accessibilityLabel="新建自动化" menu={newAutomationMenu} />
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
  const sidebarSearch = signal("");
  const filteredNavGroups = () => {
    const q = sidebarSearch().trim().toLowerCase();
    if (!q) return NAV_GROUPS;
    const keywords: Partial<Record<SettingsSectionId, string>> = {
      general: "通用 外观 主题 配色 缩放 通知 快捷键 文档 手册 更新 引导 general theme shortcuts docs help",
      projects: "项目 分支 目标分支 仓库 projects branch baseBranch",
      usage: "用量 token 费用 统计 分享图 usage cost",
      models: "模型 账号 服务商 provider api key 订阅 豆包 codebuddy codex claude models accounts",
      machines: "设备 执行机 电脑 runner ubuntu arch linux macos windows 运行环境 更新 移除 machines devices browser browser mcp browser-mcp chrome 浏览器 cua cua-driver cua driver 权限 辅助功能 录屏 手机 模拟器 mobile mobile mcp mobile-mcp iphone iphone-use iphone use android",
      voice: "语音输入 听写 转写 麦克风 词库 引擎 qwen whisper voice transcribe dictation",
      automations: "自动化 定时 cron automations",
      skills: "技能 skills",
      git: "git 分支 工作树 worktree pr 自动修复 branch",
      apps: "应用 mcp 连接器 工具 connector composio github apps",
      "web-search": "联网搜索 搜索 搜索引擎 search tavily exa web search",
      im: "聊天应用 微信 slack wechat im",
      remote: "远程访问 配对 设备 tailscale remote",
      secrets: "密钥 secret env secrets",
    };
    return NAV_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter((item) =>
        `${item.label} ${g.title} ${keywords[item.id] ?? ""}`.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0);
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
      backdrop={platform.os === "macos" ? "sidebar" : "none"}
      titleBar={desktopWindowTitleBar(platform.os)}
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
            <TopBar />
            <TopBarScroll surface="translucent" contentClass="px-2.5 pb-4 gap-3">
              <SearchField
                testID="settings-global-search"
                value={sidebarSearch()}
                placeholder="搜索设置…"
                onChange={(v) => sidebarSearch.set(v)}
              />

              <Each of={filteredNavGroups()} key={(g) => g.title}>
                {(group) => (
                  <View class="gap-0.5">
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
                              active() ? FILL.selected : "hover:bg-foreground/[0.055]"
                            }`}
                          >
                            <SettingsIconBadge icon={sec().icon} size={22} />
                            <Text
                              class={`text-[13px] ${
                                "text-foreground"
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
            </TopBarScroll>
          </View>

          <View class="flex-1 min-w-0 bg-background">
            <TopBar>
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
            </TopBar>
            <TopBarScroll
              testID="settings-page"
              surface="background"
              ref={(ref) => {
                scroll = ref;
              }}
              contentClass="px-6 pb-8 pt-2 gap-4 max-w-[820px] w-full"
            >
              <If when={activeId() === "general"}>
                <GeneralSection />
              </If>
              <If when={activeId() === "projects"}>
                <ProjectsSection />
              </If>
              <If when={activeId() === "usage"}>
                <UsageSection />
              </If>
              <If when={activeId() === "models"}>
                <ModelsSection />
              </If>
              <If when={activeId() === "machines"}>
                <MachinesSection onManageAccounts={() => navigateTo("models")} />
              </If>
              <If when={activeId() === "voice"}>
                <VoiceSection />
              </If>
              <If when={activeId() === "automations"}>
                <AutomationsSection />
              </If>
              <If when={activeId() === "skills"}>
                <SkillsSection />
              </If>
              <If when={activeId() === "git"}>
                <GitSection />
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
              <If when={activeId() === "web-search"}>
                <WebSearchSection />
              </If>
              <If when={activeId() === "secrets"}>
                <SecretsSection />
              </If>
            </TopBarScroll>
          </View>
        </View>
        <ConnectSheets />
        <CreateProjectSheet open={createProjectInSettings()} onClose={() => createProjectInSettings.set(false)} />
        <AccountLoginSheet window="settings" />
        <ShortcutsSheet open={shortcutsOpen()} onClose={() => shortcutsOpen.set(false)} />
        <ToastBanner />
      </TooltipZoom.Provider>
    </Window>
  );
}
