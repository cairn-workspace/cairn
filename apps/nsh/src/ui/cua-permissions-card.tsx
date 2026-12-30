import { effect, Image, type JSX, lifecycle, signal, Text, untracked, View } from "nsh";
import { currentPlatformOs } from "../lib/platform/index";
import cuaDriverIcon from "../../assets/cua-driver.png";
import { installMachineDesktop, openMacPermissionPane } from "../api/cairn-client";
import { t } from "../i18n";
import { resolveCuaDriverState } from "../lib/cua-driver-state";
import {
  bootstrapData,
  hostConfig,
  macPerms,
  refreshBootstrapQuiet,
  refreshMacPerms,
  selfMachineId,
  showToast,
} from "../store/app-store";
import { SystemIcon } from "./icons";
import { MacButton, SettingsGroup, StatusBadge } from "./primitives";
import { RefreshButton } from "./refresh-button";

export function PermissionCardRow(props: {
  variant?: "onboarding" | "settings";
  icon: JSX.Element;
  title: string;
  detail: string;
  last?: boolean;
  children?: JSX.Element;
}) {
  const onboarding = () => props.variant === "onboarding";
  return (
    <View
      class={`flex-row items-center gap-3 ${
        onboarding()
          ? `px-4 py-3.5 ${props.last ? "" : "border-b border-onboard-divider"}`
          : `min-h-[48px] py-2.5 ${props.last ? "" : "border-b-[0.5px] border-hairline"}`
      }`}
    >
      {props.icon}
      <View class="flex-1 min-w-0 gap-0.5">
        <Text
          class={onboarding() ? "text-[15px] font-semibold text-foreground" : "text-[13px] font-medium text-foreground"}
          style={{ numberOfLines: 1 }}
        >
          {props.title}
        </Text>
        <Text
          class={onboarding() ? "text-[12px] text-muted-foreground" : "text-[12px] text-muted-foreground"}
          style={{ numberOfLines: 1 }}
        >
          {props.detail}
        </Text>
      </View>
      <View class="shrink-0 flex-row items-center gap-2">{props.children}</View>
    </View>
  );
}

