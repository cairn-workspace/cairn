import { signal, Text, View } from "nsh";
import { t } from "../../i18n";
import {
  appUpdateOutcomeStatusText,
  appUpdateSettingsSummary,
  shouldShowAppUpdateOutcomeProblem,
} from "../../lib/app-update";
import { isPhone } from "../../lib/phone";
import {
  appReleaseChannel,
  appUpdateLastOutcome,
  appUpdatePhase,
  appUpdateProgress,
  appUpdateSnapshot,
  appZoom,
  cancelAppUpdate,
  checkAppUpdate,
  getAppVersionInfo,
  refreshAppUpdateLastOutcome,
  relaunchIntoUpdate,
} from "../../store/app-store";
import { NativePressButton } from "../../ui/floating-primitives";
import { Icon, UpdateProgressRing } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { MacButton, NativePopover, SettingsGroup, SettingsRow } from "../../ui/primitives";

export function AppUpdateRow() {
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

export function AppUpdateGroup() {
  return (
    <SettingsGroup title={t("settings.update.group")}>
      <If when={isPhone}>
        <SettingsRow label={t("settings.update.currentVersion")}>
          <Text testID="phone-app-version" class="text-[13px] text-muted-foreground">{getAppVersionInfo().version ?? "dev"}</Text>
        </SettingsRow>
      </If>
      <If when={!isPhone}>
        <AppUpdateRow />
      </If>
    </SettingsGroup>
  );
}
