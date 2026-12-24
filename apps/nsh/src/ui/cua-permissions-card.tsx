import { effect, Image, type JSX, lifecycle, signal, Text, untracked, View } from "nsh";
import cuaDriverIcon from "../../assets/cua-driver.png";
import { openMacPermissionPane } from "../api/cairn-client";
import { t } from "../i18n";
import { macPerms, refreshMacPerms, showToast } from "../store/app-store";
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
          class={onboarding() ? "text-[14.5px] font-semibold text-foreground" : "text-[13px] font-medium text-foreground"}
          style={{ numberOfLines: 1 }}
        >
          {props.title}
        </Text>
        <Text
          class={onboarding() ? "text-[12.5px] text-muted-foreground" : "text-[12px] text-muted-foreground"}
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
  const canOperate = () => perms().accessibility && perms().screenRecording;
  const checking = signal(false);

  const runRefresh = () => {
    checking.set(true);
    void refreshMacPerms().finally(() => checking.set(false));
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
  const statusLabel = () =>
    !perms().cuaInstalled
      ? t("devices.cua.notInstalled")
      : canOperate()
        ? t("devices.cua.ready")
        : t("devices.cua.needsPermission");
  const statusTone = () => (!perms().cuaInstalled ? "neutral" : canOperate() ? "running" : "waiting");

  const rows = () => (
    <>
      <PermissionCardRow
        variant={variant()}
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
        detail={
          perms().checked && !perms().cuaInstalled
            ? t("devices.cua.notInstalledDetail")
            : variant() === "settings"
              ? t("devices.cua.settingsDetail")
              : t("devices.cua.onboardingDetail")
        }
      >
        <If when={variant() === "settings"}>
          <RefreshButton
            testID={`${prefix()}-refresh-perms`}
            accessibilityLabel={t("devices.cua.refreshLabel")}
            loading={checking()}
            onPress={runRefresh}
          />
        </If>
        <If when={perms().checked}>
          <StatusBadge label={statusLabel()} tone={statusTone()} />
        </If>
      </PermissionCardRow>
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
        note={perms().checked ? statusLabel() : t("devices.cua.checking")}
      >
        {rows()}
      </SettingsGroup>
    </View>
  );
}
