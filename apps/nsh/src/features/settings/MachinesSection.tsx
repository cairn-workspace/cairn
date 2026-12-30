import { InstallProgressLine } from "../shell/InstallProgressLine";
import { openCairnDocs } from "../../lib/docs-links";
import { fieldWidth } from "../../lib/phone";
import { t } from "../../i18n";
import { cleanup, effect, openUrl, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import browserMcpIcon from "../../../assets/browser-mcp.svg";
import iphoneUseIcon from "../../../assets/iphone-use.png";
import mobileMcpIcon from "../../../assets/mobile-mcp.svg";
import {
  confirmMachineEnrollment,
  fetchLanHosts,
  fetchRunnerInstallRoutes,
  fetchTailnetPeers,
  type LanHostInfo,
  startTailnetBootstrapJob,
  type TailnetPeerInfo,
} from "../../api/cairn-client";
import type { CairnMachine } from "../../api/types";
import { MachinesEmptyOrLoading, machineCollectionState } from "../shell/AsyncCollection";
import { accountDisplay } from "../../lib/accounts";
import { deviceName, machineActivity, nbUnit, providerName, versionNumber } from "../../lib/format";
import { machineOfflineCheckHint } from "../../lib/machine-offline";
import { machineSubtitleLine } from "../../lib/machine-subtitle";
import {
  buildStdioConnectorBody,
  describeBrowserCapability,
  findConnectedPreset,
  formatStdioArgs,
  localMcpPresetsForOs,
  type LocalMcpPreset,
  parseConnectedLocalMcps,
} from "../../lib/local-capabilities";
import { collectRunnerInstallOrigins, type RunnerInstallCandidate } from "../../lib/remote-url";
import { linuxDistroLabel } from "../../lib/system-icons";
import { PUBLISHED_PACKAGES } from "../../../../../packages/shared/src/ui-tokens/brand";
import { MANAGED_UPDATE_RUNTIMES } from "../../../../../packages/shared/src/models/model-source";
import {
  bootstrapData,
  checkMachineRuntimeUpdates,
  computers,
  connectLocalMcp,
  refreshBootstrapQuiet,
  requestQuotaEnsureFresh,
  dropMachineAccount,
  hostConfig,
  loadSettingsSection,
  openSettings,
  removeMachine,
  selfMachineId,
  settingsCache,
  selectedMachineId,
  setDefaultMachine,
  settingDefaultMachineId,
  settingsMachineId,
  toggleMachineAcceptDispatch,
  togglingMachineDispatch,
  renameMachineAccount,
  showToast,
  traceLocale,
  updateAllMachineRuntimes,
  updateMachineRuntime,
} from "../../store/app-store";
import { removeAppResult } from "../../store/app-store/settings";
import { ClippedText } from "../../ui/clipped-text";
import { CopyButton } from "../../ui/copy-button";
import { CuaDriverPermissionsCard } from "../../ui/cua-permissions-card";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon, MachineMark, Mark, SourceMark } from "../../ui/icons";
import { SegmentedControl } from "../../ui/option-row";
import { GlassIconButton, GlassPillGroup, MacButton, PopoverDetailRow, PopUpButton, SettingsGroup, SettingsPressRow, SettingsRow, StatusBadge, StatusDot } from "../../ui/primitives";
import { ToggleSwitch } from "../../ui/settings-parts";
import { BackButton } from "../../ui/top-bar";
import { RefreshButton } from "../../ui/refresh-button";
import { useFallibleAction } from "../../ui/fallible-action";
import { SHEET_INPUT } from "../../ui/fields";
import { FormSheet, GithubLinkButton, RowMenuButton, SheetCard, SheetRow } from "../../ui/settings-parts";
import { TABULAR_STYLE } from "../../ui/typography-tokens";


