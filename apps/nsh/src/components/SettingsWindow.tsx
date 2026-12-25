import { type ScrollRef, platform, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { Window } from "nsh/desktop";
import { t, type I18nKey } from "../i18n";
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
import { appUpdateSettingsSummary } from "../lib/app-update";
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

type NavItem = { id: SettingsSectionId; label: string; icon: BadgeGlyph };

const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    get title() { return t("settings.group.general"); },
    items: [
      { id: "general", get label() { return t("settings.nav.general"); }, icon: "settings" },
      { id: "projects", get label() { return t("settings.nav.projects"); }, icon: "folder" },
      { id: "usage", get label() { return t("settings.nav.usage"); }, icon: "bar-chart" },
    ],
  },
  {
    get title() { return t("settings.group.ai"); },
    items: [
      { id: "models", get label() { return t("settings.nav.models"); }, icon: "models" },
      { id: "machines", get label() { return t("settings.nav.machines"); }, icon: "monitor" },
      { id: "voice", get label() { return t("settings.nav.voice"); }, icon: "microphone" },
      { id: "automations", get label() { return t("settings.nav.automations"); }, icon: "clock" },
      { id: "skills", get label() { return t("settings.nav.skills"); }, icon: "layers" },
    ],
  },
  {
    get title() { return t("settings.group.integrations"); },
    items: [
      { id: "git", label: "Git", icon: "git-branch" },
      { id: "apps", get label() { return t("settings.nav.apps"); }, icon: "plug" },
      { id: "web-search", get label() { return t("settings.nav.webSearch"); }, icon: "search" },
      { id: "im", get label() { return t("settings.nav.im"); }, icon: "message" },
      { id: "remote", get label() { return t("settings.nav.remote"); }, icon: "globe" },
      { id: "secrets", get label() { return t("settings.nav.secrets"); }, icon: "key" },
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
          { id: "light" as const, get label() { return t("settings.theme.light"); } },
          { id: "dark" as const, get label() { return t("settings.theme.dark"); } },
          { id: "system" as const, get label() { return t("settings.theme.system"); } },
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
      [props.content.projects, t("settings.occupied.projects")],
      [props.content.tasks, t("settings.occupied.tasks")],
      [props.content.messages, t("settings.occupied.messages")],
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
        {found() ? t("settings.occupied.summaryFound", { found: found() }) : t("settings.occupied.summaryGeneric")}
      </Text>
      <SheetCard>
        <SheetChoice
          testID="occupied-replace"
          label={t("settings.occupied.localLabel")}
          hint={t("settings.occupied.localHint")}
          selected={keep() === "here"}
          disabled={pairingBusy()}
          onPress={() => keep.set("here")}
        />
        <SheetChoice
          testID="occupied-use"
          label={t("settings.occupied.serverLabel")}
          hint={t("settings.occupied.serverHint")}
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
        leading={<SheetButton testID="occupied-other" disabled={pairingBusy()} label={t("settings.occupied.switchServer")} onPress={leaveOccupiedServer} />}
        confirm={keep() === "here" ? t("settings.occupied.confirmBackup") : t("settings.occupied.confirmServer")}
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
    if (mode === "off") return t("settings.awake.off");
    if (keepAwakeActive()) return t("settings.awake.active");
    return t("settings.awake.pending");
  };
  const unlockSummary = () => {
    const st = unlockStatus();
    if (!st) return t("settings.unlock.loading");
    if (!st.supported) return t("settings.unlock.unsupported");
    if (st.enabled) return t("settings.unlock.saved", { user: st.username ? t("settings.unlock.savedUser", { user: st.username }) : "" });
    return t("settings.unlock.unsaved");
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
        title={t("settings.unlock.title")}
        width={400}
        confirm={t("settings.unlock.confirm")}
        busy={unlockBusy()}
        disabled={unlockPasswordInput().length === 0}
        onConfirm={() => void submitUnlock()}
        onClose={closeUnlockSheet}
      >
        <View class="gap-3">
          <SheetRow label={t("settings.unlock.username")}>
            <Input
              testID="macos-unlock-user-input"
              value={unlockUserInput()}
              onChange={(e) => unlockUserInput.set(e.value)}
              placeholder={unlockStatus()?.defaultUsername ?? t("settings.unlock.usernamePlaceholder")}
              class={SHEET_INPUT}
            />
          </SheetRow>
          <SheetRow label={t("settings.unlock.password")} hint={t("settings.unlock.passwordHint")}>
            <Input
              testID="macos-unlock-password-input"
              value={unlockPasswordInput()}
              masked
              onChange={(e) => unlockPasswordInput.set(e.value)}
              placeholder={t("settings.unlock.password")}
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
        title={occupiedServer() ? t("settings.server.occupiedTitle") : moving() ? t("settings.server.moveTitle") : t("settings.server.switchTitle")}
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
            ? t("settings.server.moveDesc")
            : t("settings.server.switchDesc")}
        </Text>
        <SignInForm label={moving() ? t("settings.server.moveConfirm") : t("settings.server.connectConfirm")} onSubmit={submitServer} onCancel={closeServerSheet} />
        </If>
      </FormSheet>
      <SettingsGroup title={t("settings.account.group")}>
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
                  {hostConfig()?.source === "local-config" ? t("settings.account.localPaired") : t("settings.account.connected")}
                </Text>
              </If>
            </View>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {accountDetail() ?? (here() ? t("settings.account.githubHint") : (hostConfig()?.url ?? t("settings.account.disconnected")))}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={!here()}>
              <MacButton testID="switch-server-btn" label={t("settings.account.switchBtn")} onPress={() => openServerSheet(false)} />
            </If>
            <MacButton
              testID="sign-out-host-btn"
             
              label={t("settings.account.signOut")}
              onPress={() => void signOutHost()}
            />
          </View>
        </View>
        <If when={here()}>
          <SettingsRow label={t("settings.account.dataLocal")} description={t("settings.account.dataLocalDesc")}>
            <MacButton testID="move-to-server-btn" label={t("settings.account.moveBtn")} onPress={() => openServerSheet(true)} />
          </SettingsRow>
        </If>
        <If when={canUseThisComputer() && !here() && (hostConfig()?.runsTasksHere || selfMachineId() === null)}>
          <SettingsRow label={t("settings.account.runHere")} description={t("settings.account.runHereDesc")}>
            <ToggleSwitch
              testID="runs-tasks-here"
              accessibilityLabel={t("settings.account.runHere")}
              checked={Boolean(hostConfig()?.runsTasksHere)}
              disabled={changingRunner()}
              onChange={(on) => void setRunner(on)}
            />
          </SettingsRow>
        </If>
      </SettingsGroup>

      <If when={savedHosts().length > 1}>
        <SettingsGroup title={t("settings.account.savedServers")}>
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
                        {entry().source === "this-computer" ? t("settings.account.savedLocal") : entry().url}
                      </Text>
                    </View>
                    <If when={current()}>
                      <Text class="text-[12px] text-muted-foreground">{t("settings.account.current")}</Text>
                    </If>
                    <If when={!current()}>
                      <View class="flex-row items-center gap-2 shrink-0">
                        <MacButton
                          testID={`switch-saved-host-${entry().id}`}
                          label={t("settings.account.switch")}
                          busy={switchingHostId() === entry().id}
                          disabled={switchingHostId() !== null && switchingHostId() !== entry().id}
                          onPress={() => void switchToSavedHost(entry().id)}
                        />
                        <MacButton
                          testID={`remove-saved-host-${entry().id}`}
                          label={t("settings.account.remove")}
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
        <SettingsGroup title={t("settings.local.group")}>
          <View testID="local-host-controls">
            <SettingsRow label={t("settings.local.awakeLabel")} description={awakeSummary()}>
              <PopUpButton
                testID="awake-mode-picker"
                accessibilityLabel={t("settings.local.awakeA11y")}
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
              <SettingsRow label={t("settings.local.unlockLabel")} description={unlockSummary()}>
                <View class="flex-row items-center gap-2 shrink-0">
                  <MacButton
                    testID="macos-unlock-save-btn"
                    label={unlockStatus()?.enabled ? t("settings.local.update") : t("settings.local.save")}
                    disabled={unlockBusy()}
                    onPress={openUnlockSheet}
                  />
                  <If when={Boolean(unlockStatus()?.enabled)}>
                    <MacButton
                      testID="macos-unlock-clear-btn"
                      label={t("settings.local.clear")}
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
                label={t("settings.local.runnerLabel")}
                description={t("settings.local.runnerDesc", { state: runnerStateLabel(hostTrayState()?.runner) })}
              >
                <ToggleSwitch
                  testID="local-runner-toggle"
                  accessibilityLabel={t("settings.local.runnerA11y")}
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

      <SettingsGroup title={t("settings.appearance.group")}>
        <SettingsRow label={t("settings.appearance.theme")}>
          <ThemeCards />
        </SettingsRow>
        <SettingsRow label={t("settings.appearance.scheme")} description={t("settings.appearance.schemeDesc")}>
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
        <SettingsRow label={t("settings.appearance.zoom")} description={shortcutText("⌘+ / ⌘− / ⌘0")}>
          <View class="flex-row items-center gap-1.5">
            <MacButton label="−" onPress={() => stepZoom(-1)} />
            <Text class="w-12 text-center text-[13px] text-foreground">{scalePercent()}</Text>
            <MacButton label="+" onPress={() => stepZoom(1)} />
          </View>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title={t("settings.notify.group")}>
        <SettingsRow label={t("settings.notify.bgLabel")} description={t("settings.notify.bgDesc")}>
          <ToggleSwitch
            testID="background-notifications"
            accessibilityLabel={t("settings.notify.bgLabel")}
            checked={backgroundNotifications()}
            onChange={(on) => void setBackgroundNotifications(on)}
          />
        </SettingsRow>
        <If when={backgroundNotifications() && notificationPermission() === "denied"}>
          <SettingsRow label={t("settings.notify.disabledTitle")}>
            <MacButton label={t("settings.notify.openSettings")} onPress={() => void openNotificationSettings()} />
          </SettingsRow>
        </If>
      </SettingsGroup>

      <SettingsGroup title={t("settings.app.group")}>
        <GeneralUpdateRow />
        <If when={isDevelopmentBuild()}>
          <SettingsRow label={t("settings.app.onboarding")} description={t("settings.app.onboardingDesc")}>
            <MacButton testID="reopen-onboarding-btn" label={t("settings.app.reopen")} onPress={() => openOnboarding()} />
          </SettingsRow>
        </If>
        <SettingsRow label={t("settings.app.docs")} description={t("settings.app.docsDesc")}>
          <MacButton testID="open-docs-btn" label={t("settings.app.open")} onPress={() => void openCairnDocs(traceLocale())} />
        </SettingsRow>
        <SettingsRow label={t("settings.app.shortcuts")} description={shortcutText("⌘/")}>
          <MacButton testID="open-shortcuts-btn" label={t("settings.app.view")} onPress={() => shortcutsOpen.set(true)} />
        </SettingsRow>
      </SettingsGroup>
    </View>
  );
}

