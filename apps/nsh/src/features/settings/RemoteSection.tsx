import { Clipboard, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { formatRelativeAge } from "../../lib/format";
import { presentDesktopDevices } from "../../lib/paired-devices";
import { isLoopbackOrigin } from "../../lib/remote-url";
import {
  dismissMigrationSummary,
  hostConfig,
  lastMigrationSummary,
  showToast,
  loadSettingsSection,
  removeSavedHost,
  savedHosts,
  settingsCache,
  switchingHostId,
  switchToSavedHost,
} from "../../store/app-store";
import { createPairingCodeResult, removeDeviceResult } from "../../store/app-store/settings";
import { CopyButton } from "../../ui/copy-button";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { FoldChevron } from "../../ui/fold-chevron";
import { DeviceMark } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { MacButton, SettingsGroup, SettingsRow, StatusDot } from "../../ui/primitives";
import { RowMenuButton } from "../../ui/settings-parts";
import { confirmThen } from "./GeneralSection";
import { RemoteAccessGuideSheet } from "./RemoteAccessGuideSheet";
import { formatBackupSize } from "./cloud-migration-form";
import { openServerConnectionSheet } from "./ServerConnectionSheet";

export const relayGuideOpen = signal(false);

export function RemoteSection() {
  const showWebSessions = signal(false);
  const showMoreRoutes = signal(false);
  const remoteAction = useFallibleAction<string>();
  const entry = () => settingsCache().remote;
  const here = () => hostConfig()?.source === "this-computer";

  const isCurrentSavedHost = (item: { id: string; url: string | null; source: string }) => {
    const active = hostConfig();
    if (!active) return false;
    if (active.source === "this-computer" || item.source === "this-computer") {
      return active.source === item.source;
    }
    return active.id === item.id || active.url.replace(/\/+$/, "") === (item.url ?? "").replace(/\/+$/, "");
  };

  const routes = () => {
    const raw = (entry()?.data as { routes?: Record<string, unknown> } | undefined)?.routes;
    if (!raw || typeof raw !== "object") return [];
    const list: { kind: string; label: string; url: string }[] = [];
    const formatRouteLabel = (kind: string, explicit?: string) => {
      if (explicit) return explicit;
      if (kind === "tailnet" || kind === "tailscale") return t("settings.remote.routeLabelTailscale");
      if (kind === "lan") return t("settings.remote.routeLabelLan");
      return kind;
    };
    const pushItem = (kind: string, url: string, explicitLabel?: string) => {
      if (!url.startsWith("http") || list.some((existing) => existing.url === url)) return;
      list.push({ kind, label: formatRouteLabel(kind, explicitLabel), url });
    };
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
          const obj = item as { label?: string; kind?: string; url: string };
          pushItem(obj.kind ?? "lan", obj.url, obj.label);
        }
      }
    } else {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string") pushItem(k, v);
        else if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === "string") pushItem(k, item);
            else if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
              const obj = item as { label?: string; kind?: string; url: string };
              pushItem(obj.kind ?? k, obj.url, obj.label);
            }
          }
        }
      }
    }
    if (list.length === 0 && hostConfig()?.url && !isLoopbackOrigin(hostConfig()!.url)) {
      list.push({ kind: "host", label: t("settings.remote.currentServer"), url: hostConfig()!.url });
    }
    const rankOf = (item: { kind: string; url: string }) => {
      const isTailnet = item.kind === "tailnet" || item.kind === "tailscale";
      const isHttps = item.url.startsWith("https://");
      if (isTailnet && isHttps) return 0;
      if (isTailnet) return 1;
      if (item.kind === "lan" && isHttps) return 2;
      if (item.kind === "lan") return 3;
      return 4;
    };
    return [...list].sort((a, b) => rankOf(a) - rankOf(b));
  };

  const partitionedRoutes = () => {
    const all = entry()?.data ? routes() : [];
    const primary: { kind: string; label: string; url: string }[] = [];
    const secondary: { kind: string; label: string; url: string }[] = [];
    const seenPrimaryKinds = new Set<string>();
    for (const item of all) {
      const bucket = item.kind === "tailnet" || item.kind === "tailscale" ? "tailnet" : "lan";
      if (!seenPrimaryKinds.has(bucket) && primary.length < 2) {
        seenPrimaryKinds.add(bucket);
        primary.push(item);
      } else {
        secondary.push(item);
      }
    }
    return { primary, secondary };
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
    <View>
      <Text testID="remote-access-subtitle" class="px-3.5 pb-4 text-[12px] text-muted-foreground">
        {t("settings.remote.subtitle")}
      </Text>
      <InlineErrorSlot
        testID="remote-load-error"
        message={entry()?.error ? t("settings.im.loadError") : null}
        detail={entry()?.error || undefined}
        onRetry={() => void loadSettingsSection("remote", { force: true })}
        class="pb-4"
      />
      <View class="gap-4">

      <If when={lastMigrationSummary()}>
        {(summary) => (
          <SettingsGroup title={t("settings.server.summaryTitle")}>
            <View testID="migration-summary-card" class="gap-2.5 py-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    {t("settings.server.summaryTarget", { origin: summary().targetOrigin })}
                  </Text>
                  <If when={summary().bootstrapped && summary().healthVerified}>
                    <Text class="text-[12px] text-muted-foreground">
                      {t("settings.server.summaryHealthVerified")}
                    </Text>
                  </If>
                  <Text class="text-[12px] text-muted-foreground">
                    {summary().localDataDeleted
                      ? t("settings.server.summaryLocalCleaned")
                      : t("settings.server.summaryLocalPreserved")}
                  </Text>
                  <If when={summary().targetRunnerBootstrapped === true}>
                    <Text testID="migration-summary-target-runner" class="text-[12px] text-muted-foreground">
                      {t("settings.server.summaryTargetRunnerReady")}
                    </Text>
                  </If>
                  <If when={summary().targetRunnerBootstrapped === false && Boolean(summary().targetRunnerError)}>
                    <Text testID="migration-summary-target-runner-error" class="text-[12px] text-status-waiting">
                      {t("settings.server.summaryTargetRunnerFailed", { error: summary().targetRunnerError ?? "" })}
                    </Text>
                  </If>
                  <If when={(summary().repointedRunners?.length ?? 0) > 0}>
                    <Text testID="migration-summary-repointed" class="text-[12px] text-muted-foreground">
                      {t("settings.server.summaryRepointed", {
                        delivered: (summary().repointedRunners ?? []).filter((r) => r.delivered).length,
                        total: summary().repointedRunners?.length ?? 0,
                      })}
                    </Text>
                  </If>
                </View>
                <MacButton testID="migration-summary-dismiss" label={t("settings.server.summaryDismiss")} onPress={dismissMigrationSummary} />
              </View>
              <If when={summary().localBackup}>
                {(backup) => (
                  <View testID="migration-summary-backup" class="flex-row items-center justify-between gap-2 pt-2 border-t-[0.5px] border-hairline">
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-[12px] font-medium text-foreground">{t("settings.server.summaryBackupLabel")}</Text>
                      <Text class="text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>{backup().path}</Text>
                      <Text class="text-[11px] text-muted-foreground">
                        {t("settings.server.summaryBackupMeta", { size: formatBackupSize(backup().bytes), sha: backup().sha256.slice(0, 12) })}
                      </Text>
                    </View>
                    <MacButton
                      testID="migration-copy-backup-path"
                      label={t("settings.server.summaryCopy")}
                      onPress={() => {
                        void Clipboard.writeText(backup().path);
                        showToast(t("settings.server.summaryCopied"), { tone: "ok" });
                      }}
                    />
                  </View>
                )}
              </If>
              <If when={summary().litestream}>
                {(ls) => (
                  <View testID="migration-summary-litestream" class="gap-1.5 pt-2 border-t-[0.5px] border-hairline">
                    <Text class="text-[12px] text-muted-foreground">
                      {ls().enabled && ls().bucket
                        ? t("settings.server.summaryLitestreamEnabled", { bucket: ls().bucket!, timer: ls().restoreDrillTimer })
                        : t("settings.server.summaryLitestreamOff")}
                    </Text>
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-[12px] font-medium text-foreground">{t("settings.server.summaryRecoveryLabel")}</Text>
                        <Text class="text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 2 }}>{ls().recoveryCommand}</Text>
                      </View>
                      <MacButton
                        testID="migration-copy-recovery-cmd"
                        label={t("settings.server.summaryCopy")}
                        onPress={() => {
                          void Clipboard.writeText(ls().recoveryCommand);
                          showToast(t("settings.server.summaryCopied"), { tone: "ok" });
                        }}
                      />
                    </View>
                  </View>
                )}
              </If>
            </View>
          </SettingsGroup>
        )}
      </If>
      <SettingsGroup title={t("settings.remote.serverGroup")}>
        <View testID="connection-current-server" class="min-h-[52px] flex-row items-center gap-3 py-2.5 border-b-[0.5px] border-hairline last:border-b-0">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {here() ? t("settings.account.dataLocal") : t("settings.remote.currentServer")}
              </Text>
            </View>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {here() ? t("settings.account.dataLocalDesc") : (hostConfig()?.url ?? t("settings.account.disconnected"))}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={here()}>
              <MacButton
                testID="move-to-server-btn"
                label={t("settings.account.moveBtn")}
                onPress={() => openServerConnectionSheet("move")}
              />
            </If>
            <MacButton
              testID="switch-server-btn"
              label={t("settings.account.switchBtn")}
              onPress={() => openServerConnectionSheet("switch")}
            />
          </View>
        </View>
        <If when={savedHosts().length > 1}>
          <View testID="saved-hosts-list">
            <Each of={savedHosts()} key={(h) => h.id}>
              {(item) => {
                const current = () => isCurrentSavedHost(item());
                return (
                  <View
                    testID={`saved-host-${item().id}`}
                    class="min-h-[46px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0"
                  >
                    <StatusDot tone={current() ? "running" : "neutral"} size={7} />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                        {item().name}
                      </Text>
                      <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {item().source === "this-computer" ? t("settings.account.savedLocal") : item().url}
                      </Text>
                    </View>
                    <If when={current()}>
                      <Text class="text-[12px] text-muted-foreground">{t("settings.account.current")}</Text>
                    </If>
                    <If when={!current()}>
                      <View class="flex-row items-center gap-2 shrink-0">
                        <MacButton
                          testID={`switch-saved-host-${item().id}`}
                          label={t("settings.account.switch")}
                          busy={switchingHostId() === item().id}
                          disabled={switchingHostId() !== null && switchingHostId() !== item().id}
                          onPress={() => void switchToSavedHost(item().id)}
                        />
                        <MacButton
                          testID={`remove-saved-host-${item().id}`}
                          label={t("settings.account.remove")}
                          busy={remoteAction.pendingKey() === `remove-host:${item().id}`}
                          disabled={switchingHostId() !== null || remoteAction.pending()}
                          onPress={() =>
                            void remoteAction.run(
                              async () => {
                                await removeSavedHost(item().id);
                                return { ok: true };
                              },
                              {
                                key: `remove-host:${item().id}`,
                                fallbackError: t("settings.account.removeHostFailed"),
                              },
                            )
                          }
                        />
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </SettingsGroup>

      <SettingsGroup title={t("settings.remote.routesGroup")}>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.remote.loadingRoutes")} count={1} icon={false} />
        </If>
        <If when={Boolean(entry()?.data) && routes().length === 0}>
          <SettingsRow label={t("settings.remote.noRoutes")} description={t("settings.remote.noRoutesDesc")} />
        </If>
        <Each of={partitionedRoutes().primary} key={(r) => `${r.label}:${r.url}`}>
          {(r) => (
            <SettingsRow label={r().url} description={r().label}>
              <CopyButton testID={`copy-route-${r().label}`} text={() => r().url} label={t("settings.remote.copyUrl")} copiedLabel={t("settings.remote.copiedUrl")} />
            </SettingsRow>
          )}
        </Each>
        <If when={partitionedRoutes().secondary.length > 0}>
          <View class="border-b-[0.5px] border-hairline py-2">
            <Button
              testID="remote-more-routes-toggle"
              onPress={() => showMoreRoutes.update((v) => !v)}
              class="flex-row items-center gap-1.5 self-start py-0.5"
            >
              <FoldChevron open={showMoreRoutes()} />
              <Text class="text-[12px] text-muted-foreground">
                {t("settings.remote.moreRoutes", { count: partitionedRoutes().secondary.length })}
              </Text>
            </Button>
          </View>
          <If when={showMoreRoutes()}>
            <Each of={partitionedRoutes().secondary} key={(r) => `${r.label}:${r.url}`}>
              {(r) => (
                <SettingsRow label={r().url} description={r().label}>
                  <CopyButton testID={`copy-route-${r().label}`} text={() => r().url} label={t("settings.remote.copyUrl")} copiedLabel={t("settings.remote.copiedUrl")} />
                </SettingsRow>
              )}
            </Each>
          </If>
        </If>
        <SettingsRow label={t("settings.remote.guideRow")} description={t("settings.remote.guideRowDesc")}>
          <MacButton
            testID="remote-access-guide-btn"
            label={t("settings.remote.relayMenuLabel")}
            onPress={() => relayGuideOpen.set(true)}
          />
        </SettingsRow>
      </SettingsGroup>

      <RemoteAccessGuideSheet open={relayGuideOpen()} onClose={() => relayGuideOpen.set(false)} />

      <SettingsGroup title={entry()?.data ? t("settings.remote.pairedGroupCount", { count: presented().devices.length }) : t("settings.remote.pairedGroup")}>
        <SettingsRow label={t("settings.remote.addDeviceRow")} description={t("settings.remote.addDeviceDesc")}>
          <MacButton
            testID="remote-add-device-btn"
            label={t("settings.remote.pairMenuLabel")}
            busy={remoteAction.pendingKey() === "pair"}
            disabled={remoteAction.pending()}
            onPress={() =>
              void remoteAction.run(() => createPairingCodeResult(), {
                key: "pair",
                fallbackError: t("storeSettings.pairingCodeFailed"),
              })
            }
          />
        </SettingsRow>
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
                  menu={() => [
                    {
                      label: t("settings.remote.removeDevice"),
                      disabled: remoteAction.pending(),
                      onSelect: () =>
                        void confirmThen(
                          t("settings.remote.removeDeviceTitle", { name: d().name }),
                          d().pairings > 1
                            ? t("settings.remote.removeDeviceMulti", { count: d().pairings })
                            : t("settings.remote.removeDeviceSingle"),
                          t("settings.remote.remove"),
                          () =>
                            remoteAction.run(() => removeDeviceResult(d().ids), {
                              key: `remove-device:${d().ids[0]}`,
                              fallbackError: t("storeSettings.removeDeviceFailed"),
                            }),
                        ),
                    },
                  ]}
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
      <InlineErrorSlot
        compact
        slotTestID="remote-action-error-slot"
        testID="remote-action-error"
        message={remoteAction.error()}
        onDismiss={remoteAction.clearError}
      />
      </View>
    </View>
  );
}
