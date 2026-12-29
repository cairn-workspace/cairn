import { LITERAL_TEXT } from "../ui/literal-text";
import { isPhone } from "../lib/phone";
import { platform, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { t } from "../i18n";
import type { HostContent } from "../api/auth-and-machines";
import { canUseThisComputer, type LocalAwakeMode } from "../api/this-computer";
import { openCairnDocs } from "../lib/docs-links";
import { keepAwakeActive, keepAwakeError, keepAwakeMode, setKeepAwakeMode } from "../lib/keep-awake";
import { closeBehavior, setCloseBehavior, type CloseBehavior } from "../lib/close-behavior";
import {
  errorAutoReportEnabled,
  errorReportStatus,
  retryClientErrorReportNow,
  setClientErrorAutoReportEnabled,
} from "../lib/client-error-report";
import { COLOR_SCHEMES } from "../lib/color-schemes";
import { shortcutText } from "../ui/key-cap";
import { THEME_PREVIEW_LOOKS, THEME_PREVIEW_SHADOW, TRAFFIC_LIGHT_DOTS } from "../ui/surface-tokens";
import { TABULAR_STYLE } from "../ui/typography-tokens";
import { appUpdateOutcomeStatusText, appUpdateSettingsSummary } from "../lib/app-update";
import {
  appReleaseChannel,
  appUpdateLastOutcome,
  appUpdatePhase,
  appUpdateProgress,
  appUpdateSnapshot,
  appZoom,
  awakeModeLabel,
  backgroundNotifications,
  appearanceMode,
  applyAppearance,
  applyColorScheme,
  bootstrapData,
  cancelAppUpdate,
  checkAppUpdate,
  relaunchIntoUpdate,
  refreshAppUpdateLastOutcome,
  clearUnlockCredentials,
  colorSchemeId,
  connectionError,
  getAppVersionInfo,
  hostConfig,
  localRunnerState,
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
  notificationPermission,
  openNotificationSettings,
  setBackgroundNotifications,
  openOnboarding,
  isDevelopmentBuild,
  shortcutsOpen,
  traceLocale,
  signOutHost,
  stepZoom,
} from "../store/app-store";
import { Icon, UpdateProgressRing } from "../ui/icons";
import { AccountFace } from "../ui/account-face";
import { InlineError } from "../ui/feedback";
import { Spinner } from "../ui/loading";
import { NativePressButton } from "../ui/floating-primitives";
import {
  LocalBadge,
  MacButton,
  NativePopover,
  PopUpButton,
  SettingsGroup,
  SettingsRow,
  StatusDot,
} from "../ui/primitives";
import { SHEET_INPUT } from "../ui/fields";
import {
  FormSheet,
  SheetRow,
  ToggleSwitch,
  SheetButton,
  SheetCard,
  SheetChoice,
  SheetFooter,
} from "../ui/settings-parts";
import { SignInForm } from "./SignInForm";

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

export const accountDetail = () => {
  const login = bootstrapData()?.githubLogin;
  return login ? `GitHub · ${login}` : (bootstrapData()?.user?.email ?? null);
};

export function GeneralSection() {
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
  const isCurrentSavedHost = (entry: { id: string; url: string | null; source: string }) => {
    const active = hostConfig();
    if (!active) return false;
    if (active.source === "this-computer" || entry.source === "this-computer") {
      return active.source === entry.source;
    }
    return active.id === entry.id || active.url.replace(/\/+$/, "") === (entry.url ?? "").replace(/\/+$/, "");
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
    const state = localRunnerState();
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
              {...LITERAL_TEXT} testID="macos-unlock-user-input"
              value={unlockUserInput()}
              onChange={(e) => unlockUserInput.set(e.value)}
              placeholder={unlockStatus()?.defaultUsername ?? t("settings.unlock.usernamePlaceholder")}
              class={SHEET_INPUT}
            />
          </SheetRow>
          <SheetRow label={t("settings.unlock.password")} hint={t("settings.unlock.passwordHint")}>
            <Input
              {...LITERAL_TEXT} testID="macos-unlock-password-input"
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
        <View class={`py-3 flex-row items-center gap-3.5 ${isPhone ? "flex-wrap" : ""}`}>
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
          <View class={`flex-row items-center gap-2 shrink-0 ${isPhone ? "w-full justify-end" : ""}`}>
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
                description={t("settings.local.runnerDesc", { state: runnerStateLabel(localRunnerState()) })}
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
        <If when={!isPhone}>
          <SettingsRow label={t("settings.appearance.zoom")} description={shortcutText("⌘+ / ⌘− / ⌘0")}>
            <View class="flex-row items-center gap-1.5">
              <MacButton label="−" onPress={() => stepZoom(-1)} />
              <Text class="w-12 text-center text-[13px] text-foreground" style={TABULAR_STYLE}>{scalePercent()}</Text>
              <MacButton label="+" onPress={() => stepZoom(1)} />
            </View>
          </SettingsRow>
        </If>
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
        <If when={isPhone}>
          <SettingsRow label={t("settings.update.currentVersion")}>
            <Text testID="phone-app-version" class="text-[13px] text-muted-foreground">{getAppVersionInfo().version ?? "dev"}</Text>
          </SettingsRow>
        </If>
        <If when={!isPhone}><GeneralUpdateRow /></If>
        <If when={!isPhone}>
          <SettingsRow label={t("settings.errorReport.label")} description={t("settings.errorReport.desc")}>
            <ToggleSwitch
              testID="error-auto-report-toggle"
              accessibilityLabel={t("settings.errorReport.a11y")}
              checked={errorAutoReportEnabled()}
              onChange={(on) => setClientErrorAutoReportEnabled(on)}
            />
          </SettingsRow>
        </If>
        <If when={!isPhone && errorAutoReportEnabled()}>
          <SettingsRow label={t("settings.errorReport.statusLabel")}>
            <ErrorAutoReportStatusContent />
          </SettingsRow>
        </If>
        <If when={!isPhone}>
          <SettingsRow
            label={t("settings.app.closeBehavior")}
            description={t("settings.app.closeBehaviorDesc")}
          >
            <PopUpButton
              testID="close-behavior-picker"
              accessibilityLabel={t("settings.app.closeBehaviorA11y")}
              value={closeBehaviorLabel(closeBehavior())}
              items={() => {
                const options: CloseBehavior[] = ["tray", "quit"];
                return options.map((option) => ({
                  label: closeBehaviorLabel(option),
                  checked: closeBehavior() === option,
                  onSelect: () => {
                    setCloseBehavior(option);
                  },
                }));
              }}
            />
          </SettingsRow>
        </If>
        <If when={isDevelopmentBuild()}>
          <SettingsRow label={t("settings.app.onboarding")} description={t("settings.app.onboardingDesc")}>
            <MacButton testID="reopen-onboarding-btn" label={t("settings.app.reopen")} onPress={() => openOnboarding()} />
          </SettingsRow>
        </If>
        <SettingsRow label={t("settings.app.docs")} description={t("settings.app.docsDesc")}>
          <MacButton testID="open-docs-btn" label={t("settings.app.open")} onPress={() => void openCairnDocs(traceLocale())} />
        </SettingsRow>
        <If when={!isPhone}>
          <SettingsRow label={t("settings.app.shortcuts")} description={shortcutText("⌘/")}>
            <MacButton testID="open-shortcuts-btn" label={t("settings.app.view")} onPress={() => shortcutsOpen.set(true)} />
          </SettingsRow>
        </If>
      </SettingsGroup>
    </View>
  );
}

function closeBehaviorLabel(mode: CloseBehavior): string {
  return mode === "quit" ? t("settings.app.closeToQuit") : t("settings.app.closeToTray");
}

function ErrorAutoReportStatusContent() {
  const status = () => errorReportStatus();
  const showAction = () => {
    const s = status();
    return s.kind === "pending" || s.kind === "failed";
  };
  const text = (): string => {
    const s = status();
    if (s.kind === "idle") return t("settings.errorReport.idle");
    if (s.kind === "pending") return s.mode === "sending" ? t("settings.errorReport.sending") : t("settings.errorReport.cached");
    if (s.kind === "failed") return t("settings.errorReport.rejected");
    if (s.issueNumber !== null) return t("settings.errorReport.sentIssue", { issue: s.issueNumber });
    return s.onServer === "queued" ? t("settings.errorReport.queuedServer") : t("settings.errorReport.sent");
  };
  return (
    <View
      testID="error-auto-report-status-slot"
      class="overflow-hidden flex-row items-center justify-end gap-2"
      style={{ height: 28, width: 320 }}
    >
      <Text style={{ numberOfLines: 1, flexShrink: 1 }} class={`text-[12px] ${status().kind === "failed" ? "text-status-error" : "text-muted-foreground"}`}>
        {text()}
      </Text>
      <If when={showAction()}>
        <MacButton
          testID="error-auto-report-retry"
          label={t("settings.errorReport.retry")}
          variant="default"
          busy={status().kind === "pending"}
          onPress={() => {
            if (errorReportStatus().kind === "failed") retryClientErrorReportNow();
          }}
        />
      </If>
    </View>
  );
}

function GeneralUpdateRow() {
  void refreshAppUpdateLastOutcome();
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

  const outcomeProblem = () => appUpdateOutcomeStatusText(appUpdateLastOutcome());

  return (
    <SettingsRow label={t("settings.update.currentVersion")} problem={outcomeProblem()}>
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

export async function confirmThen(title: string, description: string, action: string, run: () => Promise<unknown>) {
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