function GeneralUpdateRow() {
  const open = signal(false);
  const state = () => appUpdateSnapshot();
  const phase = () => appUpdatePhase();
  const summary = () => appUpdateSettingsSummary(state());
  const progressWidth = (): `${number}%` => `${Math.round(Math.max(0, Math.min(1, appUpdateProgress() ?? 0)) * 100)}%`;
  const triggerLabel = () => {
    if (phase() === "ready") return state().version ? t("settings.update.availableVer", { version: state().version ?? "" }) : t("settings.update.available");
    if (phase() === "installing") return t("settings.update.installing");
    if (phase() === "failed") return t("settings.update.failed");
    return summary().actionLabel;
  };
  const statusText = () => summary().detail ?? t("settings.update.descLatest");
  const singleAction = () => {
    const info = summary();
    if (phase() === "downloading") {
      return { label: t("settings.update.cancelDownload"), primary: false, busy: false, onPress: () => cancelAppUpdate() };
    }
    const label = phase() === "idle" ? t("settings.update.check") : info.actionLabel;
    const onPress =
      phase() === "ready"
        ? () => void relaunchIntoUpdate()
        : phase() === "failed" || phase() === "idle"
          ? () => void checkAppUpdate(true)
          : () => {};
    return { label, primary: info.primary, busy: info.busy, onPress };
  };
  const currentVersion = () => getAppVersionInfo().version ?? t("settings.update.devVersion");

  return (
    <SettingsRow label={t("settings.update.currentVersion")}>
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
      { id: "cancel", label: t("settings.cancel"), role: "cancel" },
      { id: "confirm", label: action, role: "destructive" },
    ],
  });
  if (answer.action === "confirm") await run();
}

