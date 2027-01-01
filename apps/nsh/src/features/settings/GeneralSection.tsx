import { LITERAL_TEXT } from "../../ui/literal-text";
import { supportsLocalHostUnlock } from "../../lib/platform/index";
import { isPhone } from "../../lib/phone";
import { signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { t } from "../../i18n";
import { canUseThisComputer, type LocalAwakeMode } from "../../api/this-computer";
import { openCairnDocs } from "../../lib/docs-links";
import { keepAwakeActive, keepAwakeError, keepAwakeMode, setKeepAwakeMode } from "../../lib/keep-awake";
import { closeBehavior, setCloseBehavior, type CloseBehavior } from "../../lib/close-behavior";
import {
  errorAutoReportEnabled,
  errorReportStatus,
  retryClientErrorReportNow,
  setClientErrorAutoReportEnabled,
} from "../../lib/client-error-report";
import { COLOR_SCHEMES } from "../../lib/color-schemes";
import { shortcutText } from "../../ui/key-cap";
import { THEME_PREVIEW_LOOKS, THEME_PREVIEW_SHADOW, TRAFFIC_LIGHT_DOTS } from "../../ui/surface-tokens";
import { TABULAR_STYLE } from "../../ui/typography-tokens";
import {
  appUpdateOutcomeStatusText,
  appUpdateSettingsSummary,
  shouldShowAppUpdateOutcomeProblem,
} from "../../lib/app-update";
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
  getAppVersionInfo,
  hostConfig,
  localRunnerState,
  loadUnlockStatus,
  localHostBridgeActive,
  localRunnerError,
  localRunnerManaged,
  runnerStateLabel,
  saveUnlockCredentials,
  selfMachineId,
  setRunsTasksHere,
  toggleLocalRunner,
  togglingLocalRunner,
  unlockBusy,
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
} from "../../store/app-store";
import { Icon, UpdateProgressRing } from "../../ui/icons";
import { AccountFace } from "../../ui/account-face";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Spinner } from "../../ui/loading";
import { NativePressButton } from "../../ui/floating-primitives";
import {
  LocalBadge,
  MacButton,
  NativePopover,
  PopUpButton,
  SettingsGroup,
  SettingsRow,
  StatusDot,
} from "../../ui/primitives";
import { chooseLanguage, LANGUAGE_CHOICES, type LanguageChoice, languageChoice } from "../../store/app-store/language";
import { SHEET_INPUT } from "../../ui/fields";
import {
  FormSheet,
  SheetRow,
  ToggleSwitch,
  SheetButton,
  SheetCard,
  SheetChoice,
  SheetFooter,
} from "../../ui/settings-parts";

const LANGUAGE_NAMES: Record<LanguageChoice, string> = {
  get system() { return t("settings.language.system"); },
  get "zh-CN"() { return t("settings.language.zh"); },
  get "en-US"() { return t("settings.language.en"); },
};

const languageName = (choice: LanguageChoice) => LANGUAGE_NAMES[choice];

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

export function GeneralSection() {
  const signOutAction = useFallibleAction();
  const name = () => {
    const user = bootstrapData()?.user;
    return user?.displayName ?? user?.name ?? "Cairn";
  };

  return (
    <View class="gap-5">
      <SettingsGroup title={t("settings.account.group")}>
        <SettingsRow label={name()}>
          <MacButton
            testID="sign-out-host-btn"
            label={t("settings.account.signOut")}
            busy={signOutAction.pending()}
            disabled={signOutAction.pending()}
            onPress={() =>
              void signOutAction.run(
                async () => {
                  await signOutHost();
                  return { ok: true };
                },
                { fallbackError: t("settings.account.signOutFailed") },
              )
            }
          />
        </SettingsRow>
        <InlineErrorSlot
          compact
          testID="sign-out-error"
          message={signOutAction.error()}
          onDismiss={signOutAction.clearError}
        />
      </SettingsGroup>

      <SettingsGroup title={t("settings.appearance.group")}>
        <SettingsRow label={t("settings.appearance.theme")}>
          <ThemeCards />
        </SettingsRow>
        <SettingsRow label={t("settings.language.label")}>
          <PopUpButton
            testID="language-select"
            accessibilityLabel={t("settings.language.label")}
            value={languageName(languageChoice())}
            items={() =>
              LANGUAGE_CHOICES.map((choice) => ({
                label: languageName(choice),
                checked: languageChoice() === choice,
                onSelect: () => chooseLanguage(choice),
              }))
            }
          />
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
        <If when={isPhone}>
          <SettingsRow label={t("settings.update.currentVersion")}>
            <Text testID="phone-app-version" class="text-[13px] text-muted-foreground">{getAppVersionInfo().version ?? "dev"}</Text>
          </SettingsRow>
        </If>
        <If when={!isPhone}><GeneralUpdateRow /></If>
        <If when={isDevelopmentBuild()}>
          <SettingsRow label={t("settings.app.onboarding")}>
            <MacButton testID="reopen-onboarding-btn" label={t("settings.app.reopen")} onPress={() => openOnboarding()} />
          </SettingsRow>
        </If>
      </SettingsGroup>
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

  const outcomeProblem = () =>
    shouldShowAppUpdateOutcomeProblem(phase()) ? appUpdateOutcomeStatusText(appUpdateLastOutcome()) : null;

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

