import { Clipboard, platform, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input, TitleBar } from "nsh/base";
import type {
  CairnMachine,
  MachineAccountWindow,
  MachineAccountEntry,
  MachineVendorAccounts,
} from "../api/types";
import { deviceName, machineActivity, phaseTone, providerName } from "../lib/format";
import { partitionMachineVendors } from "../lib/machine-popover";
import {
  appZoom,
  activeView,
  bootstrapData,
  browseProjectFolder,
  connectAndBootstrap,
  connectionState,
  createNewProject,
  createProjectOpen,
  currentMachine,
  foldedGroups,
  foldedProjects,
  groupedProjects,
  openNativeMenu,
  openOnboarding,
  openSettings,
  runTodoAction,
  searchOpen,
  selectedMachineId,
  moveSidebarProject,
  selectView,
  showToast,
  switchMachineAccount,
  tasksBySection,
  todosForProject,
  toggleGroupFold,
  toggleProjectFold,
  sidebarOpen,
  toggleSidebar,
} from "../store/app-store";
import {
  CairnMark,
  EngineMark,
  Icon,
  machineIconName,
  projectIconName,
} from "../ui/icons";
import {
  BranchLineRow,
  NativePopover,
  NativePressButton,
  GlassCircleButton,
  TOOLBAR_ICON_SIZE,
  TOOLBAR_ICON_STROKE,
  GlassIconButton,
  GlassPillGroup,
  MacButton,
  StatusDot,
} from "../ui/primitives";
import { NativeTooltip } from "../ui/native-tooltip";

function activeAccountOf(slot?: MachineVendorAccounts): MachineAccountEntry | null {
  if (!slot || !slot.accounts || slot.accounts.length === 0) return null;
  if (slot.activeAccountId) {
    const found = slot.accounts.find((a) => a.id === slot.activeAccountId);
    if (found) return found;
  }
  return slot.accounts[0] ?? null;
}

function machineNeedsAttention(m: CairnMachine): boolean {
  const accounts = m.capabilities?.accounts;
  if (!accounts) return false;
  for (const slot of Object.values(accounts)) {
    const active = activeAccountOf(slot);
    if (!active) continue;
    if (active.state === "limited" || active.state === "needs-sign-in" || active.state === "expired") {
      return true;
    }
  }
  return false;
}

function machineQuietSummary(m: CairnMachine): { text: string; attention: boolean } {
  if (!m.online) return { text: "已离线", attention: false };
  const accounts = m.capabilities?.accounts;
  if (accounts) {
    const names: string[] = [];
    let attentionVendor = "";
    let attentionKind = "";
    for (const [vendor, slot] of Object.entries(accounts)) {
      const active = activeAccountOf(slot);
      if (!active) continue;
      const vLabel = providerName(vendor);
      names.push(vLabel);
      if (!attentionVendor && active.state === "limited") {
        attentionVendor = vLabel;
        attentionKind = "额度已尽";
      } else if (!attentionVendor && (active.state === "needs-sign-in" || active.state === "expired")) {
        attentionVendor = vLabel;
        attentionKind = "需重新登录";
      }
    }
    if (attentionVendor) {
      return { text: `${attentionVendor} ${attentionKind}`, attention: true };
    }
    if (names.length > 0) {
      return { text: names.slice(0, 3).join(" · "), attention: false };
    }
  }
  return { text: machineActivity(m), attention: false };
}

function quotaPeriod(w: MachineAccountWindow) {
  const scope = w.scope?.name?.replace(/ models$/i, "").replace("Claude and GPT", "Claude / GPT");
  const period =
    w.durationMs === 604800000 ? "每周" : w.durationMs === 18000000 ? "5 小时" : (w.name ?? "额度");
  return scope ? scope + " · " + period : period;
}

function quotaReset(w: MachineAccountWindow) {
  if (!w.resetsAt) return "";
  const date = new Date(w.resetsAt);
  if (!Number.isFinite(date.getTime())) return "";
  if (w.durationMs === 604800000) return `${date.getMonth() + 1}/${date.getDate()}`;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

async function confirmAndDeleteTodo(todoId: string, title: string) {
  const res = await AlertDialog.show({
    title: "删除任务",
    description: `确定要永久删除「${title}」吗？此操作无法撤销。`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "delete", label: "删除", role: "destructive" },
    ],
  });
  if (res.action === "delete") {
    void runTodoAction(todoId, "delete");
  }
}

