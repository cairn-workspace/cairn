import { openUrl, signal, Text, View } from "nsh";
import type { OwnBrowserState, OwnBrowserStatus } from "../../../../../packages/shared/src/protocol/own-browser";
import { checkMachineOwnBrowser } from "../../api/auth-and-machines";
import type { CairnMachine } from "../../api/types";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { isMobileOrSimulatorMachine, machineOwnBrowserStatus } from "../../lib/local-capabilities";
import { orderMachines } from "../../lib/machine-surfaces";
import { isMobileDevice } from "../../lib/mobile-device";
import { hostConfig, refreshBootstrapQuiet } from "../../store/app-store";
import { Icon, MachineMark } from "../../ui/icons";
import { MacButton, SettingsGroup, SettingsPressRow, StatusBadge } from "../../ui/primitives";
import { BackButton } from "../../ui/top-bar";
import { TABULAR_STYLE } from "../../ui/typography-tokens";

function stateBadge(state: OwnBrowserState): {
  readonly label: string;
  readonly tone: "running" | "waiting" | "error" | "neutral";
} {
  switch (state) {
    case "connected":
      return { label: t("machinesSec.browserStateConnected"), tone: "running" };
    case "pairing":
      return { label: t("machinesSec.browserStatePairing"), tone: "waiting" };
    case "paused":
      return { label: t("machinesSec.browserStatePaused"), tone: "waiting" };
    case "disconnected":
      return { label: t("machinesSec.browserStateDisconnected"), tone: "neutral" };
    case "not_installed":
      return { label: t("machinesSec.browserStateNotInstalled"), tone: "neutral" };
    case "unknown":
      return { label: t("machinesSec.browserStateUnknown"), tone: "neutral" };
  }
}

function stateDetail(status: OwnBrowserStatus): string {
  switch (status.state) {
    case "connected":
      return t("machinesSec.browserDetailConnected");
    case "pairing":
      return t("machinesSec.browserDetailPairing");
    case "paused":
      return t("machinesSec.browserDetailPaused");
    case "disconnected":
      return t("machinesSec.browserDetailDisconnected");
    case "not_installed":
      return t("machinesSec.browserDetailNotInstalled");
    case "unknown":
      return status.detail ?? t("machinesSec.browserDetailUnknown");
  }
}

export function OwnBrowserSettingsView(props: {
  machines: readonly CairnMachine[];
  extensionUrl: string;
  onBack: () => void;
}) {
  const desktopMachines = () =>
    orderMachines(props.machines).filter((m) => !isMobileDevice(m) && !isMobileOrSimulatorMachine(m));
  const selectedId = signal<string | null>(null);
  const recheckingId = signal<string | null>(null);

  const activeMachine = () => {
    const items = desktopMachines();
    const chosen = selectedId();
    return items.find((m) => m.id === chosen) ?? items[0] ?? null;
  };

  const handleRecheck = async (machineId: string) => {
    const host = hostConfig();
    if (!host || recheckingId()) return;
    recheckingId.set(machineId);
    try {
      await checkMachineOwnBrowser(host, machineId);
      await refreshBootstrapQuiet();
    } catch {
    } finally {
      recheckingId.set(null);
    }
  };

  return (
    <View testID="browser-mcp-submenu" class="gap-4">
      <View class="flex-row items-center gap-2">
        <BackButton testID="browser-mcp-back" label={t("machinesSec.backLabel")} onPress={props.onBack} />
        <Text class="text-[14px] font-semibold text-foreground">{t("machinesSec.browserMcpTitle")}</Text>
      </View>

      <If
        when={desktopMachines().length > 0}
        fallback={
          <SettingsGroup title={t("machinesSec.browserMachinesGroup")}>
            <View class="py-3">
              <Text class="text-[12px] text-muted-foreground">{t("machinesSec.browserNoMachines")}</Text>
            </View>
          </SettingsGroup>
        }
      >
        <SettingsGroup title={t("machinesSec.browserMachinesGroup")}>
          <Each items={desktopMachines} key={(m) => m.id}>
            {(machine) => {
              const status = () => machineOwnBrowserStatus(machine());
              const badge = () => stateBadge(status().state);
              const isSelected = () => activeMachine()?.id === machine().id;
              return (
                <SettingsPressRow
                  testID={`browser-mcp-machine-${machine().id}`}
                  onPress={() => selectedId.set(machine().id)}
                >
                  <View class="min-h-[44px] flex-1 flex-row items-center justify-between gap-3 py-1.5">
                    <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                      <MachineMark machine={machine()} size={18} />
                      <Text class="truncate text-[13px] font-medium text-foreground">
                        {deviceName(machine())}
                      </Text>
                    </View>
                    <View class="shrink-0 flex-row items-center gap-2">
                      <StatusBadge label={badge().label} tone={badge().tone} />
                      <If when={isSelected()}>
                        <Icon name="check" size={14} tone="fg" />
                      </If>
                    </View>
                  </View>
                </SettingsPressRow>
              );
            }}
          </Each>
        </SettingsGroup>

        <If when={activeMachine()}>
          {(machine) => {
            const status = () => machineOwnBrowserStatus(machine());
            const badge = () => stateBadge(status().state);
            const busy = () => recheckingId() === machine().id;
            return (
              <SettingsGroup title={deviceName(machine())}>
                <View testID="browser-mcp-detail" class="items-start gap-3 py-3">
                  <View class="flex-row items-center gap-2">
                    <StatusBadge label={badge().label} tone={badge().tone} />
                  </View>
                  <Text class="text-left text-[12px] leading-[18px] text-muted-foreground">
                    {stateDetail(status())}
                  </Text>
                  <If when={status().state === "pairing" && status().pairingCode}>
                    {(code) => (
                      <View
                        testID="browser-mcp-pairing-code"
                        class="items-start gap-1 rounded-[10px] border-[0.5px] border-border bg-secondary px-3 py-2"
                        style={{ borderCurve: "continuous" }}
                      >
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          {t("machinesSec.browserPairingCode")}
                        </Text>
                        <Text
                          class="text-[18px] font-semibold tracking-[2px] text-foreground"
                          style={TABULAR_STYLE}
                        >
                          {code()}
                        </Text>
                      </View>
                    )}
                  </If>
                  <View class="flex-row items-center gap-2">
                    <MacButton
                      testID="browser-mcp-recheck-btn"
                      label={busy() ? t("machinesSec.browserRechecking") : t("machinesSec.browserRecheck")}
                      disabled={!machine().online || busy()}
                      onPress={() => void handleRecheck(machine().id)}
                    />
                    <MacButton
                      testID="browser-mcp-install-btn"
                      label={
                        status().state === "connected"
                          ? t("machinesSec.browserExtensions")
                          : t("machinesSec.browserInstall")
                      }
                      onPress={() => void openUrl(props.extensionUrl)}
                    />
                  </View>
                </View>
              </SettingsGroup>
            );
          }}
        </If>
      </If>
    </View>
  );
}
