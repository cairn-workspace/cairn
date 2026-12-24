import { openCairnDocs } from "../lib/docs-links";
import { cleanup, effect, openUrl, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import browserMcpIcon from "../../assets/browser-mcp.svg";
import iphoneUseIcon from "../../assets/iphone-use.png";
import mobileMcpIcon from "../../assets/mobile-mcp.svg";
import {
  confirmMachineEnrollment,
  fetchLanHosts,
  fetchRunnerInstallRoutes,
  fetchTailnetPeers,
  type LanHostInfo,
  startTailnetBootstrapJob,
  type TailnetPeerInfo,
} from "../api/cairn-client";
import type { CairnMachine } from "../api/types";
import { accountDisplay } from "../lib/accounts";
import { deviceName, machineActivity, providerName } from "../lib/format";
import { machineSubtitleLine } from "../lib/machine-subtitle";
import {
  buildStdioConnectorBody,
  describeBrowserCapability,
  findConnectedPreset,
  formatStdioArgs,
  localMcpPresetsForOs,
  type LocalMcpPreset,
  parseConnectedLocalMcps,
} from "../lib/local-capabilities";
import { collectRunnerInstallOrigins, type RunnerInstallCandidate } from "../lib/remote-url";
import { linuxDistroLabel } from "../lib/system-icons";
import { PUBLISHED_PACKAGES } from "../../../../packages/shared/src/brand";
import { MANAGED_UPDATE_RUNTIMES } from "../../../../packages/shared/src/records/model-source";
import {
  bootstrapData,
  checkMachineRuntimeUpdates,
  computers,
  connectLocalMcp,
  refreshBootstrapQuiet,
  dropMachineAccount,
  hostConfig,
  loadSettingsSection,
  openNativeMenu,
  openSettings,
  removeApp,
  removeMachine,
  selfMachineId,
  settingsCache,
  settingsMachineId,
  renameMachineAccount,
  showToast,
  traceLocale,
  updateAllMachineRuntimes,
  updateMachineRuntime,
} from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { CuaDriverPermissionsCard } from "../ui/cua-permissions-card";
import { Icon, MachineMark, Mark, SourceMark } from "../ui/icons";
import { SegmentButton } from "../ui/option-row";
import { GlassIconButton, GlassPillGroup, MacButton, PopoverDetailRow, PopUpButton, SettingsGroup, SettingsPressRow, StatusBadge, StatusDot } from "../ui/primitives";
import { BackButton } from "../ui/top-bar";
import { RefreshButton } from "../ui/refresh-button";
import { SHEET_INPUT } from "../ui/fields";
import { FormSheet, GithubLinkButton, RowMenuButton, SheetCard, SheetRow } from "../ui/settings-parts";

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
    hardware?.cpuCores ? `${hardware.cpuCores} 核` : "",
    hardware?.memoryTotalMb ? `${Math.max(1, Math.round(hardware.memoryTotalMb / 1024))} GB` : "",
    hardware?.diskFreeMb !== undefined ? `余 ${Number((hardware.diskFreeMb / 1024).toFixed(0))} GB` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

async function confirmRemoveMachine(machine: CairnMachine, onDone: () => void) {
  const name = deviceName(machine);
  const answer = await AlertDialog.show({
    title: `移除设备「${name}」？`,
    description: "移除后它不再接收任务，需要重新配对才能再连接。",
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "remove", label: "移除", role: "destructive" },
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
        accessibilityLabel="刷新设备"
        loading={refreshing()}
        onPress={() => void refreshAll()}
      />
      <GlassIconButton testID="machines-add-btn" icon="plus" accessibilityLabel="添加设备" onPress={() => addOpen.set(true)} />
    </GlassPillGroup>
  );
}

function onlineNote(machines: readonly CairnMachine[]): string {
  const online = machines.filter((m) => m.online).length;
  return online === machines.length ? `${online} 台在线` : `${online} 台在线，${machines.length - online} 台离线`;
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
  const mcpPreset = signal<LocalMcpPreset | null>(null);
  const mcpLabel = signal("");
  const mcpCommand = signal("");
  const mcpArgs = signal("");
  const mcpSaving = signal(false);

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
    mcpSaving.set(false);
  };

  const submitLocalMcp = async () => {
    const preset = mcpPreset();
    if (!preset || !mcpLabel().trim() || !mcpCommand().trim() || mcpSaving()) return;
    mcpSaving.set(true);
    const ok = await connectLocalMcp(
      buildStdioConnectorBody({
        slug: preset.slug,
        label: mcpLabel(),
        command: mcpCommand(),
        argsText: mcpArgs(),
      }),
    );
    mcpSaving.set(false);
    if (ok) closeLocalMcp();
  };

  const confirmRemoveLocalMcp = async (id: string, label: string) => {
    const answer = await AlertDialog.show({
      title: `移除「${label}」？`,
      description: "移除后 Agent 将无法通过该本机 MCP 控制对应设备，需要时可随时重新接入。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: "移除", role: "destructive" },
      ],
    });
    if (answer.action === "delete") await removeApp(id);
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
      showToast("已批准，执行机即将上线");
      void refreshBootstrapQuiet();
    } catch (err) {
      showToast(`批准失败：${err instanceof Error ? err.message : String(err)}`);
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
      showToast(`已开始接入 ${peer.name}`);
      loadTailnet(false);
    } catch (err) {
      showToast(`接入失败：${err instanceof Error ? err.message : String(err)}`);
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
    const ok = await renameMachineAccount(target.hostId, target.vendor, target.accountId, next);
    if (ok) {
      renameValue.set("");
      renameAcc.set(null);
    }
  };

  return (
    <View testID="settings-machines-section" class="gap-4">
      <If when={!selected()}>
        <If when={!list().length}>
          <SettingsGroup>
            <View class="py-8 items-center gap-2.5">
              <Icon name="monitor" size={20} tone="muted" />
              <Text class="text-[13px] font-medium text-foreground">暂无设备</Text>
              <Text class="text-[12px] text-muted-foreground">在目标设备上安装并运行 CLI，配对后将显示在这里。</Text>
              <MacButton
                testID="machines-empty-add-btn"
                label="添加设备…"
                variant="primary"
                onPress={() => addOpen.set(true)}
              />
            </View>
          </SettingsGroup>
        </If>

        <If when={list().length > 0}>
          <SettingsGroup title="已连接的设备" note={onlineNote(list())}>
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
                        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                          {deviceName(m())}
                        </Text>
                        <If when={m().acceptsAutoDispatch === false}>
                          <Text class="text-[11px] text-status-waiting">已暂停派单</Text>
                        </If>
                      </View>
                      <If when={Boolean(machineSubtitleLine({ title: deviceName(m()), spec: spec(), hostname: m().hostname, id: m().id }))}><Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>{machineSubtitleLine({ title: deviceName(m()), spec: spec(), hostname: m().hostname, id: m().id })}</Text></If>
                    </View>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <StatusDot tone={m().online ? "running" : m().starting ? "waiting" : "neutral"} size={7} />
                      <Text class="text-[12px] text-muted-foreground">
                        {m().online ? machineActivity(m()) : m().starting ? "启动中" : "离线"}
                      </Text>
                    </View>
                    <RowMenuButton
                      testID={`machine-menu-${m().id}`}
                      accessibilityLabel={`${deviceName(m())} 的更多操作`}
                      onPress={() =>
                        openNativeMenu([
                          { label: "查看详情", onSelect: () => settingsMachineId.set(m().id) },
                          { type: "separator" },
                          {
                            label: "移除设备…",
                            destructive: true,
                            onSelect: () => void confirmRemoveMachine(m(), () => {}),
                          },
                        ])
                      }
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
          <SettingsGroup title="浏览器控制">
            <View class="min-h-[52px] flex-row items-center gap-3 py-2.5">
              <View
                class="h-8 w-8 shrink-0 items-center justify-center rounded-[9px] border-[0.5px] border-hairline bg-white"
                style={{ borderCurve: "continuous" }}
              >
                <Mark src={browserMcpIcon} style={{ width: 22, height: 22 }} />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">Browser MCP（我的 Chrome）</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {browserCap().ownChromeReady
                    ? "已就绪，可在后台标签页操作你已登录的 Chrome 会话"
                    : "安装 Browser MCP 扩展后，可直接在你已登录的 Chrome 中操作"}
                </Text>
              </View>
              <View class="shrink-0 flex-row items-center gap-2">
                <StatusBadge
                  label={browserCap().ownChromeReady ? "已就绪" : "待连接"}
                  tone={browserCap().ownChromeReady ? "running" : "neutral"}
                />
                <MacButton
                  testID="browser-mcp-install-btn"
                  label={browserCap().ownChromeReady ? "扩展页" : "安装扩展"}
                  onPress={() => void openUrl(browserCap().extensionUrl)}
                />
              </View>
            </View>
          </SettingsGroup>
        </View>

        <View testID="mobile-control-section">
          <SettingsGroup title="手机与模拟器控制" note="通过本机 stdio MCP 接入">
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
                        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                          {preset().name}
                        </Text>
                        <Text class="shrink font-mono text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {cmdPreview()}
                        </Text>
                      </View>
                      <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {preset().description}
                      </Text>
                    </View>
                    <If
                      when={connected()}
                      else={
                        <MacButton
                          testID={`local-mcp-setup-${preset().id}`}
                          label="接入…"
                          onPress={() => openLocalMcp(preset())}
                        />
                      }
                    >
                      {(conn) => (
                        <View testID={`local-mcp-connected-${preset().id}`} class="shrink-0 flex-row items-center gap-1.5">
                          <StatusBadge label="已接入" tone="running" />
                          <RowMenuButton
                            testID={`local-mcp-menu-${preset().id}`}
                            accessibilityLabel={`${preset().name} 的操作`}
                            onPress={() =>
                              openNativeMenu([
                                {
                                  label: "在 GitHub 查看文档",
                                  onSelect: () => void openUrl(preset().docsUrl),
                                },
                                { type: "separator" },
                                {
                                  label: "移除…",
                                  destructive: true,
                                  onSelect: () => void confirmRemoveLocalMcp(conn().id, conn().label),
                                },
                              ])
                            }
                          />
                        </View>
                      )}
                    </If>
                  </View>
                );
              }}
            </Each>
          </SettingsGroup>
        </View>
      </If>

      <If when={selected()}>
        {(machine) => {
          const installed = () => (machine().capabilities?.runtimes ?? []).filter((r) => r.installState === "available");
          const updatable = () => installed().filter((r) => canUpdateRuntime(r.runtime));
          const accounts = () =>
            Object.entries(machine().capabilities?.accounts ?? {}).flatMap(([vendor, slot]) =>
              (slot?.accounts ?? []).map((a) => ({ vendor, account: a })),
            );
          const spec = () => machineSpecLine(machine());
          return (
            <View testID={`machine-detail-${machine().id}`} class="gap-4">
              <View class="flex-row items-center gap-2.5">
                <BackButton testID="machine-detail-back" label="设备" onPress={() => settingsMachineId.set("")} />
              </View>

              <SettingsGroup>
                <View class="py-3 flex-row items-center gap-3">
                  <MachineMark machine={machine()} size={36} />
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                        {deviceName(machine())}
                      </Text>
                      <StatusDot
                        tone={machine().online ? "running" : machine().starting ? "waiting" : "neutral"}
                        size={7}
                      />
                      <Text class="text-[12px] text-muted-foreground">
                        {machine().online ? machineActivity(machine()) : machine().starting ? "启动中" : "离线"}
                      </Text>
                    </View>
                    <If when={Boolean(machineSubtitleLine({ title: deviceName(machine()), spec: spec(), hostname: machine().hostname, id: machine().id }))}><Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>{machineSubtitleLine({ title: deviceName(machine()), spec: spec(), hostname: machine().hostname, id: machine().id })}</Text></If>
                  </View>
                </View>
                <View class="pb-1 border-t-[0.5px] border-hairline">
                  <PopoverDetailRow label="主机名" value={machine().hostname ?? machine().id} mono />
                  <PopoverDetailRow label="CLI 版本" value={machine().latestCliVersion ?? "—"} mono />
                  <If when={Boolean(spec())}>
                    <PopoverDetailRow label="系统与配置" value={spec()} />
                  </If>
                  <If when={Boolean(machine().syncHealth)}>
                    <PopoverDetailRow
                      label="同步状态"
                      value={`${machine().syncHealth?.syncedSkillsCount} 技能 · ${machine().syncHealth?.syncedMcpCount} MCP`}
                    />
                  </If>
                </View>
              </SettingsGroup>

              <SettingsGroup title="运行环境">
                <View class="py-2 flex-row items-center justify-between border-b-[0.5px] border-hairline">
                  <Text class="text-[12px] text-muted-foreground">
                    {installed().length > 0 ? `已检测到 ${installed().length} 个运行环境` : "暂未检测到可用运行环境"}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <If when={updatable().length > 0}>
                      <MacButton
                        testID={`machine-update-all-${machine().id}`}
                        label="全部更新"
                        busy={updatingAll()}
                        disabled={!machine().online || checkingUpdates() || Boolean(updatingRuntime())}
                        onPress={() => void runUpdateAll(machine().id, updatable().map((r) => r.runtime))}
                      />
                    </If>
                    <MacButton
                      testID={`machine-check-updates-${machine().id}`}
                      label="检查更新"
                      busy={checkingUpdates()}
                      disabled={!machine().online || updatingAll()}
                      onPress={() => void runCheckUpdates(machine().id)}
                    />
                  </View>
                </View>
                <Each of={installed()} key={(r) => r.runtime}>
                  {(r) => {
                    const busy = () => updatingRuntime() === `${machine().id}:${r().runtime}`;
                    return (
                      <View class="min-h-[42px] flex-row items-center gap-2.5 border-b-[0.5px] border-hairline/70 last:border-b-0">
                        <SourceMark provider={r().runtime} size={15} />
                        <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                          {providerName(r().runtime)}
                        </Text>
                        <Text class="text-[11.5px] text-muted-foreground font-mono">{r().version ?? ""}</Text>
                        <Text class="w-14 text-right text-[11.5px] text-muted-foreground">
                          {r().authState === "logged_in"
                            ? "已登录"
                            : r().authState === "logged_out"
                              ? "未登录"
                              : r().authState === "unsupported"
                                ? "无需登录"
                                : "未知"}
                        </Text>
                        <If when={canUpdateRuntime(r().runtime)}>
                          <MacButton
                            testID={`machine-update-${r().runtime}`}
                            label="更新"
                            busy={busy()}
                            disabled={!machine().online || updatingAll()}
                            onPress={() => void runUpdateRuntime(machine().id, r().runtime)}
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </SettingsGroup>

              <If when={accounts().length > 0}>
                <SettingsGroup title="账号">
                  <View class="py-2 flex-row items-center justify-between border-b-[0.5px] border-hairline">
                    <Text class="text-[12px] text-muted-foreground">{`共 ${accounts().length} 个账号`}</Text>
                    <MacButton
                      testID={`machine-accounts-${machine().id}`}
                      label="管理账号…"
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
                            <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                              {info().primary}
                            </Text>
                            <If when={info().secondary}>
                              {(sec) => (
                                <Text class="shrink text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                                  {sec()}
                                </Text>
                              )}
                            </If>
                            <If when={a().account.plan}>
                              {(plan) => (
                                <Text class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] text-[10.5px] text-muted-foreground">
                                  {plan()}
                                </Text>
                              )}
                            </If>
                          </View>
                          <RowMenuButton
                            accessibilityLabel={`${info().primary} 的操作`}
                            onPress={() =>
                              openNativeMenu([
                                {
                                  label: "重命名…",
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
                                  label: "移除…",
                                  destructive: true,
                                  disabled: !machine().online,
                                  onSelect: () =>
                                    void AlertDialog.show({
                                      title: `移除 ${info().primary}？`,
                                      description: "移除后需要重新登录才能使用该账号。",
                                      actions: [
                                        { id: "cancel", label: "取消", role: "cancel" },
                                        { id: "remove", label: "移除", role: "destructive" },
                                      ],
                                    }).then((ans) => {
                                      if (ans.action === "remove") {
                                        void dropMachineAccount(machine().id, a().vendor, a().account.id, info().primary);
                                      }
                                    }),
                                },
                              ])
                            }
                          />
                        </View>
                      );
                    }}
                  </Each>
                </SettingsGroup>
              </If>

              <SettingsGroup title="危险操作">
                <View class="min-h-[48px] flex-row items-center justify-between gap-3 py-2">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-[13px] text-foreground">移除这台设备</Text>
                    <Text class="text-[12px] text-muted-foreground">从当前团队断开配对，不再接收任务</Text>
                  </View>
                  <MacButton
                    testID={`machine-remove-${machine().id}`}
                    label="移除…"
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
        title="添加设备"
        confirm="完成"
        onConfirm={() => addOpen.set(false)}
        onClose={() => addOpen.set(false)}
      >
        <View class="gap-3">
          <View class="flex-row items-center gap-1 rounded-[9px] bg-foreground/[0.06] p-1 self-start">
            <SegmentButton
              testID="add-machine-tab-desktop"
              label="桌面端（免 CLI）"
              selected={addTab() === "desktop"}
              onPressDown={() => addTab.set("desktop")}
            />
            <SegmentButton
              testID="add-machine-tab-tailnet"
              label="Tailscale 一键接入"
              selected={addTab() === "tailnet"}
              onPressDown={() => addTab.set("tailnet")}
            />
            <SegmentButton
              testID="add-machine-tab-cli"
              label="命令行 CLI"
              selected={addTab() === "cli"}
              onPressDown={() => addTab.set("cli")}
            />
          </View>

          <If when={addTab() !== "tailnet" && resolvingRoute() && candidates().length === 0}>
            <SheetCard>
              <View class="px-3.5 py-4">
                <Text class="text-[12.5px] text-muted-foreground">正在检测可用的访问地址…</Text>
              </View>
            </SheetCard>
          </If>

          <If when={addTab() !== "tailnet" && !resolvingRoute() && candidates().length === 0}>
            <SheetCard>
              <View testID="add-machine-loopback-warning" class="gap-2.5 px-3.5 py-3">
                <View class="flex-row items-start gap-2">
                  <Icon name="info" size={16} tone="waiting" />
                  <View class="flex-1 gap-1">
                    <Text class="text-[13px] font-medium text-foreground">未检测到可用的远程地址</Text>
                    <Text class="text-[12px] text-muted-foreground">
                      当前服务器仅绑定在本机回环地址，其他设备无法访问，已隐藏无效命令。请在「远程访问」中开启 Tailscale 或局域网地址后再添加执行机。
                    </Text>
                  </View>
                </View>
                <View class="flex-row justify-end">
                  <MacButton
                    testID="add-machine-open-remote"
                    label="前往远程访问"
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
              <Text class="text-[12px] text-muted-foreground">连接地址</Text>
              <PopUpButton
                testID="add-machine-origin-picker"
                accessibilityLabel="选择连接地址"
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
                    <Text class="text-[12.5px] font-medium text-foreground">1. 在另一台电脑安装并打开 Cairn 桌面端</Text>
                    <Text class="text-[12px] text-muted-foreground">支持 macOS、Windows 和 Linux，无需手动装命令行。</Text>
                  </View>
                  <MacButton
                    testID="add-machine-download-desktop"
                    label="下载桌面端"
                    onPress={() => void openCairnDocs(traceLocale(), "install")}
                  />
                </View>
                <View class="gap-1.5 px-3.5 py-2.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-[12.5px] font-medium text-foreground">2. 复制服务器地址并登录</Text>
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
                      label="复制服务器地址"
                      copiedLabel="已复制服务器地址"
                    />
                  </View>
                  <Text class="text-[11.5px] text-muted-foreground">
                    在那台电脑的 Cairn 登录页填入这个地址并登录，它会自动作为执行机上线。
                  </Text>
                </View>
              </SheetCard>
              <If when={lanHosts().length > 0}>
                <SheetCard>
                  <View class="px-3.5 py-2 border-b-[0.5px] border-hairline/70">
                    <Text class="text-[11.5px] font-medium text-muted-foreground">局域网发现的 Cairn 服务器</Text>
                  </View>
                  <Each of={lanHosts()} key={(h) => h.instanceId}>
                    {(h) => (
                      <View class="flex-row items-center gap-2.5 px-3.5 py-2 border-b-[0.5px] border-hairline/60 last:border-b-0">
                        <Icon name="laptop" size={16} tone="muted" />
                        <View class="flex-1 min-w-0">
                          <Text class="text-[12.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {h().hostName}
                          </Text>
                          <Text class="text-[11.5px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {h().url}
                          </Text>
                        </View>
                        <CopyButton
                          testID={`copy-lan-${h().instanceId}`}
                          text={() => h().url}
                          label={`复制 ${h().hostName} 地址`}
                          copiedLabel="已复制地址"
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
                  {tailnetPeers().length > 0 ? `在 Tailscale 中发现 ${tailnetPeers().length} 台设备` : "Tailscale 自动发现"}
                </Text>
                <RefreshButton
                  testID="tailnet-refresh-btn"
                  accessibilityLabel="刷新 Tailscale 设备"
                  loading={tailnetLoading()}
                  onPress={() => loadTailnet(true)}
                />
              </View>
              <If when={tailnetPeers().length === 0}>
                <View testID="tailnet-empty-state" class="px-3.5 py-5 gap-1.5 items-center">
                  <Text class="text-[13px] font-medium text-foreground">
                    {tailnetLoading() ? "正在扫描 Tailscale 设备…" : "暂未发现可直连的 Tailscale 设备"}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground text-center">
                    确保本机与目标机登录同一 Tailscale 账号并开启 Tailscale SSH；或切换到「桌面端」/「命令行 CLI」。
                  </Text>
                </View>
              </If>
              <Each of={tailnetPeers()} key={(p) => p.id}>
                {(p) => {
                  const canAdd = () => p().readiness === "ready" && p().enrolledMachineId === null;
                  const badge = () =>
                    p().enrolledMachineId !== null
                      ? "已接入"
                      : p().readiness === "ready"
                        ? "可直接添加"
                        : p().readiness === "needs-ssh"
                          ? "需开启 SSH"
                          : p().readiness === "offline"
                            ? "离线"
                            : "需手动安装";
                  return (
                    <View
                      testID={`tailnet-peer-${p().id}`}
                      class="flex-row items-center gap-2.5 px-3.5 py-2.5 border-b-[0.5px] border-hairline/60 last:border-b-0"
                    >
                      <Icon name={p().os === "linux" ? "server" : "laptop"} size={16} tone="muted" />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                          {p().name}
                        </Text>
                        <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {`${p().os} · ${badge()}`}
                        </Text>
                      </View>
                      <If when={canAdd()}>
                        <MacButton
                          testID={`tailnet-add-${p().id}`}
                          label="一键接入"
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
                    <Text class="text-[12px] font-medium text-muted-foreground">1. 安装 CLI（适用于无桌面 Linux / VPS）</Text>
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
                      label="复制安装命令"
                      copiedLabel="已复制安装命令"
                    />
                  </View>
                </View>
                <View class="gap-1.5 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                  <Text class="text-[12px] font-medium text-muted-foreground">2. 启动执行机</Text>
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
                      label="复制启动命令"
                      copiedLabel="已复制启动命令"
                    />
                  </View>
                </View>
                <View class="gap-1.5 px-3.5 py-2.5">
                  <Text class="text-[12px] font-medium text-muted-foreground">3. 输入终端批准码（可选）</Text>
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
                      label="批准"
                      variant="primary"
                      busy={approvingCode()}
                      disabled={approveCode().replace(/[\s-]/g, "").length !== 8 || approvingCode()}
                      onPress={() => void submitApproveCode()}
                    />
                  </View>
                </View>
              </SheetCard>
              <Text class="px-1 text-[12px] text-muted-foreground">
                脚本由当前 Cairn 服务器实时下发并指向同一地址，确保 Runner 版本与服务器协议完全匹配。
              </Text>
            </View>
          </If>
        </View>
      </FormSheet>

      <FormSheet
        testID="local-mcp-sheet"
        open={mcpPreset() !== null}
        width={580}
        icon={mcpPreset() ? <LocalMcpIcon id={mcpPreset()!.id} size={24} /> : undefined}
        title={`接入 ${mcpPreset()?.name ?? ""}`}
        confirm={mcpSaving() ? "接入中…" : "接入"}
        busy={mcpSaving()}
        disabled={!mcpLabel().trim() || !mcpCommand().trim()}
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
            <SheetRow label="名称" hint="显示在团队工具列表中的名称">
              <Input
                testID="local-mcp-label"
                value={mcpLabel()}
                onChange={(e) => mcpLabel.set(e.value)}
                class={SHEET_INPUT}
                style={{ width: 310 }}
              />
            </SheetRow>
            <SheetRow label="启动命令" hint="在本机设备上运行的命令">
              <Input
                testID="local-mcp-command"
                value={mcpCommand()}
                onChange={(e) => mcpCommand.set(e.value)}
                class={`${SHEET_INPUT} font-mono`}
                style={{ width: 310 }}
              />
            </SheetRow>
            <SheetRow label="启动参数" hint="以空格分隔的参数列表（可选）">
              <Input
                testID="local-mcp-args"
                value={mcpArgs()}
                placeholder="可选"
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
                  <Text class="text-[12px] font-medium text-muted-foreground">首次安装引导（macOS 终端运行）</Text>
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
                      label="复制安装命令"
                      copiedLabel="已复制安装命令"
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
        title="重命名账号"
        confirm="保存"
        disabled={!(renameValue().trim() || renameAcc()?.initial?.trim())}
        onConfirm={() => void submitRename()}
        onClose={() => {
          renameValue.set("");
          renameAcc.set(null);
        }}
      >
        <SheetCard>
          <SheetRow label="账号名称">
            <Input
              autoFocus
              value={renameValue()}
              onChange={(e) => renameValue.set(e.value)}
              onSubmit={() => void submitRename()}
              class={SHEET_INPUT}
              style={{ width: 220 }}
            />
          </SheetRow>
        </SheetCard>
      </FormSheet>
    </View>
  );
}