const IM_STATUS_LABELS: Record<string, string> = {
  get ready() { return t("settings.im.ready"); },
  get connecting() { return t("settings.im.connecting"); },
  get degraded() { return t("settings.im.degraded"); },
  get expired() { return t("settings.im.expired"); },
  get error() { return t("settings.im.error"); },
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
          message={t("settings.im.loadError")}
          detail={entry()?.error ?? ""}
          onRetry={() => void loadSettingsSection("im", { force: true })}
        />
      </If>

      <If when={requests().length > 0}>
        <SettingsGroup title={t("settings.im.pendingGroup")}>
          <Each of={requests()} key={(r) => r.id}>
            {(r) => (
              <SettingsRow label={r().name} description={t("settings.im.from", { platform: r().platform === "wechat" ? t("settings.im.wechat") : "Slack" })}>
                <View class="flex-row gap-2">
                  <MacButton label={t("settings.im.reject")} onPress={() => void answerImRequest(r().id, "reject")} />
                  <MacButton testID={`im-approve-${r().id}`} label={t("settings.im.approve")} onPress={() => void answerImRequest(r().id, "approve")} />
                </View>
              </SettingsRow>
            )}
          </Each>
        </SettingsGroup>
      </If>

      <SettingsGroup title={t("settings.im.channelsGroup")}>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.im.loading")} count={2} />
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
                   
                    label={t("settings.im.connect")}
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
                        <MacButton label={t("settings.im.manage")} onPress={toggle} />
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
                              <MacButton label={t("settings.im.reconnect")} onPress={() => void retryIm(c().id)} />
                            </If>
                            <MacButton
                              testID={`im-remove-${c().id}`}
                             
                              label={t("settings.im.disconnect")}
                              onPress={() => {
                                managedKey.set("");
                                void confirmThen(t("settings.im.disconnectTitle", { label: c().label }), t("settings.im.disconnectDesc"), t("settings.im.disconnect"), () => removeIm(c().id));
                              }}
                            />
                          </View>
                        )}
                      </Each>
                      <MacButton
                       
                        label={t("settings.im.addAccount")}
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

