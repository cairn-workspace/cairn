import { signal, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { fetchRunnerInstallRoutes } from "../api/cairn-client";
import type { CairnMachine } from "../api/types";
import { accountDisplay } from "../lib/accounts";
import { deviceName, machineActivity, providerName } from "../lib/format";
import { resolveRunnerInstallOrigin, type RunnerInstallOrigin } from "../lib/remote-url";
import { linuxDistroLabel } from "../lib/system-icons";
import { Input } from "nsh/base";
import { PUBLISHED_PACKAGES } from "../../../../packages/shared/src/brand";
import { MANAGED_UPDATE_RUNTIMES } from "../../../../packages/shared/src/records/model-source";
import {
  bootstrapData,
  checkMachineRuntimeUpdates,
  connectAndBootstrap,
  dropMachineAccount,
  hostConfig,
  openNativeMenu,
  openSettings,
  removeMachine,
  renameMachineAccount,
  updateAllMachineRuntimes,
  updateMachineRuntime,
} from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { Icon, MachineMark, SourceMark } from "../ui/icons";
import { MacButton, PopoverDetailRow, SettingsGroup, SettingsPressRow, StatusDot } from "../ui/primitives";
import { RefreshButton } from "../ui/refresh-button";
import { FormSheet, RowMenuButton, SHEET_INPUT, SheetCard, SheetRow } from "../ui/settings-parts";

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
    title: `移除执行机「${name}」？`,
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

export function MachinesSection(props: { onManageAccounts: () => void }) {
  const list = () => bootstrapData()?.machines ?? [];
  const selectedId = signal("");
  const refreshing = signal(false);
  const checkingUpdates = signal(false);
  const updatingRuntime = signal("");
  const updatingAll = signal(false);
  const addOpen = signal(false);
  const resolvingRoute = signal(false);
  const resolvedOrigin = signal<RunnerInstallOrigin>({ origin: null, source: null, loopbackOnly: true });
  const renameAcc = signal<{ hostId: string; vendor: string; accountId: string; initial: string } | null>(null);
  const renameValue = signal("");

  const openAddMachine = () => {
    const initial = resolveRunnerInstallOrigin({ hostUrl: hostConfig()?.url });
    resolvedOrigin.set(initial);
    addOpen.set(true);
    const host = hostConfig();
    if (!host) return;
    resolvingRoute.set(true);
    void fetchRunnerInstallRoutes(host)
      .then((res) => {
        resolvedOrigin.set(
          resolveRunnerInstallOrigin({
            hostUrl: host.url,
            tailscale: res.tailscale
              ? {
                  state: (res.tailscale.state ?? "off") as "ready" | "off",
                  url: res.tailscale.url ?? null,
                }
              : null,
            routes: res.routes,
          }),
        );
      })
      .finally(() => resolvingRoute.set(false));
  };

  const installOrigin = () => resolvedOrigin();
  const installSourceLabel = () => {
    switch (installOrigin().source) {
      case "tailscale":
      case "tailnet":
        return "Tailscale 远程地址";
      case "lan":
        return "局域网地址";
      case "host":
        return "当前服务端地址";
      default:
        return "";
    }
  };
  const installCmd = () => {
    const origin = installOrigin().origin;
    return origin ? `curl -fsSL ${origin}/install-runner.sh | sh` : "";
  };
  const startCmd = () => {
    const origin = installOrigin().origin;
    return origin ? `${PUBLISHED_PACKAGES.cli.command} start --server ${origin}` : "";
  };
  const canUpdateRuntime = (runtime: string) =>
    (MANAGED_UPDATE_RUNTIMES as readonly string[]).includes(runtime);

  const selected = () => list().find((m) => m.id === selectedId()) ?? null;

  const refreshAll = async () => {
    refreshing.set(true);
    try {
      await connectAndBootstrap();
    } finally {
      refreshing.set(false);
    }
  };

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
        <View class="flex-row items-center justify-between">
          <Text class="text-[12px] text-muted-foreground">
            {`${list().filter((m) => m.online).length}/${list().length} 台在线`}
          </Text>
          <View class="flex-row items-center gap-2">
            <MacButton
              testID="machines-add-btn"
              label="添加执行机…"
              onPress={openAddMachine}
            />
            <RefreshButton
              testID="machines-refresh"
              accessibilityLabel="刷新执行机"
              loading={refreshing()}
              onPress={() => void refreshAll()}
            />
          </View>
        </View>

        <If when={!list().length}>
          <SettingsGroup>
            <View class="py-8 items-center gap-2.5">
              <Icon name="monitor" size={22} tone="muted" />
              <Text class="text-[13px] font-medium text-foreground">暂无执行机</Text>
              <Text class="text-[12px] text-muted-foreground">在目标设备上安装并运行 CLI，配对后将显示在这里。</Text>
              <MacButton
                testID="machines-empty-add-btn"
                label="添加执行机…"
                variant="primary"
                onPress={openAddMachine}
              />
            </View>
          </SettingsGroup>
        </If>

        <If when={list().length > 0}>
          <SettingsGroup>
            <Each of={list()} key={(m) => m.id}>
              {(m, index) => {
                const spec = () => machineSpecLine(m());
                return (
                  <SettingsPressRow
                    testID={`inspect-${m().id}`}
                    last={index() === list().length - 1}
                    onPress={() => selectedId.set(m().id)}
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
                      <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {spec() || m().hostname || m().id}
                      </Text>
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
                          { label: "查看详情", onSelect: () => selectedId.set(m().id) },
                          { type: "separator" },
                          {
                            label: "移除执行机…",
                            destructive: true,
                            onSelect: () => void confirmRemoveMachine(m(), () => {}),
                          },
                        ])
                      }
                    />
                    <Icon name="chevron-right" size={14} tone="muted" strokeWidth={1.9} />
                  </SettingsPressRow>
                );
              }}
            </Each>
          </SettingsGroup>
        </If>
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
                <Button
                  testID="machine-detail-back"
                  onPress={() => selectedId.set("")}
                  style={{ borderCurve: "continuous" }}
                  class="h-7 flex-row items-center gap-1 rounded-[8px] px-2 hover:bg-foreground/[0.06] active:bg-foreground/[0.11]"
                >
                  <Icon name="chevron-left" size={16} tone="fg" strokeWidth={1.75} />
                  <Text class="text-[13px] text-foreground">执行机</Text>
                </Button>
                <View class="flex-1" />
                <RefreshButton
                  testID="machine-detail-refresh"
                  accessibilityLabel="刷新执行机详情"
                  loading={refreshing()}
                  onPress={() => void refreshAll()}
                />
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
                    <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {spec() || machine().hostname || machine().id}
                    </Text>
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
                    <Text class="text-[13px] text-foreground">移除这台执行机</Text>
                    <Text class="text-[12px] text-muted-foreground">从当前团队断开配对，不再接收任务</Text>
                  </View>
                  <MacButton
                    testID={`machine-remove-${machine().id}`}
                    label="移除…"
                    onPress={() => void confirmRemoveMachine(machine(), () => selectedId.set(""))}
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
        width={560}
        icon={<Icon name="terminal" size={18} tone="fg" />}
        title="添加执行机（安装 CLI）"
        confirm="完成"
        onConfirm={() => addOpen.set(false)}
        onClose={() => addOpen.set(false)}
      >
        <View class="gap-2.5">
          <If when={resolvingRoute() && !installOrigin().origin}>
            <SheetCard>
              <View class="px-3.5 py-4">
                <Text class="text-[12.5px] text-muted-foreground">正在检测可用的远程访问地址…</Text>
              </View>
            </SheetCard>
          </If>
          <If when={Boolean(installOrigin().origin)}>
            <SheetCard>
              <View class="gap-1.5 border-b-[0.5px] border-hairline/70 px-3.5 py-2.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-[12px] font-medium text-muted-foreground">安装 CLI</Text>
                  <Text testID="cli-install-source" class="text-[11px] text-muted-foreground">
                    {installSourceLabel()}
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
              <View class="gap-1.5 px-3.5 py-2.5">
                <Text class="text-[12px] font-medium text-muted-foreground">启动连接</Text>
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
            </SheetCard>
            <Text class="px-1 text-[12px] text-muted-foreground">
              在目标 Mac 或 Linux 终端执行以上命令后，本窗口会自动弹出配对确认。
            </Text>
          </If>
          <If when={!resolvingRoute() && !installOrigin().origin}>
            <SheetCard>
              <View testID="add-machine-loopback-warning" class="gap-2.5 px-3.5 py-3">
                <View class="flex-row items-start gap-2">
                  <Icon name="info" size={16} tone="waiting" />
                  <View class="flex-1 gap-1">
                    <Text class="text-[13px] font-medium text-foreground">未检测到可用的远程地址</Text>
                    <Text class="text-[12px] text-muted-foreground">
                      当前服务端仅绑定在本机回环地址（127.0.0.1），其他设备无法访问，已隐藏无效命令。请在「远程访问」中开启 Tailscale 或局域网地址后再添加执行机。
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