function machineSpecLine(machine: CairnMachine): string {
  const cap = machine.capabilities;
  const hardware = cap?.hardware;
  const os =
    cap?.osPlatform === "darwin"
      ? "macOS"
      : cap?.osPlatform === "linux"
        ? linuxDistroLabel(cap?.osDistribution)
        : cap?.osPlatform === "windows"
          ? "Windows"
          : cap?.osPlatform === "ios"
            ? "iOS"
            : cap?.osPlatform === "android"
              ? "Android"
              : cap?.osPlatform;
  return [
    os,
    cap?.arch,
    hardware?.cpuCores ? t("machinesSec.cpuCores", { cores: hardware.cpuCores }) : "",
    hardware?.memoryTotalMb ? nbUnit(Math.max(1, Math.round(hardware.memoryTotalMb / 1024)), "GB") : "",
    hardware?.diskFreeMb !== undefined ? t("machinesSec.diskFree", { gb: Number((hardware.diskFreeMb / 1024).toFixed(0)) }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

async function confirmRemoveMachine(machine: CairnMachine, onDone: () => void) {
  const name = deviceName(machine);
  const answer = await AlertDialog.show({
    title: t("machinesSec.removeTitle", { name }),
    description: t("machinesSec.removeDesc"),
    actions: [
      { id: "cancel", label: t("machinesSec.cancel"), role: "cancel" },
      { id: "remove", label: t("machinesSec.remove"), role: "destructive" },
    ],
  });
  if (answer.action === "remove") {
    const ok = await removeMachine(machine.id, name);
    if (ok) onDone();
  }
}

function LocalMcpIcon(props: { id: LocalMcpPreset["id"]; size?: number }) {
  const box = () => props.size ?? 32;
  if (props.id === "iphone-use") {
    return (
      <View
        class="shrink-0 items-center justify-center overflow-hidden rounded-[9px]"
        style={{ width: box(), height: box(), borderCurve: "continuous" }}
      >
        <Mark src={iphoneUseIcon} style={{ width: box(), height: box() }} />
      </View>
    );
  }
  const inner = () => Math.round(box() * 0.64);
  return (
    <View
      class="shrink-0 items-center justify-center rounded-[9px] border-[0.5px] border-hairline bg-white"
      style={{ width: box(), height: box(), borderCurve: "continuous" }}
    >
      <Mark src={mobileMcpIcon} style={{ width: inner(), height: inner() }} />
    </View>
  );
}

const addOpen = signal(false);
const refreshing = signal(false);

const refreshAll = async () => {
  refreshing.set(true);
  try {
    requestQuotaEnsureFresh("manual", "manual_refresh");
    await refreshBootstrapQuiet();
  } finally {
    refreshing.set(false);
  }
};

export function MachinesPageActions() {
  return (
    <GlassPillGroup>
      <GlassIconButton
        testID="machines-refresh"
        icon="refresh"
        accessibilityLabel={t("machinesSec.refreshLabel")}
        tooltip={t("machinesSec.refreshLabel")}
        tooltipPlacement="bottom"
        loading={refreshing()}
        onPress={() => void refreshAll()}
      />
      <GlassIconButton testID="machines-add-btn" icon="plus" accessibilityLabel={t("machinesSec.addLabel")} tooltip={t("machinesSec.addLabel")} tooltipPlacement="bottom" onPress={() => addOpen.set(true)} />
    </GlassPillGroup>
  );
}

function onlineNote(machines: readonly CairnMachine[]): string {
  const online = machines.filter((m) => m.online).length;
  return online === machines.length
    ? t("machinesSec.onlineAll", { online })
    : t("machinesSec.onlineMixed", { online, offline: machines.length - online });
}

export function MachinesSection(props: { onManageAccounts: () => void }) {
  const list = () => bootstrapData()?.machines ?? [];
  const checkingUpdates = signal(false);
  const updatingRuntime = signal("");
  const updatingAll = signal(false);
  const addTab = signal<"desktop" | "tailnet" | "cli">("desktop");
  const resolvingRoute = signal(false);
  const candidates = signal<RunnerInstallCandidate[]>([]);
  const pickedOrigin = signal("");
  const lanHosts = signal<LanHostInfo[]>([]);
  const tailnetState = signal("");
  const tailnetPeers = signal<TailnetPeerInfo[]>([]);
  const tailnetLoading = signal(false);
  const bootstrappingPeerId = signal("");
  const approveCode = signal("");
  const approvingCode = signal(false);
  const renameAcc = signal<{ hostId: string; vendor: string; accountId: string; initial: string } | null>(null);
  const renameValue = signal("");
  const renameAccAction = useFallibleAction({ resetOn: () => [renameAcc()?.accountId, renameValue()] });
  const localMcpRemoveAction = useFallibleAction<string>();
  const mcpPreset = signal<LocalMcpPreset | null>(null);
  const mcpLabel = signal("");
  const mcpCommand = signal("");
  const mcpArgs = signal("");
  const mcpAction = useFallibleAction({ resetOn: () => [mcpPreset()?.slug, mcpLabel(), mcpCommand(), mcpArgs()] });

  const connectors = () => parseConnectedLocalMcps(settingsCache().apps?.data);
  const visiblePresets = () => localMcpPresetsForOs();
  const browserCap = () =>
    describeBrowserCapability({
      machines: list(),
      computers: computers(),
      selfMachineId: selfMachineId(),
    });

  effect(() => {
    const entry = settingsCache().apps;
    if (!entry?.data && !entry?.loading && !entry?.error) {
      untracked(() => {
        void loadSettingsSection("apps");
      });
    }
  });

  const openLocalMcp = (preset: LocalMcpPreset) => {
    mcpPreset.set(preset);
    mcpLabel.set(preset.name);
    mcpCommand.set(preset.command);
    mcpArgs.set(formatStdioArgs(preset.args));
  };

  const closeLocalMcp = () => {
    mcpPreset.set(null);
    mcpLabel.set("");
    mcpCommand.set("");
    mcpArgs.set("");
    mcpAction.clearError();
  };

  const submitLocalMcp = async () => {
    const preset = mcpPreset();
    if (!preset || !mcpLabel().trim() || !mcpCommand().trim()) return;
    const ok = await mcpAction.run(
      () =>
        connectLocalMcp(
          buildStdioConnectorBody({
            slug: preset.slug,
            label: mcpLabel(),
            command: mcpCommand(),
            argsText: mcpArgs(),
          }),
        ),
      { fallbackError: t("storeSettings.connectMcpFailed", { label: mcpLabel() }) },
    );
    if (ok) closeLocalMcp();
  };

  const confirmRemoveLocalMcp = async (id: string, label: string) => {
    const answer = await AlertDialog.show({
      title: t("machinesSec.removeMcpTitle", { label }),
      description: t("machinesSec.removeMcpDesc"),
      actions: [
        { id: "cancel", label: t("machinesSec.cancel"), role: "cancel" },
        { id: "delete", label: t("machinesSec.remove"), role: "destructive" },
      ],
    });
    if (answer.action === "delete") {
      await localMcpRemoveAction.run(() => removeAppResult(id), {
        key: id,
        fallbackError: t("storeSettings.removeFailed"),
      });
    }
  };

  const loadTailnet = (showSpinner = true) => {
    const host = hostConfig();
    if (!host) return;
    if (showSpinner) tailnetLoading.set(true);
    void fetchTailnetPeers(host)
      .then((res) => {
        tailnetState.set(res.state);
        tailnetPeers.set(res.peers);
      })
      .catch(() => {
        tailnetState.set("unavailable");
        tailnetPeers.set([]);
      })
      .finally(() => tailnetLoading.set(false));
  };

  const prepareAdd = () => {
    const initial = collectRunnerInstallOrigins({ hostUrl: hostConfig()?.url });
    candidates.set(initial);
    pickedOrigin.set(initial[0]?.origin ?? "");
    addTab.set("desktop");
    approveCode.set("");
    lanHosts.set([]);
    const host = hostConfig();
    if (!host) return;
    resolvingRoute.set(true);
    void fetchRunnerInstallRoutes(host)
      .then((res) => {
        const next = collectRunnerInstallOrigins({
          hostUrl: host.url,
          tailscale: res.tailscale
            ? {
                state: (res.tailscale.state ?? "off") as "ready" | "off",
                url: res.tailscale.url ?? null,
              }
            : null,
          routes: res.routes,
        });
        candidates.set(next);
        if (!next.some((c) => c.origin === pickedOrigin())) {
          pickedOrigin.set(next[0]?.origin ?? "");
        }
      })
      .finally(() => resolvingRoute.set(false));
    void fetchLanHosts(host).then((hosts) => lanHosts.set(hosts));
    loadTailnet(false);
  };

  const activeCandidate = () =>
    candidates().find((c) => c.origin === pickedOrigin()) ?? candidates()[0] ?? null;
  const activeOrigin = () => activeCandidate()?.origin ?? "";
  const installCmd = () => {
    const origin = activeOrigin();
    return origin ? `curl -fsSL ${origin}/install-runner.sh | sh` : "";
  };
  const startCmd = () => {
    const origin = activeOrigin();
    return origin ? `${PUBLISHED_PACKAGES.cli.command} start --server ${origin}` : "";
  };
  const submitApproveCode = async () => {
    const host = hostConfig();
    const cleaned = approveCode().trim().toUpperCase();
    if (!host || cleaned.replace(/[\s-]/g, "").length !== 8) return;
    approvingCode.set(true);
    try {
      await confirmMachineEnrollment(host, { code: cleaned });
      approveCode.set("");
      showToast(t("machinesSec.approvedToast"));
      void refreshBootstrapQuiet();
    } catch (err) {
      showToast(t("machinesSec.approveFailed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      approvingCode.set(false);
    }
  };
  const bootstrapPeer = async (peer: TailnetPeerInfo) => {
    const host = hostConfig();
    if (!host) return;
    bootstrappingPeerId.set(peer.id);
    try {
      await startTailnetBootstrapJob(host, { peerId: peer.id });
      showToast(t("machinesSec.connectStarted", { name: peer.name }));
      loadTailnet(false);
    } catch (err) {
      showToast(t("machinesSec.connectFailed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      bootstrappingPeerId.set("");
    }
  };
  const canUpdateRuntime = (runtime: string) =>
    (MANAGED_UPDATE_RUNTIMES as readonly string[]).includes(runtime);

  const selected = () => list().find((m) => m.id === settingsMachineId()) ?? null;

  effect(() => {
    if (addOpen()) untracked(prepareAdd);
  });
  cleanup(() => addOpen.set(false));

  const runCheckUpdates = async (machineId: string) => {
    checkingUpdates.set(true);
    try {
      await checkMachineRuntimeUpdates(machineId);
    } finally {
      checkingUpdates.set(false);
    }
  };

  const runUpdateRuntime = async (machineId: string, runtime: string) => {
    updatingRuntime.set(`${machineId}:${runtime}`);
    try {
      await updateMachineRuntime(machineId, runtime);
    } finally {
      updatingRuntime.set("");
    }
  };

  const runUpdateAll = async (machineId: string, runtimes: readonly string[]) => {
    updatingAll.set(true);
    try {
      await updateAllMachineRuntimes(machineId, runtimes);
    } finally {
      updatingAll.set(false);
    }
  };

  const submitRename = async () => {
    const target = renameAcc();
    if (!target) return;
    const next = (renameValue().trim() || target.initial).trim();
    if (!next) return;
    const ok = await renameAccAction.run(
      async () => {
        const saved = await renameMachineAccount(target.hostId, target.vendor, target.accountId, next);
        return saved ? { ok: true } : { ok: false, error: t("models.renameFailed") };
      },
      { fallbackError: t("models.renameFailed") },
    );
    if (ok) {
      renameValue.set("");
      renameAcc.set(null);
    }
  };

  return (
    <View testID="settings-machines-section" class="gap-4">
      <If when={!selected()}>
        <MachinesEmptyOrLoading state={machineCollectionState(list().length)} onAdd={() => addOpen.set(true)} />

        <If when={list().length > 0}>
          <SettingsGroup title={t("machinesSec.connectedGroup")} note={onlineNote(list())}>
            <Each of={list()} key={(m) => m.id}>
              {(m, index) => {
                const spec = () => machineSpecLine(m());
                return (
                  <SettingsPressRow
                    testID={`inspect-${m().id}`}
                    last={index() === list().length - 1}
                    onPress={() => settingsMachineId.set(m().id)}
                  >
                    <MachineMark machine={m()} size={30} />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-2">
                        <ClippedText class="text-[13px] font-medium text-foreground" text={deviceName(m())} />
                        <If when={m().id === selectedMachineId()}>
                          <StatusBadge label={t("machinesSec.defaultRunner")} tone="running" />
                        </If>
                        <If when={m().acceptsAutoDispatch === false}>
                          <Text class="text-[11px] text-status-waiting">{t("machinesSec.pausedDispatch")}</Text>
                        </If>
                      </View>
                      <If when={Boolean(machineSubtitleLine({ title: deviceName(m()), spec: spec(), hostname: m().hostname, id: m().id }))}><Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>{machineSubtitleLine({ title: deviceName(m()), spec: spec(), hostname: m().hostname, id: m().id })}</Text></If>
                      <If when={!m().online && Boolean(machineOfflineCheckHint(m().offlineReason))}>
                        <Text testID={`machine-offline-hint-${m().id}`} class="text-[11px] text-muted-foreground">
                          {machineOfflineCheckHint(m().offlineReason)}
                        </Text>
                      </If>
                    </View>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <StatusDot tone={m().online ? "running" : m().starting ? "waiting" : "neutral"} size={7} />
                      <Text testID={`machine-status-${m().id}`} class="text-[12px] text-muted-foreground">
                        {m().starting && !m().online ? t("machinesSec.starting") : machineActivity(m())}
                      </Text>
                    </View>
                    <RowMenuButton
                      testID={`machine-menu-${m().id}`}
                      accessibilityLabel={t("machinesSec.moreActions", { name: deviceName(m()) })}
                      menu={() => [
                        { label: t("machinesSec.viewDetails"), onSelect: () => settingsMachineId.set(m().id) },
                        { type: "separator" },
                        {
                          label: t("machinesSec.removeDeviceEllipsis"),
                          destructive: true,
                          onSelect: () => void confirmRemoveMachine(m(), () => {}),
                        },
                      ]}
                    />
                    <Icon name="chevron-right" size={16} tone="muted" />
                  </SettingsPressRow>
                );
              }}
            </Each>
          </SettingsGroup>
        </If>

        <CuaDriverPermissionsCard variant="settings" testIdPrefix="cua" />

        <View testID="browser-control-section">
          <SettingsGroup title={t("machinesSec.browserGroup")}>
            <View class="min-h-[52px] flex-row items-center gap-3 py-2.5">
              <View
                class="h-8 w-8 shrink-0 items-center justify-center rounded-[9px] border-[0.5px] border-hairline bg-white"
                style={{ borderCurve: "continuous" }}
              >
                <Mark src={browserMcpIcon} style={{ width: 22, height: 22 }} />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.browserMcpTitle")}</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {browserCap().ownChromeReady
                    ? t("machinesSec.browserReadyDesc")
                    : t("machinesSec.browserPendingDesc")}
                </Text>
              </View>
              <View class="shrink-0 flex-row items-center gap-2">
                <StatusBadge
                  label={browserCap().ownChromeReady ? t("machinesSec.browserReady") : t("machinesSec.browserPending")}
                  tone={browserCap().ownChromeReady ? "running" : "neutral"}
                />
                <MacButton
                  testID="browser-mcp-install-btn"
                  label={browserCap().ownChromeReady ? t("machinesSec.browserExtensions") : t("machinesSec.browserInstall")}
                  onPress={() => void openUrl(browserCap().extensionUrl)}
                />
              </View>
            </View>
          </SettingsGroup>
        </View>

        <View testID="mobile-control-section">
          <SettingsGroup title={t("machinesSec.mobileGroup")} note={t("machinesSec.mobileNote")}>
            <Each of={visiblePresets()} key={(p) => p.id}>
              {(preset, index) => {
                const connected = () => findConnectedPreset(connectors(), preset());
                const cmdPreview = () => [preset().command, ...preset().args].filter(Boolean).join(" ");
                return (
                  <View
                    testID={`local-mcp-row-${preset().id}`}
                    class={`min-h-[56px] flex-row items-center gap-3 py-2.5 ${
                      index() === visiblePresets().length - 1 ? "" : "border-b-[0.5px] border-hairline"
                    }`}
                  >
                    <LocalMcpIcon id={preset().id} size={32} />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-2">
                        <ClippedText class="text-[13px] font-medium text-foreground" text={preset().name} />
                        <ClippedText class="font-mono text-[11px] text-muted-foreground" text={cmdPreview()} />
                      </View>
                      <ClippedText class="text-[12px] text-muted-foreground" text={preset().description} />
                    </View>
                    <If
                      when={connected()}
                      else={
                        <MacButton
                          testID={`local-mcp-setup-${preset().id}`}
                          label={t("machinesSec.connectEllipsis")}
                          onPress={() => openLocalMcp(preset())}
                        />
                      }
                    >
                      {(conn) => (
                        <View testID={`local-mcp-connected-${preset().id}`} class="shrink-0 flex-row items-center gap-1.5">
                          <StatusBadge label={t("machinesSec.connectedBadge")} tone="running" />
                          <RowMenuButton
                            testID={`local-mcp-menu-${preset().id}`}
                            accessibilityLabel={t("machinesSec.actionsFor", { name: preset().name })}
                            menu={() => [
                              {
                                label: t("machinesSec.viewGithubDocs"),
                                onSelect: () => void openUrl(preset().docsUrl),
                              },
                              { type: "separator" },
                              {
                                label: t("machinesSec.removeEllipsis"),
                                destructive: true,
                                disabled: localMcpRemoveAction.pending(),
                                onSelect: () => void confirmRemoveLocalMcp(conn().id, conn().label),
                              },
                            ]}
                          />
                        </View>
                      )}
                    </If>
                  </View>
                );
              }}
            </Each>
          </SettingsGroup>
          <InlineErrorSlot
            compact
            slotHeight={36}
            slotTestID="local-mcp-error-slot"
            testID="local-mcp-error"
            message={localMcpRemoveAction.error()}
            onDismiss={localMcpRemoveAction.clearError}
          />
        </View>
      </If>

      <If when={selected()}>
        {(machine) => {
          const installed = () => (machine().capabilities?.runtimes ?? []).filter((r) => r.installState === "available" || r.progress);
          const updatable = () => installed().filter((r) => canUpdateRuntime(r.runtime));
          const accounts = () =>
            Object.entries(machine().capabilities?.accounts ?? {}).flatMap(([vendor, slot]) =>
              (slot?.accounts ?? []).map((a) => ({ vendor, account: a })),
            );
          const spec = () => machineSpecLine(machine());
          return (
            <View testID={`machine-detail-${machine().id}`} class="gap-4">
              <View class="flex-row items-center gap-2.5">
                <BackButton testID="machine-detail-back" label={t("machinesSec.backLabel")} onPress={() => settingsMachineId.set("")} />
              </View>

              <SettingsGroup>
                <View class="py-3 flex-row items-center gap-3">
                  <MachineMark machine={machine()} size={36} />
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <ClippedText class="text-[15px] font-semibold text-foreground" text={deviceName(machine())} />
                      <StatusDot
                        tone={machine().online ? "running" : machine().starting ? "waiting" : "neutral"}
                        size={7}
                      />
                      <Text testID={`machine-detail-status-${machine().id}`} class="text-[12px] text-muted-foreground">
                        {machine().starting && !machine().online ? t("machinesSec.starting") : machineActivity(machine())}
                      </Text>
                    </View>
                    <If when={Boolean(machineSubtitleLine({ title: deviceName(machine()), spec: spec(), hostname: machine().hostname, id: machine().id }))}><Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>{machineSubtitleLine({ title: deviceName(machine()), spec: spec(), hostname: machine().hostname, id: machine().id })}</Text></If>
                    <If when={!machine().online && Boolean(machineOfflineCheckHint(machine().offlineReason))}>
                      <Text testID={`machine-detail-hint-${machine().id}`} class="text-[11px] text-muted-foreground">
                        {machineOfflineCheckHint(machine().offlineReason)}
                      </Text>
                    </If>
                  </View>
                  <View class="shrink-0">
                    <If
                      when={machine().id === selectedMachineId()}
                      else={
                        <MacButton
                          testID={`machine-detail-set-default-${machine().id}`}
                          label={t("machinesSec.setDefault")}
                          busy={settingDefaultMachineId() === machine().id}
                          disabled={Boolean(settingDefaultMachineId())}
                          onPress={() => void setDefaultMachine(machine().id)}
                        />
                      }
                    >
                      <View testID={`machine-detail-default-badge-${machine().id}`}>
                        <StatusBadge label={t("machinesSec.defaultRunner")} tone="running" />
                      </View>
                    </If>
                  </View>
                </View>
                <View class="pb-1 border-t-[0.5px] border-hairline">
                  <PopoverDetailRow label={t("machinesSec.hostname")} value={machine().hostname ?? machine().id} mono />
                  <PopoverDetailRow label={t("machinesSec.cliVersion")} value={machine().latestCliVersion ?? "—"} mono />
                  <If when={Boolean(spec())}>
                    <PopoverDetailRow label={t("machinesSec.osSpec")} value={spec()} />
                  </If>
                  <If when={Boolean(machine().syncHealth)}>
                    <PopoverDetailRow
                      label={t("machinesSec.syncStatus")}
                      value={t("machinesSec.syncValue", { skills: machine().syncHealth?.syncedSkillsCount ?? 0, mcp: machine().syncHealth?.syncedMcpCount ?? 0 })}
                    />
                  </If>
                </View>
                <View class="border-t-[0.5px] border-hairline">
                  <SettingsRow
                    label={t("machinesSec.acceptAutoDispatch")}
                    description={t("machinesSec.acceptAutoDispatchDesc")}
                    bordered={false}
                  >
                    <ToggleSwitch
                      testID={`machine-detail-auto-dispatch-${machine().id}`}
                      accessibilityLabel={t("machinesSec.acceptAutoDispatch")}
                      checked={machine().acceptsAutoDispatch !== false}
                      disabled={togglingMachineDispatch()}
                      onChange={() => void toggleMachineAcceptDispatch(machine().id)}
                    />
                  </SettingsRow>
                </View>
              </SettingsGroup>

              <SettingsGroup title={t("machinesSec.runtimesGroup")}>
                <View class="py-2 flex-row items-center justify-between border-b-[0.5px] border-hairline">
                  <Text class="text-[12px] text-muted-foreground">
                    {installed().length > 0 ? t("machinesSec.runtimesDetected", { count: installed().length }) : t("machinesSec.runtimesEmpty")}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <If when={updatable().length > 0}>
                      <MacButton
                        testID={`machine-update-all-${machine().id}`}
                        label={t("machinesSec.updateAll")}
                        busy={updatingAll()}
                        disabled={!machine().online || checkingUpdates() || Boolean(updatingRuntime())}
                        onPress={() => void runUpdateAll(machine().id, updatable().map((r) => r.runtime))}
                      />
                    </If>
                    <MacButton
                      testID={`machine-check-updates-${machine().id}`}
                      label={t("machinesSec.checkUpdates")}
                      busy={checkingUpdates()}
                      disabled={!machine().online || updatingAll()}
                      onPress={() => void runCheckUpdates(machine().id)}
                    />
                  </View>
                </View>
                <Each of={installed()} key={(r) => r.runtime}>
                  {(r) => {
                    const installing = () => Boolean(r().progress && !["completed", "failed"].includes(r().progress!.phase));
                    const busy = () => installing() || updatingRuntime() === `${machine().id}:${r().runtime}`;
                    return (
                      <View testID={`machine-runtime-${r().runtime}`} class="min-h-[42px] flex-row items-center gap-2.5 border-b-[0.5px] border-hairline/70 last:border-b-0">
                        <SourceMark provider={r().runtime} size={15} />
                        <ClippedText class="text-[13px] text-foreground" boxClass="flex-1" text={providerName(r().runtime)} />
                        <If
                          when={r().progress?.phase === "completed" ? null : r().progress}
                          else={
                            <>
                              <Text class="text-[11px] text-muted-foreground font-mono" style={TABULAR_STYLE}>{versionNumber(r().version)}</Text>
                              <Text class="w-14 text-right text-[12px] text-muted-foreground" style={TABULAR_STYLE}>
                                {r().authState === "logged_in"
                                  ? t("machinesSec.signedIn")
                                  : r().authState === "logged_out"
                                    ? t("machinesSec.signedOut")
                                    : r().authState === "unsupported"
                                      ? t("machinesSec.noAuthNeeded")
                                      : t("machinesSec.unknown")}
                              </Text>
                            </>
                          }
                        >
                          {(progress) => <InstallProgressLine runtime={r().runtime} progress={progress()} />}
                        </If>
                        <If when={canUpdateRuntime(r().runtime)}>
                          <MacButton
                            testID={`machine-update-${r().runtime}`}
                            label={t("machinesSec.update")}
                            busy={busy()}
                            disabled={!machine().online || updatingAll() || installing()}
                            onPress={() => void runUpdateRuntime(machine().id, r().runtime)}
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </SettingsGroup>

              <If when={accounts().length > 0}>
                <SettingsGroup title={t("machinesSec.accountsGroup")}>
                  <View class="py-2 flex-row items-center justify-between border-b-[0.5px] border-hairline">
                    <Text class="text-[12px] text-muted-foreground" style={TABULAR_STYLE}>{t("machinesSec.accountsTotal", { count: accounts().length })}</Text>
                    <MacButton
                      testID={`machine-accounts-${machine().id}`}
                      label={t("machinesSec.manageAccounts")}
                      onPress={props.onManageAccounts}
                    />
                  </View>
                  <Each of={accounts()} key={(a) => `${a.vendor}:${a.account.id}`}>
                    {(a) => {
                      const info = () => accountDisplay(a().account, a().vendor);
                      return (
                        <View class="min-h-[42px] flex-row items-center gap-2.5 border-b-[0.5px] border-hairline/70 last:border-b-0">
                          <SourceMark provider={a().vendor} size={15} />
                          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                            <ClippedText class="text-[13px] text-foreground" text={info().primary} />
                            <If when={info().secondary}>
                              {(sec) => (
                                <ClippedText class="text-[12px] text-muted-foreground" text={sec()} />
                              )}
                            </If>
                            <If when={a().account.plan}>
                              {(plan) => (
                                <Text class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] text-[11px] text-muted-foreground">
                                  {plan()}
                                </Text>
                              )}
                            </If>
                          </View>
                          <RowMenuButton
                            accessibilityLabel={t("machinesSec.actionsFor", { name: info().primary })}
                            menu={() => [
                              {
                                label: t("machinesSec.renameEllipsis"),
                                disabled: !machine().online,
                                onSelect: () => {
                                  renameValue.set(info().primary);
                                  renameAcc.set({
                                    hostId: machine().id,
                                    vendor: a().vendor,
                                    accountId: a().account.id,
                                    initial: info().primary,
                                  });
                                },
                              },
                              { type: "separator" },
                              {
                                label: t("machinesSec.removeEllipsis"),
                                destructive: true,
                                disabled: !machine().online,
                                onSelect: () =>
                                  void AlertDialog.show({
                                    title: t("machinesSec.removeAccountTitle", { name: info().primary }),
                                    description: t("machinesSec.removeAccountDesc"),
                                    actions: [
                                      { id: "cancel", label: t("machinesSec.cancel"), role: "cancel" },
                                      { id: "remove", label: t("machinesSec.remove"), role: "destructive" },
                                    ],
                                  }).then((ans) => {
                                    if (ans.action === "remove") {
                                      void dropMachineAccount(machine().id, a().vendor, a().account.id, info().primary);
                                    }
                                  }),
                              },
                            ]}
                          />
                        </View>
                      );
                    }}
                  </Each>
                </SettingsGroup>
              </If>

              <SettingsGroup title={t("machinesSec.dangerGroup")}>
                <View class="min-h-[48px] flex-row items-center justify-between gap-3 py-2">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-[13px] text-foreground">{t("machinesSec.removeThisDevice")}</Text>
                    <Text class="text-[12px] text-muted-foreground">{t("machinesSec.removeThisDeviceDesc")}</Text>
                  </View>
                  <MacButton
                    testID={`machine-remove-${machine().id}`}
                    label={t("machinesSec.removeEllipsis")}
                    onPress={() => void confirmRemoveMachine(machine(), () => settingsMachineId.set(""))}
                  />
                </View>
              </SettingsGroup>
            </View>
          );
        }}
      </If>

      <FormSheet
        testID="add-machine-sheet"
        open={addOpen()}
        width={600}
        icon={<Icon name="monitor" size={18} tone="fg" />}
        title={t("machinesSec.addTitle")}
        confirm={t("machinesSec.done")}
        onConfirm={() => addOpen.set(false)}
        onClose={() => addOpen.set(false)}
      >
        <View class="gap-3">
          <SegmentedControl
            value={addTab()}
            options={[
              { id: "desktop", label: t("machinesSec.tab.desktop") },
              { id: "tailnet", label: t("machinesSec.tab.tailnet") },
              { id: "cli", label: t("machinesSec.tab.cli") },
            ]}
            testIDPrefix="add-machine-tab"
            fullWidth
            onChange={(id) => addTab.set(id as "desktop" | "tailnet" | "cli")}
          />

          <If when={addTab() !== "tailnet" && resolvingRoute() && candidates().length === 0}>
            <SheetCard>
              <View class="px-3.5 py-4">
                <Text class="text-[12px] text-muted-foreground">{t("machinesSec.detectingUrl")}</Text>
              </View>
            </SheetCard>
          </If>

          <If when={addTab() !== "tailnet" && !resolvingRoute() && candidates().length === 0}>
            <SheetCard>
              <View testID="add-machine-loopback-warning" class="gap-2.5 px-3.5 py-3">
                <View class="flex-row items-start gap-2">
                  <Icon name="info" size={16} tone="waiting" />
                  <View class="flex-1 gap-1">
                    <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.noRemoteTitle")}</Text>
                    <Text class="text-[12px] text-muted-foreground">{t("machinesSec.noRemoteDesc")}</Text>
                  </View>
                </View>
                <View class="flex-row justify-end">
                  <MacButton
                    testID="add-machine-open-remote"
                    label={t("machinesSec.goRemote")}
                    onPress={() => {
                      addOpen.set(false);
                      openSettings("remote");
                    }}
                  />
                </View>
              </View>
            </SheetCard>
          </If>

          <If when={addTab() !== "tailnet" && candidates().length > 1}>
            <View class="flex-row items-center justify-between gap-2 px-0.5">
              <Text class="text-[12px] text-muted-foreground">{t("machinesSec.connectUrlLabel")}</Text>
              <PopUpButton
                testID="add-machine-origin-picker"
                accessibilityLabel={t("machinesSec.selectConnectUrl")}
                value={activeCandidate()?.label ?? activeOrigin()}
                items={() =>
                  candidates().map((c) => ({
                    label: `${c.label} · ${c.origin}`,
                    checked: c.origin === activeOrigin(),
                    onSelect: () => pickedOrigin.set(c.origin),
                  }))
                }
              />
            </View>
          </If>

          <If when={addTab() === "desktop" && Boolean(activeOrigin())}>
            <View class="gap-2.5">
              <SheetCard>
                <View class="flex-row items-center justify-between gap-3 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.step1DesktopTitle")}</Text>
                    <Text class="text-[12px] text-muted-foreground">{t("machinesSec.step1DesktopDesc")}</Text>
                  </View>
                  <MacButton
                    testID="add-machine-download-desktop"
                    label={t("machinesSec.downloadDesktop")}
                    onPress={() => void openCairnDocs(traceLocale(), "install")}
                  />
                </View>
                <View class="gap-1.5 px-3.5 py-2.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-[13px] font-medium text-foreground">{t("machinesSec.step2DesktopTitle")}</Text>
                    <Text class="text-[11px] text-muted-foreground">{activeCandidate()?.label ?? ""}</Text>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <Text
                      testID="desktop-server-url"
                      class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                      style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                    >
                      {activeOrigin()}
                    </Text>
                    <CopyButton
                      testID="copy-desktop-url"
                      text={activeOrigin}
                      label={t("machinesSec.copyServerUrl")}
                      copiedLabel={t("machinesSec.copiedServerUrl")}
                    />
                  </View>
                  <Text class="text-[12px] text-muted-foreground">{t("machinesSec.step2DesktopHint")}</Text>
                </View>
              </SheetCard>
              <If when={lanHosts().length > 0}>
                <SheetCard>
                  <View class="px-3.5 py-2 border-b-[0.5px] border-hairline/70">
                    <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.lanServersHeading")}</Text>
                  </View>
                  <Each of={lanHosts()} key={(h) => h.instanceId}>
                    {(h) => (
                      <View class="flex-row items-center gap-2.5 px-3.5 py-2 border-b-[0.5px] border-hairline/60 last:border-b-0">
                        <Icon name="laptop" size={16} tone="muted" />
                        <View class="flex-1 min-w-0">
                          <ClippedText class="text-[13px] font-medium text-foreground" text={h().hostName} />
                          <ClippedText class="text-[11px] font-mono text-muted-foreground" text={h().url} />
                        </View>
                        <CopyButton
                          testID={`copy-lan-${h().instanceId}`}
                          text={() => h().url}
                          label={t("machinesSec.copyHostUrl", { host: h().hostName })}
                          copiedLabel={t("machinesSec.copiedUrl")}
                        />
                      </View>
                    )}
                  </Each>
                </SheetCard>
              </If>
            </View>
          </If>

          <If when={addTab() === "tailnet"}>
            <SheetCard>
              <View class="flex-row items-center justify-between px-3.5 py-2 border-b-[0.5px] border-hairline/70">
                <Text class="text-[12px] font-medium text-muted-foreground">
                  {tailnetPeers().length > 0 ? t("machinesSec.tailnetFound", { count: tailnetPeers().length }) : t("machinesSec.tailnetAuto")}
                </Text>
                <RefreshButton
                  testID="tailnet-refresh-btn"
                  accessibilityLabel={t("machinesSec.tailnetRefresh")}
                  loading={tailnetLoading()}
                  onPress={() => loadTailnet(true)}
                />
              </View>
              <If when={tailnetPeers().length === 0}>
                <View testID="tailnet-empty-state" class="px-3.5 py-5 gap-1.5 items-center">
                  <Text class="text-[13px] font-medium text-foreground">
                    {tailnetLoading() ? t("machinesSec.tailnetScanning") : t("machinesSec.tailnetEmpty")}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground text-center">{t("machinesSec.tailnetHint")}</Text>
                </View>
              </If>
              <Each of={tailnetPeers()} key={(p) => p.id}>
                {(p) => {
                  const canAdd = () => p().readiness === "ready" && p().enrolledMachineId === null;
                  const badge = () =>
                    p().enrolledMachineId !== null
                      ? t("machinesSec.connectedBadge")
                      : p().readiness === "ready"
                        ? t("machinesSec.tailnetCanAdd")
                        : p().readiness === "needs-ssh"
                          ? t("machinesSec.tailnetNeedSsh")
                          : p().readiness === "offline"
                            ? t("machinesSec.offline")
                            : t("machinesSec.tailnetManual");
                  return (
                    <View
                      testID={`tailnet-peer-${p().id}`}
                      class="flex-row items-center gap-2.5 px-3.5 py-2.5 border-b-[0.5px] border-hairline/60 last:border-b-0"
                    >
                      <Icon name={p().os === "linux" ? "server" : "laptop"} size={16} tone="muted" />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <ClippedText class="text-[13px] font-medium text-foreground" text={p().name} />
                        <ClippedText class="text-[12px] text-muted-foreground" text={`${p().os} · ${badge()}`} />
                      </View>
                      <If when={canAdd()}>
                        <MacButton
                          testID={`tailnet-add-${p().id}`}
                          label={t("machinesSec.oneClickConnect")}
                          busy={bootstrappingPeerId() === p().id}
                          disabled={Boolean(bootstrappingPeerId())}
                          onPress={() => void bootstrapPeer(p())}
                        />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </SheetCard>
          </If>

          <If when={addTab() === "cli" && Boolean(activeOrigin())}>
            <View class="gap-2.5">
              <SheetCard>
                <View class="gap-1.5 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.cliStep1")}</Text>
                    <Text testID="cli-install-source" class="text-[11px] text-muted-foreground">
                      {activeCandidate()?.label ?? ""}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <Text
                      testID="cli-install-cmd"
                      class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                      style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                    >
                      {installCmd()}
                    </Text>
                    <CopyButton
                      testID="copy-cli-install"
                      text={installCmd}
                      label={t("machinesSec.copyInstall")}
                      copiedLabel={t("machinesSec.copiedInstall")}
                    />
                  </View>
                </View>
                <View class="gap-1.5 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                  <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.cliStep2")}</Text>
                  <View class="flex-row items-center gap-2">
                    <Text
                      testID="cli-start-cmd"
                      class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                      style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                    >
                      {startCmd()}
                    </Text>
                    <CopyButton
                      testID="copy-cli-start"
                      text={startCmd}
                      label={t("machinesSec.copyStart")}
                      copiedLabel={t("machinesSec.copiedStart")}
                    />
                  </View>
                </View>
                <View class="gap-1.5 px-3.5 py-2.5">
                  <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.cliStep3")}</Text>
                  <View class="flex-row items-center gap-2">
                    <Input
                      testID="cli-approve-code-input"
                      value={approveCode()}
                      onChange={(e) => approveCode.set(e.value.toUpperCase())}
                      placeholder="XXXX-XXXX"
                      class={`${SHEET_INPUT} font-mono flex-1`}
                    />
                    <MacButton
                      testID="cli-approve-code-btn"
                      label={t("machinesSec.approve")}
                      variant="primary"
                      busy={approvingCode()}
                      disabled={approveCode().replace(/[\s-]/g, "").length !== 8 || approvingCode()}
                      onPress={() => void submitApproveCode()}
                    />
                  </View>
                </View>
              </SheetCard>
              <Text class="px-1 text-[12px] text-muted-foreground">{t("machinesSec.cliHint")}</Text>
            </View>
          </If>
        </View>
      </FormSheet>

      <FormSheet
        testID="local-mcp-sheet"
        open={mcpPreset() !== null}
        width={580}
        icon={mcpPreset() ? <LocalMcpIcon id={mcpPreset()!.id} size={24} /> : undefined}
        title={t("machinesSec.mcpConnectTitle", { name: mcpPreset()?.name ?? "" })}
        confirm={t("machinesSec.mcpConnect")}
        busy={mcpAction.pending()}
        disabled={!mcpLabel().trim() || !mcpCommand().trim()}
        error={mcpAction.error()}
        onDismissError={mcpAction.clearError}
        footer={
          mcpPreset() ? (
            <GithubLinkButton
              testID="local-mcp-github-link"
              url={mcpPreset()!.docsUrl}
              label={mcpPreset()!.githubLabel}
            />
          ) : undefined
        }
        onConfirm={() => void submitLocalMcp()}
        onClose={closeLocalMcp}
      >
        <View class="gap-3">
          <SheetCard>
            <SheetRow label={t("machinesSec.mcpNameLabel")} hint={t("machinesSec.mcpNameHint")}>
              <Input
                testID="local-mcp-label"
                value={mcpLabel()}
                onChange={(e) => mcpLabel.set(e.value)}
                class={SHEET_INPUT}
                style={{ width: 310 }}
              />
            </SheetRow>
            <SheetRow label={t("machinesSec.mcpCmdLabel")} hint={t("machinesSec.mcpCmdHint")}>
              <Input
                testID="local-mcp-command"
                value={mcpCommand()}
                onChange={(e) => mcpCommand.set(e.value)}
                class={`${SHEET_INPUT} font-mono`}
                style={{ width: 310 }}
              />
            </SheetRow>
            <SheetRow label={t("machinesSec.mcpArgsLabel")} hint={t("machinesSec.mcpArgsHint")}>
              <Input
                testID="local-mcp-args"
                value={mcpArgs()}
                placeholder={t("machinesSec.optional")}
                onChange={(e) => mcpArgs.set(e.value)}
                onSubmit={() => void submitLocalMcp()}
                class={`${SHEET_INPUT} font-mono`}
                style={{ width: 310 }}
              />
            </SheetRow>
          </SheetCard>
          <If when={mcpPreset()?.installCommand}>
            {(cmd) => (
              <SheetCard>
                <View class="gap-1.5 py-2.5">
                  <Text class="text-[12px] font-medium text-muted-foreground">{t("machinesSec.mcpBootstrapHeading")}</Text>
                  <View class="flex-row items-center gap-2">
                    <Text
                      testID="local-mcp-install-cmd"
                      class="flex-1 min-w-0 font-mono text-[12px] text-foreground"
                      style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                    >
                      {cmd()}
                    </Text>
                    <CopyButton
                      testID="local-mcp-copy-install"
                      text={cmd}
                      label={t("machinesSec.copyInstall")}
                      copiedLabel={t("machinesSec.copiedInstall")}
                    />
                  </View>
                </View>
              </SheetCard>
            )}
          </If>
          <If when={mcpPreset()?.hint}>
            {(hint) => (
              <Text class="px-1 text-[12px] text-muted-foreground">{hint()}</Text>
            )}
          </If>
        </View>
      </FormSheet>

      <FormSheet
        testID="machine-account-rename-sheet"
        open={renameAcc() !== null}
        icon={<Icon name="user" size={18} tone="fg" />}
        title={t("machinesSec.renameAccountTitle")}
        confirm={t("machinesSec.save")}
        busy={renameAccAction.pending()}
        disabled={!(renameValue().trim() || renameAcc()?.initial?.trim())}
        error={renameAccAction.error()}
        onDismissError={renameAccAction.clearError}
        onConfirm={() => void submitRename()}
        onClose={() => {
          renameValue.set("");
          renameAccAction.clearError();
          renameAcc.set(null);
        }}
      >
        <SheetCard>
          <SheetRow label={t("machinesSec.accountNameLabel")}>
            <Input
              autoFocus
              value={renameValue()}
              onChange={(e) => renameValue.set(e.value)}
              onSubmit={() => void submitRename()}
              class={SHEET_INPUT}
              style={{ width: fieldWidth(220) }}
            />
          </SheetRow>
        </SheetCard>
      </FormSheet>
    </View>
  );
}
