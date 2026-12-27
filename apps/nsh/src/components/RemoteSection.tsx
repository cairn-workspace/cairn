import { confirmThen } from "./GeneralSection";
import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { formatRelativeAge } from "../lib/format";
import { presentDesktopDevices } from "../lib/paired-devices";
import {
  hostConfig,
  loadSettingsSection,
  settingsCache,
  openNativeMenu,
  removeDevice,
} from "../store/app-store";
import { FoldChevron } from "../ui/fold-chevron";
import { DeviceMark } from "../ui/icons";
import { CopyButton } from "../ui/copy-button";
import { InlineError } from "../ui/feedback";
import { SkeletonRows } from "../ui/loading";
import { SettingsGroup, SettingsRow } from "../ui/primitives";
import { RowMenuButton } from "../ui/settings-parts";
import { RemoteAccessGuideSheet } from "./RemoteAccessGuideSheet";

export const relayGuideOpen = signal(false);

export function RemoteSection() {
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
      <Text testID="remote-access-subtitle" class="px-3.5 text-[12px] text-muted-foreground">
        {t("settings.remote.subtitle")}
      </Text>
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

      <RemoteAccessGuideSheet open={relayGuideOpen()} onClose={() => relayGuideOpen.set(false)} />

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