export function TopActionsCapsule() {
  const open = signal(false);
  const drillMachineId = signal<string | null>(null);
  const unmanagedOpen = signal(false);
  const machines = () => bootstrapData()?.machines ?? [];
  const active = () => currentMachine();
  const anyAttention = () => machines().some((m) => machineNeedsAttention(m));
  const drilledMachine = () => machines().find((m) => m.id === drillMachineId()) ?? null;
  const openDrill = (id: string) => {
    unmanagedOpen.set(false);
    drillMachineId.set(id);
  };

  return (
    <View class={`flex-row items-center gap-1.5 ${sidebarOpen() ? "flex-1" : "shrink-0"}`}>
      <GlassCircleButton
        size={36}
        testID={sidebarOpen() ? "sidebar-collapse-btn" : "sidebar-expand-btn"}
        icon="sidebar-left"
        accessibilityLabel={sidebarOpen() ? "收起侧边栏" : "展开侧边栏"}
        onPress={toggleSidebar}
      />
      <If when={sidebarOpen()}>
        <View class="flex-1" />
      </If>
      <GlassPillGroup class="shrink-0">
      <NativePopover
        testID="place-popover-window"
        zoom={appZoom()}
        open={open()}
        onOpenChange={(next) => {
          open.set(next);
          if (!next) {
            drillMachineId.set(null);
            unmanagedOpen.set(false);
          }
        }}
        width={344}
        estimatedHeight={280}
        placement="bottom"
        align="start"
        offset={8}
        trigger={({ measure, toggle, warmAnchor }) => (
          <NativePressButton
            testID="place-menu-trigger"
            active={open()}
            onHover={warmAnchor}
            onPressDown={toggle}
            accessibilityLabel="查看执行机与账号"
            class="h-8 w-8 rounded-full items-center justify-center shrink-0"
          >
            {measure}
            <View class="relative items-center justify-center">
              <Icon
                name={machineIconName(active())}
                size={TOOLBAR_ICON_SIZE}
                strokeWidth={TOOLBAR_ICON_STROKE}
                tone={active()?.online ? "fg" : "muted"}
              />
              <If when={anyAttention()}>
                <View
                  class="h-1.5 w-1.5 rounded-full bg-status-waiting"
                  style={{ position: "absolute", top: -1, right: -2 }}
                />
              </If>
            </View>
          </NativePressButton>
        )}
      >
        <View class="p-2">
        <If when={drilledMachine() === null}>
          <View testID="place-popover-list" class="gap-1">
            <View class="flex-row items-center justify-between px-2.5 pt-1 pb-1.5">
              <Text class="text-[13px] font-semibold text-foreground">执行机</Text>
              <Text class="text-[12px] text-muted-foreground">
                {machines().filter((m) => m.online).length}/{machines().length} 在线
              </Text>
            </View>
            <Each of={machines()} key={(m) => m.id}>
              {(m) => {
                const isSelected = () => active()?.id === m().id;
                const summary = () => machineQuietSummary(m());
                const runningCount = () => m().running?.length ?? 0;
                const line2 = () => {
                  const base = summary().text;
                  if (m().online && runningCount() > 0 && !summary().attention && !base.includes("运行中")) {
                    return `运行中 ${runningCount()} · ${base}`;
                  }
                  return base;
                };
                return (
                  <Button
                    testID={`place-option-${m().id}`}
                    accessibilityLabel={`查看执行机账号 ${deviceName(m())}`}
                    onPress={() => openDrill(m().id)}
                    style={{ borderCurve: "continuous" }}
                    class={`flex-row items-center gap-2.5 rounded-[11px] px-2.5 py-2 ${
                      isSelected()
                        ? "bg-background/75 border-[0.5px] border-foreground/[0.08]"
                        : "hover:bg-foreground/[0.055] border-[0.5px] border-transparent"
                    }`}
                  >
                    <View
                      style={{ borderCurve: "continuous" }}
                      class="relative h-8 w-8 rounded-[9px] bg-foreground/[0.055] border-[0.5px] border-foreground/[0.06] items-center justify-center shrink-0"
                    >
                      <Icon
                        name={machineIconName(m())}
                        size={16}
                        tone={m().online ? "fg" : "muted"}
                      />
                      <View
                        class={`h-[7px] w-[7px] rounded-full border border-background ${m().online ? "bg-status-running" : "bg-muted-foreground/45"}`}
                        style={{ position: "absolute", right: -1, bottom: -1 }}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text
                          class={`text-[13px] shrink ${isSelected() ? "font-medium text-foreground" : "font-normal text-foreground"}`}
                          style={{ numberOfLines: 1 }}
                        >
                          {deviceName(m())}
                        </Text>
                        <If when={isSelected()}>
                          <View
                            class="rounded-[5px] bg-foreground/[0.07] px-1.5 py-[1px] shrink-0"
                            style={{ borderCurve: "continuous" }}
                          >
                            <Text class="text-[11px] font-medium text-muted-foreground">默认</Text>
                          </View>
                        </If>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <If when={summary().attention}>
                          <View class="h-[5.5px] w-[5.5px] rounded-full bg-status-waiting shrink-0" />
                        </If>
                        <Text class="text-[12px] text-muted-foreground flex-1" style={{ numberOfLines: 1 }}>
                          {line2()}
                        </Text>
                      </View>
                    </View>
                    <Icon name="chevron-right" size={13} tone="muted" />
                  </Button>
                );
              }}
            </Each>
            <If when={machines().length > 0}>
              <View class="h-[0.5px] bg-foreground/[0.08] my-1 mx-1" />
            </If>
            <Button
              testID="place-connect-more-btn"
              onPress={() => {
                open.set(false);
                openSettings("machines");
              }}
              style={{ borderCurve: "continuous" }}
              class="h-8 flex-row items-center gap-2 rounded-[9px] px-2.5 hover:bg-foreground/[0.055]"
            >
              <Icon name="settings" size={14} tone="muted" />
              <Text class="text-[13px] text-foreground">管理执行机…</Text>
            </Button>
          </View>
        </If>

        <If when={drilledMachine()}>
          {(m) => {
            const parts = () => partitionMachineVendors(m());
            const isDefault = () => active()?.id === m().id;
            const metaLine = () => {
              const bits: string[] = [];
              const os = m().capabilities?.osPlatform;
              const arch = m().capabilities?.arch;
              if (os === "darwin") bits.push(arch ? `macOS ${arch}` : "macOS");
              else if (os === "linux") bits.push(arch ? `Linux ${arch}` : "Linux");
              else if (os) bits.push(os);
              if (m().online) {
                const rc = m().running?.length ?? 0;
                bits.push(rc > 0 ? `运行中 ${rc}` : "空闲");
              } else {
                bits.push("离线");
              }
              return bits.join(" · ");
            };
            return (
              <View testID="place-popover-accounts" class="gap-2">
                <View class="gap-1 pb-1.5 border-b-[0.5px] border-foreground/[0.08]">
                  <View class="flex-row items-center justify-between gap-2">
                    <Button
                      onPressDown={() => {
                        drillMachineId.set(null);
                        unmanagedOpen.set(false);
                      }}
                      style={{ borderCurve: "continuous" }}
                      class="flex-1 min-w-0 flex-row items-center gap-1 rounded-[8px] px-1.5 h-7 hover:bg-foreground/[0.06]"
                    >
                      <Icon name="chevron-left" size={14} tone="muted" />
                      <StatusDot tone={m().online ? "running" : "neutral"} size={6} />
                      <Text
                        class="text-[13px] font-medium text-foreground flex-1"
                        style={{ numberOfLines: 1 }}
                      >
                        {deviceName(m())}
                      </Text>
                    </Button>
                    <If when={isDefault()}>
                      <Text class="text-[12px] text-muted-foreground pr-1 shrink-0">默认执行机</Text>
                    </If>
                    <If when={!isDefault()}>
                      <MacButton
                        size="sm"
                        testID={`place-set-default-${m().id}`}
                        label="设为默认"
                        onPress={() => {
                          selectedMachineId.set(m().id);
                          showToast(`已将「${deviceName(m())}」设为默认执行机`);
                        }}
                      />
                    </If>
                  </View>
                  <Text class="px-2 text-[12px] text-muted-foreground">{metaLine()}</Text>
                </View>

                <Scroll class="max-h-[380px]" contentClass="gap-2 py-0.5">
                  <If when={parts().managed.length === 0}>
                    <Text class="py-4 text-center text-[12px] text-muted-foreground">
                      此执行机暂无托管账号
                    </Text>
                  </If>
                  <Each of={parts().managed} key={(entry) => entry[0]}>
                    {(entry) => {
                      const vendor = () => entry()[0];
                      const slot = () => entry()[1];
                      return (
                        <View
                          style={{ borderCurve: "continuous" }}
                          class="gap-1.5 rounded-[11px] bg-background/75 border-[0.5px] border-foreground/[0.08] p-2.5"
                        >
                          <View class="flex-row items-center gap-1.5 px-0.5">
                            <EngineMark runtime={vendor()} size={14} />
                            <Text class="text-[12px] font-semibold text-foreground flex-1">
                              {providerName(vendor())}
                            </Text>
                          </View>
                          <Each of={slot()?.accounts ?? []} key={(a) => a.id}>
                            {(acc) => {
                              const isCurrent = () => slot()?.activeAccountId === acc().id;
                              const windows = () =>
                                (acc().usage?.windows ?? []).filter(
                                  (w) => typeof w.usedPercent === "number",
                                );
                              return (
                                <View class="gap-1">
                                  <Button
                                    disabled={!m().online}
                                    onPress={() => {
                                      void switchMachineAccount(
                                        m().id,
                                        vendor(),
                                        acc().id,
                                        acc().identity ?? acc().label,
                                      );
                                    }}
                                    style={{ borderCurve: "continuous" }}
                                    class={`flex-row items-center gap-2 rounded-[8px] px-2 py-1.5 ${
                                      isCurrent() ? "bg-foreground/[0.06]" : "hover:bg-foreground/[0.04]"
                                    }`}
                                  >
                                    <View class="flex-1 min-w-0">
                                      <Text
                                        class="text-[13px] font-medium text-foreground"
                                        style={{ numberOfLines: 1 }}
                                      >
                                        {acc().identity ?? acc().label ?? acc().id}
                                      </Text>
                                      <Text
                                        class="text-[12px] text-muted-foreground"
                                        style={{ numberOfLines: 1 }}
                                      >
                                        {acc().plan ||
                                          (acc().state === "signed-in"
                                            ? "已登录"
                                            : acc().state === "limited"
                                              ? "额度用尽"
                                              : acc().state === "expired"
                                                ? "登录已过期"
                                                : "账号")}
                                      </Text>
                                    </View>
                                    <If when={isCurrent()}>
                                      <Icon name="check" size={13} tone="fg" />
                                    </If>
                                  </Button>
                                  <Each of={windows()} key={(w, i) => w.id ?? w.name ?? String(i)}>
                                    {(w) => {
                                      const left = () =>
                                        Math.max(
                                          0,
                                          Math.min(100, Math.round(100 - (w().usedPercent ?? 0))),
                                        );
                                      return (
                                        <View class="flex-row items-center gap-2 px-2 h-4">
                                          <Text
                                            class="flex-1 text-[11px] text-muted-foreground"
                                            style={{ numberOfLines: 1 }}
                                          >
                                            {quotaPeriod(w())}
                                          </Text>
                                          <View class="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
                                            <View
                                              style={{ width: (64 * left()) / 100 }}
                                              class={`h-1.5 rounded-full ${left() < 15 ? "bg-status-waiting" : "bg-primary"}`}
                                            />
                                          </View>
                                          <Text class="w-11 text-right text-[11px] text-foreground">
                                            剩 {left()}%
                                          </Text>
                                          <Text class="w-9 text-right text-[11px] text-muted-foreground">
                                            {quotaReset(w())}
                                          </Text>
                                        </View>
                                      );
                                    }}
                                  </Each>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      );
                    }}
                  </Each>

                  <If when={parts().unmanaged.length > 0}>
                    <View class="gap-1 pt-0.5">
                      <Button
                        testID="place-unmanaged-toggle"
                        onPressDown={() => unmanagedOpen.update((v) => !v)}
                        style={{ borderCurve: "continuous" }}
                        class="h-7 flex-row items-center gap-1.5 rounded-[8px] px-1.5 hover:bg-foreground/[0.04]"
                      >
                        <Icon
                          name={unmanagedOpen() ? "chevron-down" : "chevron-right"}
                          size={12.5}
                          tone="muted"
                        />
                        <Text class="text-[12px] text-muted-foreground">
                          未托管账号 · {parts().unmanaged.length}
                        </Text>
                      </Button>
                      <If when={unmanagedOpen()}>
                        <View
                          testID="place-unmanaged-list"
                          style={{ borderCurve: "continuous" }}
                          class="rounded-[10px] border-[0.5px] border-foreground/[0.07] bg-foreground/[0.025] px-2.5 py-1 gap-0.5"
                        >
                          <Each of={parts().unmanaged} key={(entry) => entry[0]}>
                            {(entry) => (
                              <View class="h-8 flex-row items-center gap-2 border-b-[0.5px] border-hairline/70 last:border-b-0">
                                <EngineMark runtime={entry()[0]} size={13} />
                                <Text class="text-[12px] font-medium text-muted-foreground shrink-0">
                                  {providerName(entry()[0])}
                                </Text>
                                <Text
                                  class="flex-1 text-right text-[11px] text-muted-foreground"
                                  style={{ numberOfLines: 1 }}
                                >
                                  {entry()[1]?.detected?.identity ?? ""}
                                </Text>
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>
                </Scroll>

                <Button
                  onPress={() => {
                    open.set(false);
                    openSettings("machines");
                  }}
                  style={{ borderCurve: "continuous" }}
                  class="h-8 flex-row items-center gap-2 rounded-[9px] px-2 border-t-[0.5px] border-foreground/[0.08] hover:bg-foreground/[0.05]"
                >
                  <Icon name="settings" size={13.5} tone="muted" />
                  <Text class="text-[12px] text-foreground">管理执行机与账号…</Text>
                </Button>
              </View>
            );
          }}
        </If>
        </View>
      </NativePopover>

        <If when={sidebarOpen()}>
          <GlassIconButton
            testID="sidebar-search-btn"
            icon="search"
            accessibilityLabel="搜索会话与项目"
            onPress={() => searchOpen.set(true)}
          />
        </If>
      </GlassPillGroup>
    </View>
  );
}

const NEW_PROJECT_ICONS = [
  "folder",
  "code",
  "rocket",
  "compass",
  "cloud",
  "coffee",
  "flask",
  "hash",
] as const;

function pathBaseName(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return "";
  const seg = clean.slice(clean.lastIndexOf("/") + 1);
  return seg && seg !== "." && seg !== ".." ? seg : "";
}

function repoBaseName(raw: string): string {
  const clean = raw
    .trim()
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const m = /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(clean);
  if (!m) return "";
  return m[1].split("/")[1] ?? "";
}

function CreateProjectPopover() {
  const name = signal("");
  const icon = signal("folder");
  const repoKind = signal<"none" | "local" | "github">("none");
  const localPath = signal("");
  const localMachineId = signal<string | null>(null);
  const githubRepo = signal("");
  const showAdvanced = signal(false);
  const group = signal("");
  const description = signal("");
  const picking = signal(false);
  const saving = signal(false);
  const autoNamed = signal("");

  const machines = () => bootstrapData()?.machines ?? [];
  const effectiveMachineId = () =>
    localMachineId() ??
    machines().find((m) => m.kind === "local" && m.online)?.id ??
    machines().find((m) => m.online)?.id ??
    machines()[0]?.id ??
    null;

  const backfill = (candidate: string) => {
    if (!candidate) return;
    if (!name().trim() || name().trim() === autoNamed()) {
      name.set(candidate);
      autoNamed.set(candidate);
    }
  };

  const reset = () => {
    name.set("");
    icon.set("folder");
    repoKind.set("none");
    localPath.set("");
    githubRepo.set("");
    group.set("");
    description.set("");
    showAdvanced.set(false);
    autoNamed.set("");
  };

  const canSubmit = () => {
    if (!name().trim() || saving()) return false;
    if (repoKind() === "local" && !localPath().trim()) return false;
    if (repoKind() === "github" && !githubRepo().trim()) return false;
    return true;
  };

  const submit = async () => {
    if (!canSubmit()) return;
    saving.set(true);
    const ok = await createNewProject({
      name: name(),
      icon: icon(),
      group: group().trim() || undefined,
      description: description().trim() || undefined,
      repoKind: repoKind() === "none" ? undefined : (repoKind() as "local" | "github"),
      localPath: repoKind() === "local" ? localPath().trim() : undefined,
      localMachineId: repoKind() === "local" ? (effectiveMachineId() ?? undefined) : undefined,
      githubRepo: repoKind() === "github" ? githubRepo().trim() : undefined,
    });
    saving.set(false);
    if (ok) {
      reset();
      createProjectOpen.set(false);
    }
  };

  const browseFolder = async () => {
    if (picking()) return;
    picking.set(true);
    try {
      const path = await browseProjectFolder();
      if (path) {
        localPath.set(path);
        backfill(pathBaseName(path));
      }
    } finally {
      picking.set(false);
    }
  };

  return (
    <NativePopover
      zoom={appZoom()}
      open={createProjectOpen()}
      onOpenChange={(next) => createProjectOpen.set(next)}
      holdOpen={picking()}
      width={332}
      placement="bottom"
      align="start"
      offset={6}
      trigger={({ measure, toggle }) => (
        <Button
          testID="new-project-btn"
          onPress={toggle}
          accessibilityLabel="新建项目"
          class="h-5 w-5 rounded-md items-center justify-center hover:bg-sidebar-accent/65 transition-colors"
        >
          {measure}
          <Icon name="plus" size={12.5} tone="muted" />
        </Button>
      )}
    >
      <View testID="create-project-popover" class="gap-3 p-3.5">
        <View class="flex-row items-center justify-between">
          <Text class="text-[13px] font-semibold text-foreground">新建项目</Text>
          <Button
            accessibilityLabel="关闭"
            onPress={() => createProjectOpen.set(false)}
            class="h-5 w-5 rounded-md items-center justify-center hover:bg-sidebar-accent/60"
          >
            <Icon name="close" size={11.5} tone="muted" />
          </Button>
        </View>

        <View class="gap-1.5">
          <Text class="text-[12px] font-medium text-muted-foreground">代码仓库</Text>
          <View class="flex-row rounded-lg bg-muted/65 p-0.5 gap-0.5">
            <Each
              of={[
                { id: "none" as const, label: "无仓库" },
                { id: "local" as const, label: "本地目录" },
                { id: "github" as const, label: "GitHub" },
              ]}
            >
              {(opt) => (
                <Button
                  testID={`new-project-kind-${opt().id}`}
                  onPress={() => repoKind.set(opt().id)}
                  class={`flex-1 h-7 rounded-md items-center justify-center transition-colors ${
                    repoKind() === opt().id ? "bg-card" : "hover:bg-card/45"
                  }`}
                >
                  <Text
                    class={`text-[12px] ${
                      repoKind() === opt().id ? "font-semibold text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {opt().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>

        <If when={repoKind() === "local"}>
          <View class="gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-[12px] font-medium text-muted-foreground">本地目录路径</Text>
              <Button
                onPress={() => {
                  openNativeMenu(
                    machines().map((m) => ({
                      label: deviceName(m),
                      checked: effectiveMachineId() === m.id,
                      onSelect: () => localMachineId.set(m.id),
                    })),
                  );
                }}
                class="flex-row items-center gap-1 rounded px-1.5 py-0.5 hover:bg-sidebar-accent/55"
              >
                <Icon name="monitor" size={13} tone="muted" />
                <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {deviceName(machines().find((m) => m.id === effectiveMachineId()))}
                </Text>
              </Button>
            </View>
            <View class="flex-row gap-1.5">
              <Input
                value={localPath()}
                onChange={(e) => {
                  localPath.set(e.value);
                  backfill(pathBaseName(e.value));
                }}
                placeholder="/Users/you/Code/project"
                class="flex-1 h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13px] text-foreground"
              />
              <MacButton
                size="sm"
                label={picking() ? "…" : "浏览"}
                disabled={picking()}
                onPress={() => void browseFolder()}
              />
            </View>
          </View>
        </If>

        <If when={repoKind() === "github"}>
          <View class="gap-1.5">
            <Text class="text-[12px] font-medium text-muted-foreground">GitHub 仓库</Text>
            <Input
              value={githubRepo()}
              onChange={(e) => {
                githubRepo.set(e.value);
                backfill(repoBaseName(e.value));
              }}
              placeholder="owner/repo 或仓库 URL"
              class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13px] text-foreground"
            />
          </View>
        </If>

        <View class="gap-1.5">
          <Text class="text-[12px] font-medium text-muted-foreground">项目名称</Text>
          <Input
            autoFocus
            value={name()}
            onChange={(e) => name.set(e.value)}
            placeholder="项目名称…"
            submitBehavior="submit"
            onSubmit={() => void submit()}
            class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13px] text-foreground"
          />
        </View>

        <View class="flex-row items-center justify-between gap-1">
          <Each of={[...NEW_PROJECT_ICONS]} key={(i) => i}>
            {(ic) => (
              <Button
                onPress={() => icon.set(ic())}
                class={`h-8 flex-1 rounded-lg items-center justify-center transition-colors ${
                  icon() === ic() ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/45"
                }`}
              >
                <Icon name={ic()} size={14.5} tone={icon() === ic() ? "fg" : "muted"} />
              </Button>
            )}
          </Each>
        </View>

        <Button
          onPress={() => showAdvanced.update((v) => !v)}
          class="flex-row items-center gap-1 self-start rounded px-1 py-0.5 hover:bg-sidebar-accent/40"
        >
          <Icon name={showAdvanced() ? "chevron-down" : "chevron-right"} size={13} tone="muted" />
          <Text class="text-[12px] text-muted-foreground">分组与说明（可选）</Text>
        </Button>

        <If when={showAdvanced()}>
          <View class="gap-2">
            <Input
              value={group()}
              onChange={(e) => group.set(e.value)}
              placeholder="所属分组（留空放入「项目」）"
              class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13px] text-foreground"
            />
            <Input
              value={description()}
              onChange={(e) => description.set(e.value)}
              placeholder="项目简介或目标…"
              class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13px] text-foreground"
            />
          </View>
        </If>

        <View class="flex-row justify-end gap-1.5 pt-0.5">
          <MacButton size="sm" label="取消" onPress={() => createProjectOpen.set(false)} />
          <MacButton
            size="sm"
            variant="primary"
            label={saving() ? "创建中…" : "创建项目"}
            disabled={!canSubmit()}
            onPress={() => void submit()}
          />
        </View>
      </View>
    </NativePopover>
  );
}

type ProjectDrag = { kind: "project"; id: string };

function projectDragOf(value: unknown): ProjectDrag | null {
  const v = value as Partial<ProjectDrag> | null;
  return v?.kind === "project" && typeof v.id === "string" ? (v as ProjectDrag) : null;
}

function ProjectRow(props: {
  projectId: string;
  name: string;
  icon?: string | null;
  group: string;
  nextId: string | null;
  hasWaiting?: boolean;
}) {
  const hovered = signal(false);
  const dropEdge = signal<"before" | "after" | null>(null);
  const folded = () => Boolean(foldedProjects()[props.projectId]);
  const isSelected = () => {
    const v = activeView();
    return v.kind === "project" && v.projectId === props.projectId;
  };
  const workers = () => todosForProject(props.projectId);

  const openProjectContextMenu = (at: { x: number; y: number }) => {
    openNativeMenu(
      [
        {
          label: "打开项目对话",
          symbol: "bubble.left",
          onSelect: () => selectView({ kind: "project", projectId: props.projectId }),
        },
        {
          label: folded() ? "展开任务列表" : "折叠任务列表",
          symbol: folded() ? "chevron.down" : "chevron.right",
          onSelect: () => toggleProjectFold(props.projectId),
        },
        { type: "separator" },
        {
          label: "复制项目 ID",
          symbol: "doc.on.doc",
          onSelect: () => {
            void Clipboard.writeText(props.projectId);
            showToast("已复制项目 ID");
          },
        },
        {
          label: "刷新数据",
          symbol: "arrow.clockwise",
          onSelect: () => {
            void connectAndBootstrap();
            showToast("正在刷新数据…");
          },
        },
      ],
      at,
    );
  };

  return (
    <View class="gap-0.5">
      <View
        testID={`project-row-${props.projectId}`}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
        dragValue={{ kind: "project", id: props.projectId } satisfies ProjectDrag}
        dragPreview={
          <View class="h-8 flex-row items-center gap-1.5 rounded-[10px] bg-sidebar-accent px-2.5 shadow-lg">
            <Icon name={projectIconName(props.icon, props.name)} size={15.5} tone="fg" />
            <Text class="text-[13px] text-sidebar-accent-foreground">{props.name}</Text>
          </View>
        }
        canDrop={(value) => projectDragOf(value)?.id !== undefined && projectDragOf(value)?.id !== props.projectId}
        onDragOver={(e) => dropEdge.set(e.y < e.height / 2 ? "before" : "after")}
        onDragLeave={() => dropEdge.set(null)}
        onDrop={(e) => {
          const drag = projectDragOf(e.value);
          dropEdge.set(null);
          if (!drag) return;
          const before = e.y < e.height / 2;
          moveSidebarProject(drag.id, { group: props.group, beforeId: before ? props.projectId : props.nextId });
        }}
        class={`h-8 flex-row items-center rounded-[10px] px-1.5 gap-1 data-dragging:opacity-40 ${
          isSelected() ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/55"
        }`}
      >
        <If when={dropEdge()}>
          {(edge) => (
            <View
              class="h-[2px] rounded-full bg-resize"
              style={{ position: "absolute", left: 8, right: 8, ...(edge() === "before" ? { top: -1 } : { bottom: -1 }) }}
            />
          )}
        </If>
        <Button
          testID={`project-fold-${props.projectId}`}
          accessibilityLabel={folded() ? `展开 ${props.name}` : `折叠 ${props.name}`}
          onPress={() => toggleProjectFold(props.projectId)}
          class="h-6 w-6 rounded-md items-center justify-center hover:bg-sidebar-accent"
        >
          <Icon
            name={
              hovered()
                ? folded()
                  ? "chevron-right"
                  : "chevron-down"
                : projectIconName(props.icon, props.name)
            }
            size={15.5}
            tone={isSelected() ? "fg" : "muted"}
           
          />
        </Button>
        <Button
          testID={`project-open-${props.projectId}`}
          onPressDown={() => selectView({ kind: "project", projectId: props.projectId })}
          onPress={() => selectView({ kind: "project", projectId: props.projectId })}
          onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
          class="flex-1 h-7 justify-center"
        >
          <Text
            class={`text-[13px] ${
              isSelected() ? "font-semibold text-sidebar-accent-foreground" : "text-sidebar-foreground"
            }`}
            style={{ numberOfLines: 1 }}
          >
            {props.name}
          </Text>
        </Button>
        <If when={props.hasWaiting}>
          <StatusDot tone="waiting" size={6} />
        </If>
        <If when={workers().length > 0}>
          <Text class="text-[12px] text-muted-foreground pr-1.5">{workers().length}</Text>
        </If>
      </View>

      <If when={!folded() && workers().length > 0}>
        <View class="pl-2 gap-0">
          <Each of={workers()} key={(w) => w.id}>
            {(w, idx) => {
              const selected = () => {
                const v = activeView();
                return v.kind === "worker" && v.todoId === w().id;
              };
              return (
                <BranchLineRow
                  testID={`worker-row-${w().id}`}
                  isLast={idx() === workers().length - 1}
                  title={w().title}
                  tone={phaseTone(w().phase)}
                  runtime={w().execution?.runtime}
                  active={selected()}
                  onPress={() =>
                    selectView({ kind: "worker", todoId: w().id, projectId: props.projectId })
                  }
                  onContextMenu={(e) =>
                    openNativeMenu(
                      [
                        {
                          label: "打开任务详情",
                          symbol: "arrow.up.right.square",
                          onSelect: () =>
                            selectView({ kind: "worker", todoId: w().id, projectId: props.projectId }),
                        },
                        {
                          label: "停止并完成",
                          symbol: "checkmark.circle",
                          onSelect: () => void runTodoAction(w().id, "stop-and-done"),
                        },
                        {
                          label: "归档任务",
                          symbol: "archivebox",
                          onSelect: () => void runTodoAction(w().id, "archive"),
                        },
                        { type: "separator" },
                        {
                          label: "复制任务标题",
                          symbol: "doc.on.doc",
                          onSelect: () => {
                            void Clipboard.writeText(w().title);
                            showToast("已复制任务标题");
                          },
                        },
                        {
                          label: "复制任务 ID",
                          symbol: "number",
                          onSelect: () => {
                            void Clipboard.writeText(w().id);
                            showToast("已复制任务 ID");
                          },
                        },
                        { type: "separator" },
                        {
                          label: "删除任务…",
                          symbol: "trash",
                          destructive: true,
                          onSelect: () => void confirmAndDeleteTodo(w().id, w().title),
                        },
                      ],
                      e.pagePosition,
                    )
                  }
                />
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function AccountMenu() {
  const userName = () => {
    const u = bootstrapData()?.user;
    return u?.displayName ?? u?.name ?? u?.email ?? "Cairn";
  };

  return (
    <Button
      testID="open-settings-btn"
      accessibilityLabel="账号与设置菜单"
      onPress={() =>
        openNativeMenu([
          {
            label: "设置…",
            symbol: "gearshape",
            shortcut: "mod+,",
            onSelect: () => openSettings("account"),
          },
          {
            label: "引导流程",
            symbol: "sparkles",
            shortcut: "mod+shift+g",
            onSelect: () => openOnboarding(),
          },
          {
            label: "刷新数据",
            symbol: "arrow.clockwise",
            onSelect: () => {
              void connectAndBootstrap();
              showToast("正在刷新数据…");
            },
          },
        ])
      }
      class="shrink min-w-0 h-8 flex-row items-center gap-2 rounded-full pl-1 pr-3 hover:bg-sidebar-accent/55 active:bg-foreground/15"
    >
      <View class="h-6 w-6 rounded-full bg-muted items-center justify-center shrink-0">
        <Text class="text-[12px] font-semibold text-foreground">
          {userName().slice(0, 1).toUpperCase()}
        </Text>
      </View>
      <Text class="shrink min-w-0 text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
        {userName()}
      </Text>
    </Button>
  );
}

function UsageButton() {
  return (
    <NativeTooltip text="用量" placement="top" testID="tooltip-usage">
      <NativePressButton
        testID="sidebar-usage-btn"
        accessibilityLabel="用量"
        onPress={() => openSettings("usage")}
        class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
      >
        <Icon name="bar-chart" size={17} tone="muted" />
      </NativePressButton>
    </NativeTooltip>
  );
}

export function Sidebar() {
  const isCoord = () => activeView().kind === "coordinator";
  const waitingTodos = () => tasksBySection().find((s) => s.id === "needs_input")?.items ?? [];
  const waitingProjectIds = () =>
    new Set(
      waitingTodos()
        .map((t) => t.projectId)
        .filter((id): id is string => Boolean(id)),
    );

  return (
    <View
      testID="sidebar"
      macos={{
        backdrop: { material: "sidebar", blending: "behindWindow", state: "followsWindowActiveState" },
      }}
      class={`flex-1 border-r border-sidebar-border ${platform.os === "macos" ? "bg-sidebar-tint" : "bg-sidebar"}`}
    >
      <TitleBar class="h-[52px] w-full flex-row items-center pl-[78px] pr-2.5">
        <TopActionsCapsule />
      </TitleBar>

      <Scroll class="flex-1" contentClass="px-2 pt-1.5 pb-3 gap-2">
        <Button
          testID="nav-coordinator"
          onPressDown={() => selectView({ kind: "coordinator" })}
          onPress={() => selectView({ kind: "coordinator" })}
          class={`h-8 flex-row items-center gap-2 rounded-[9px] px-2.5 ${
            isCoord() ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.05]"
          }`}
        >
          <CairnMark size={16} tone="fg" />
          <Text
            class={`flex-1 text-[13px] ${
              isCoord() ? "font-semibold text-sidebar-accent-foreground" : "text-sidebar-foreground"
            }`}
          >
            Coordinator
          </Text>
          <If when={connectionState() === "error"}>
            <StatusDot tone="error" size={6} />
          </If>
        </Button>

        <If when={waitingTodos().length > 0}>
          <Button
            testID="sidebar-waiting-banner"
            onPressDown={() => {
              const first = waitingTodos()[0];
              if (first) selectView({ kind: "worker", todoId: first.id, projectId: first.projectId ?? null });
            }}
            onPress={() => {
              const first = waitingTodos()[0];
              if (first) selectView({ kind: "worker", todoId: first.id, projectId: first.projectId ?? null });
            }}
            style={{ borderCurve: "continuous" }}
            class="h-8 flex-row items-center gap-2 rounded-[10px] bg-status-waiting-soft border-[0.5px] border-status-waiting/25 px-2.5 hover:bg-status-waiting-soft/80"
          >
            <StatusDot tone="waiting" size={6} />
            <Text class="flex-1 text-[12px] font-medium text-status-waiting" style={{ numberOfLines: 1 }}>
              {waitingTodos().length} 个等你回答
            </Text>
            <Icon name="chevron-right" size={12} tone="waiting" />
          </Button>
        </If>

        <Each of={groupedProjects()} key={(g) => g.name}>
          {(group) => {
            const gFolded = () => Boolean(foldedGroups()[group().name]);
            return (
              <View class="gap-0.5">
                <View
                  testID={`project-group-${group().name}`}
                  canDrop={(value) => projectDragOf(value) !== null}
                  onDrop={(e) => {
                    const drag = projectDragOf(e.value);
                    if (drag) moveSidebarProject(drag.id, { group: group().name, beforeId: null });
                  }}
                  class="flex-row items-center justify-between px-2 py-1 gap-1 rounded-[8px] data-drag-over:bg-sidebar-accent/55"
                >
                  <Button
                    onPress={() => toggleGroupFold(group().name)}
                    class="flex-1 flex-row items-center gap-1"
                  >
                    <Text class="text-[12px] font-semibold text-muted-foreground">{group().name}</Text>
                    <Icon name={gFolded() ? "chevron-right" : "chevron-down"} size={11.5} tone="muted" />
                  </Button>
                  <If when={group().name === "项目"}>
                    <CreateProjectPopover />
                  </If>
                </View>
                <If when={!gFolded()}>
                  <View class="gap-0.5">
                    <Each of={group().projects} key={(p) => p.id}>
                      {(p, idx) => (
                        <ProjectRow
                          projectId={p().id}
                          name={p().name}
                          icon={p().icon}
                          group={group().name}
                          nextId={group().projects[idx() + 1]?.id ?? null}
                          hasWaiting={waitingProjectIds().has(p().id)}
                        />
                      )}
                    </Each>
                    <If when={group().projects.length === 0 && connectionState() === "connected"}>
                      <Text class="px-3 py-2 text-[13px] text-muted-foreground">暂无项目</Text>
                    </If>
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>

      <View class="px-2.5 py-2.5 flex-row items-center gap-2">
        <View class="flex-1 min-w-0 flex-row">
          <AccountMenu />
        </View>
        <UsageButton />
      </View>
    </View>
  );
}