const RELAY_DEPLOY_CMD = "cd infra/workers/relay-worker && npx wrangler deploy";
const relayGuideOpen = signal(false);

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
    if (list.length === 0 && hostConfig()?.url) list.push({ label: t("settings.remote.currentServer"), url: hostConfig()!.url });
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
          message={t("settings.im.loadError")}
          detail={entry()?.error ?? ""}
          onRetry={() => void loadSettingsSection("remote", { force: true })}
        />
      </If>

      <SettingsGroup title={t("settings.remote.routesGroup")}>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.remote.loadingRoutes")} count={1} icon={false} />
        </If>
        <If when={Boolean(entry()?.data) && routes().length === 0}>
          <SettingsRow label={t("settings.remote.noRoutes")} description={t("settings.remote.noRoutesDesc")} />
        </If>
        <Each of={entry()?.data ? routes() : []} key={(r) => `${r.label}:${r.url}`}>
          {(r) => (
            <SettingsRow label={r().url} description={r().label}>
              <CopyButton testID={`copy-route-${r().label}`} text={() => r().url} label={t("settings.remote.copyUrl")} copiedLabel={t("settings.remote.copiedUrl")} />
            </SettingsRow>
          )}
        </Each>
      </SettingsGroup>

      <FormSheet
        testID="relay-guide-sheet"
        open={relayGuideOpen()}
        icon={<SettingsIconBadge icon="globe" size={24} />}
        title={t("settings.remote.relayGroup")}
        named
        width={520}
        closeOnBackdropPress
        onClose={() => relayGuideOpen.set(false)}
        actions={<SheetButton testID="relay-guide-sheet-close" label={t("settings.remote.relayCloseBtn")} onPress={() => relayGuideOpen.set(false)} />}
      >
        <SheetCard>
          <SheetRow label={RELAY_DEPLOY_CMD}>
            <CopyButton
              testID="copy-relay-deploy-cmd"
              text={() => RELAY_DEPLOY_CMD}
              label={t("settings.remote.relayCopyCmd")}
              copiedLabel={t("settings.remote.relayCopiedCmd")}
            />
          </SheetRow>
          <SheetRow label={t("settings.remote.relayGuideTitle")} hint={t("settings.remote.relayGuideDesc")}>
            <MacButton testID="open-relay-docs-btn" label={t("settings.remote.relayDocsBtn")} onPress={() => void openCairnDocs(traceLocale())} />
          </SheetRow>
        </SheetCard>
      </FormSheet>

      <SettingsGroup title={entry()?.data ? t("settings.remote.pairedGroupCount", { count: presented().devices.length }) : t("settings.remote.pairedGroup")}>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.remote.loadingDevices")} count={2} />
        </If>
        <If when={Boolean(entry()?.data) && presented().devices.length === 0}>
          <SettingsRow label={t("settings.remote.noDevices")} description={t("settings.remote.noDevicesDesc")} />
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
                  {d().lastSeenAt ? t("settings.remote.lastSeen", { age: formatRelativeAge(d().lastSeenAt) }) : t("settings.remote.neverSeen")}
                </Text>
              </View>
              <Text class="text-[12px] text-muted-foreground">
                {d().current ? t("settings.remote.currentDevice") : d().activeRecently ? t("settings.remote.activeRecently") : t("settings.remote.idle")}
              </Text>
              <If when={!d().current}>
                <RowMenuButton
                  testID={`device-menu-${d().ids[0]}`}
                  accessibilityLabel={t("settings.remote.moreActions", { name: d().name })}
                  onPress={() =>
                    openNativeMenu([
                      {
                        label: t("settings.remote.removeDevice"),
                        onSelect: () =>
                          void confirmThen(
                            t("settings.remote.removeDeviceTitle", { name: d().name }),
                            d().pairings > 1
                              ? t("settings.remote.removeDeviceMulti", { count: d().pairings })
                              : t("settings.remote.removeDeviceSingle"),
                            t("settings.remote.remove"),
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
              {t("settings.remote.otherWebSessions", { count: presented().webSessions.length })}
            </Text>
          </Button>
          <If when={showWebSessions()}>
            <SettingsGroup>
              <Each of={presented().webSessions} key={(d) => d.name}>
                {(d) => (
                  <SettingsRow
                    label={d().name}
                    description={d().lastSeenAt ? t("settings.remote.lastSeen", { age: formatRelativeAge(d().lastSeenAt) }) : t("settings.remote.neverSeen")}
                  >
                    <Text class="text-[12px] text-muted-foreground">
                      {d().activeRecently ? t("settings.remote.activeRecently") : t("settings.remote.idle")}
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
          <Text class="flex-1 text-[11px] font-medium text-muted-foreground">{t("settings.secrets.colName")}</Text>
          <Text class="w-24 text-[11px] font-medium text-muted-foreground">{t("settings.secrets.colDelivery")}</Text>
          <Text class="w-24 text-right text-[11px] font-medium text-muted-foreground">{t("settings.secrets.colType")}</Text>
          <View class="w-5" />
        </View>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.secrets.loading")} icon={false} />
        </If>
        <If when={Boolean(entry()?.error)}>
          <InlineError
            testID="secrets-load-error"
            message={t("settings.secrets.loadError", { error: entry()?.error ?? "" })}
            onRetry={() => void loadSettingsSection("secrets", { force: true })}
          />
        </If>
        <If when={Boolean(entry()?.data) && rows().length === 0}>
          <View class="py-10 items-center gap-1.5">
            <Icon name="key" size={18} tone="muted" />
            <Text class="text-[13px] text-foreground">{t("settings.secrets.emptyTitle")}</Text>
            <Text class="text-[12px] text-muted-foreground">{t("settings.secrets.emptyDesc")}</Text>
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
                     
                      label={t("settings.secrets.delete")}
                      onPress={() => {
                        inspectedId.set("");
                        void confirmThen(t("settings.secrets.deleteTitle", { name: r().name }), t("settings.secrets.deleteDesc"), t("settings.secrets.deleteConfirm"), () => removeSecret(r().id));
                      }}
                    />
                    <MacButton
                      testID="secret-change"
                     
                      label={t("settings.secrets.replaceValue")}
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

const SEARCH_HINT: Partial<Record<SettingsSectionId, I18nKey>> = {
  git: "settings.search.git",
  apps: "settings.search.apps",
  automations: "settings.search.automations",
  skills: "settings.search.skills",
  models: "settings.search.models",
  secrets: "settings.search.secrets",
};

const createProjectInSettings = signal(false);

function PageActions(props: { section: SettingsSectionId }) {
  const plainGitPage = () => props.section === "git" && !worktreesOpen();
  const hint = () => {
    if (plainGitPage()) return undefined;
    const key = SEARCH_HINT[props.section];
    return key ? t(key) : undefined;
  };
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
        <GlassCircleButton testID="projects-new" icon="plus" accessibilityLabel={t("settings.action.newProject")} onPress={() => createProjectInSettings.set(true)} />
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
        <GlassCircleButton testID="automation-new" icon="plus" accessibilityLabel={t("settings.action.newAutomation")} menu={newAutomationMenu} />
      </If>
      <If when={props.section === "secrets"}>
        <GlassCircleButton testID="secret-new" icon="plus" accessibilityLabel={t("settings.action.newSecret")} onPress={() => secretFormOpen.set(true)} />
      </If>
      <If when={props.section === "remote"}>
        <GlassCircleButton
          testID="pairing-new"
          icon="plus"
          accessibilityLabel={t("settings.action.addDevice")}
          menu={() => [
            { label: t("settings.remote.pairMenuLabel"), symbol: "plus", onSelect: () => void createPairingCode() },
            { label: t("settings.remote.relayMenuLabel"), symbol: "globe", onSelect: () => relayGuideOpen.set(true) },
          ]}
        />
      </If>
      <If when={props.section === "skills"}>
        <GlassCircleButton testID="skill-import" icon="plus" accessibilityLabel={t("settings.action.importSkill")} onPress={() => importSkillOpen.set(true)} />
      </If>
    </View>
  );
}

export function SettingsWindow() {
  let scroll: ScrollRef | undefined;
  const history = signal<SettingsSectionId[]>(["general"]);
  const histIdx = signal(0);

  const activeId = () => (settingsSection() === "account" ? "usage" : settingsSection());
  const currentTitle = () => ALL_NAV_ITEMS.find((s) => s.id === activeId())?.label ?? t("settings.fallbackTitle");
  const sidebarSearch = signal("");
  const filteredNavGroups = () => {
    const q = sidebarSearch().trim().toLowerCase();
    if (!q) return NAV_GROUPS;
    const keywords: Partial<Record<SettingsSectionId, string>> = {
      general: t("settings.keywords.general"),
      projects: t("settings.keywords.projects"),
      usage: t("settings.keywords.usage"),
      models: t("settings.keywords.models"),
      machines: t("settings.keywords.machines"),
      voice: t("settings.keywords.voice"),
      automations: t("settings.keywords.automations"),
      skills: t("settings.keywords.skills"),
      git: t("settings.keywords.git"),
      apps: t("settings.keywords.apps"),
      "web-search": t("settings.keywords.webSearch"),
      im: t("settings.keywords.im"),
      remote: t("settings.keywords.remote"),
      secrets: t("settings.keywords.secrets"),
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
      title={t("settings.windowTitle")}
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
                placeholder={t("settings.searchPlaceholder")}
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