export function CuaDriverPermissionsCard(props: {
  variant?: "onboarding" | "settings";
  testIdPrefix?: string;
  extraRows?: JSX.Element;
}) {
  const variant = () => props.variant ?? "settings";
  const prefix = () => props.testIdPrefix ?? (variant() === "onboarding" ? "onboard" : "cua");
  const perms = () => macPerms();
  const selfMachine = () => {
    const id = selfMachineId();
    const list = bootstrapData()?.machines ?? [];
    return (id ? list.find((m) => m.id === id) : undefined) ?? list.find((m) => m.kind === "local") ?? null;
  };
  const driverState = () =>
    resolveCuaDriverState({
      os: currentPlatformOs(),
      machinePlatform: selfMachine()?.capabilities?.osPlatform ?? null,
      macPerms: perms(),
      desktop: selfMachine()?.capabilities?.desktop ?? null,
    });
  const checking = signal(false);
  const installPending = signal(false);
  const installError = signal<string | null>(null);

  const runRefresh = () => {
    checking.set(true);
    const task = driverState().showMacTccRows
      ? refreshMacPerms()
      : Promise.all([refreshMacPerms(), refreshBootstrapQuiet()]).then(() => undefined);
    void task.finally(() => checking.set(false));
  };

  const runInstall = async () => {
    if (installPending()) return;
    const host = hostConfig();
    const machine = selfMachine();
    if (!host || !machine || !machine.online) {
      installError.set(t("devices.cua.installNoMachine"));
      return;
    }
    installPending.set(true);
    installError.set(null);
    try {
      await installMachineDesktop(host, machine.id);
      await refreshBootstrapQuiet();
    } catch (err) {
      const msg = err instanceof Error && err.message.trim().length > 0 ? err.message : t("devices.cua.installFailed");
      installError.set(msg);
    } finally {
      installPending.set(false);
    }
  };

  let mountedCheck = false;
  effect(() => {
    const active = lifecycle() === "active";
    if (!active && mountedCheck) return;
    mountedCheck = true;
    untracked(() => {
      void refreshMacPerms();
    });
  });

  const grantPane = async (pane: "accessibility" | "screen", label: string) => {
    const opened = await openMacPermissionPane(pane);
    if (!opened) showToast(t("devices.cua.openSettingsFallback", { label }));
  };

  const iconSize = () => (variant() === "onboarding" ? 36 : 30);
  const installingNow = () => installPending() || driverState().installing;
  const statusLabel = () => {
    if (installingNow()) return t("devices.cua.installing");
    const st = driverState();
    if (!st.installed) return t("devices.cua.notInstalled");
    if (st.ready) return t("devices.cua.ready");
    return t("devices.cua.needsPermission");
  };
  const statusTone = () => {
    if (installingNow()) return "waiting";
    const st = driverState();
    if (!st.installed) return "neutral";
    return st.ready ? "running" : "waiting";
  };
  const primaryDetail = () => {
    if (installingNow()) return t("devices.cua.installingDetail");
    const st = driverState();
    if (st.showMacTccRows) {
      if (st.checked && !st.installed) return t("devices.cua.notInstalledDetail");
      return variant() === "settings" ? t("devices.cua.settingsDetail") : t("devices.cua.onboardingDetail");
    }
    if (st.ready) return t("devices.cua.windowsReadyDetail");
    if (st.platformMode === "windows") return t("devices.cua.windowsMissingDetail");
    return st.detail || t("devices.cua.notInstalledDetail");
  };

  const rows = () => (
    <>
      <PermissionCardRow
        variant={variant()}
        last={!driverState().showMacTccRows && !installError() && !props.extraRows}
        icon={
          <View
            class={`${variant() === "onboarding" ? "h-9 w-9" : "h-8 w-8"} shrink-0 items-center justify-center overflow-hidden rounded-[9px] border-[0.5px] border-hairline bg-white`}
            style={{ borderCurve: "continuous" }}
          >
            <Image
              src={cuaDriverIcon}
              style={{
                width: variant() === "onboarding" ? 35 : 30,
                height: variant() === "onboarding" ? 35 : 30,
              }}
            />
          </View>
        }
        title="CuaDriver"
        detail={primaryDetail()}
      >
        <If when={variant() === "settings"}>
          <RefreshButton
            testID={`${prefix()}-refresh-perms`}
            accessibilityLabel={t("devices.cua.refreshLabel")}
            loading={checking()}
            onPress={runRefresh}
          />
        </If>
        <If when={!driverState().showMacTccRows && (driverState().canInstall || installingNow())}>
          <MacButton
            testID={`${prefix()}-install-cua`}
            disabled={installingNow()}
            onPress={() => void runInstall()}
            label={
              installingNow()
                ? t("devices.cua.installing")
                : installError()
                  ? t("devices.cua.retryInstall")
                  : t("devices.cua.installAction")
            }
          />
        </If>
        <If when={driverState().checked && (!driverState().canInstall || driverState().showMacTccRows || installingNow())}>
          <StatusBadge label={statusLabel()} tone={statusTone()} />
        </If>
      </PermissionCardRow>
      <If when={!driverState().showMacTccRows && Boolean(installError())}>
        <View
          testID={`${prefix()}-install-error`}
          class={`${variant() === "onboarding" ? "px-4 py-2.5" : "py-2"} ${props.extraRows ? "border-b-[0.5px] border-hairline" : ""}`}
        >
          <Text class="text-[12px] text-destructive" style={{ numberOfLines: 2 }}>
            {installError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={driverState().showMacTccRows}>
        <PermissionCardRow
          variant={variant()}
          icon={<SystemIcon name="accessibility" size={iconSize()} fallback="accessibility" />}
          title={t("devices.cua.accessibilityTitle")}
          detail={t("devices.cua.accessibilityDetail")}
        >
          <If when={perms().accessibility}>
            <StatusBadge label={t("devices.cua.granted")} tone="running" />
          </If>
          <If when={!perms().accessibility}>
            <MacButton
              testID={`${prefix()}-grant-accessibility`}
              disabled={!perms().cuaInstalled}
              onPress={() => void grantPane("accessibility", t("devices.cua.accessibilityTitle"))}
              label={t("devices.cua.grantAction")}
            />
          </If>
        </PermissionCardRow>
        <PermissionCardRow
          variant={variant()}
          last={!props.extraRows}
          icon={<SystemIcon name="screenshot" size={iconSize()} fallback="eye" />}
          title={t("devices.cua.screenTitle")}
          detail={t("devices.cua.screenDetail")}
        >
          <If when={perms().screenRecording}>
            <StatusBadge label={t("devices.cua.granted")} tone="running" />
          </If>
          <If when={!perms().screenRecording}>
            <MacButton
              testID={`${prefix()}-grant-screen`}
              disabled={!perms().cuaInstalled}
              onPress={() => void grantPane("screen", t("devices.cua.screenTitle"))}
              label={t("devices.cua.grantAction")}
            />
          </If>
        </PermissionCardRow>
      </If>
      {props.extraRows}
    </>
  );

  if (variant() === "onboarding") {
    return (
      <View
        testID="cua-permissions-card"
        class="w-full rounded-2xl bg-onboard-card border border-onboard-divider overflow-hidden"
      >
        {rows()}
      </View>
    );
  }

  return (
    <View testID="cua-permissions-card">
      <SettingsGroup
        title={t("devices.cua.sectionTitle")}
        note={driverState().checked ? statusLabel() : t("devices.cua.checking")}
      >
        {rows()}
      </SettingsGroup>
    </View>
  );
}
