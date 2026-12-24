import { DiskCard } from "./DiskCard";
import { UpdatedNotice } from "./UpdatedNotice";
import { Clipboard, colorScheme, createMotion, Easing, effect, openUrl, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type {
  CairnMachine,
  MachineAccountEntry,
  MachineVendorAccounts,
} from "../api/types";
import { showToast } from "../lib/toast";
import { projectColorValue } from "../lib/project-colors";
import { CAIRN_LINKS } from "../lib/links";
import { deviceName, machineActivity, providerName } from "../lib/format";
import { quotaLines } from "../lib/accounts";
import { partitionMachineVendors } from "../lib/machine-popover";
import {
  activeTaskTodo,
  appZoom,
  activeView,
  bootstrapData,
  connectAndBootstrap,
  connectionState,
  createProjectOpen,
  DEFAULT_PROJECT_GROUP,
  currentMachine,
  foldedGroups,
  foldedProjects,
  groupedProjects,
  openNativeMenu,
  openProjectSettings,
  openSettings,
  searchOpen,
  appReleasePageUrl,
  appUpdatePhase,
  appUpdateProgress,
  appUpdateSidebarFailed,
  appUpdateSnapshot,
  checkAppUpdate,
  relaunchIntoUpdate,
  selectedMachineId,
  moveSidebarProject,
  selectView,
  refreshBootstrapQuiet,
  switchMachineAccount,
  tasksBySection,
  todosForProject,
  toggleGroupFold,
  toggleProjectFold,
  sidebarOpen,
  sidebarLaidWidth,
  toggleSidebar,
  conversationUnread,
} from "../store/app-store";
import { archiveProject } from "../store/project-settings";
import { dissolveGroup, editingName, groupingProject, isEditing, putInGroup, renameGroup, renameProject } from "../store/sidebar-names";
import { InlineName } from "./SidebarNames";
import { FoldChevron } from "../ui/fold-chevron";
import { dimmedBehind } from "../ui/app-focus";
import { MenuPopover } from "../ui/menu-popover";
import {
  CairnMark,
  EngineMark,
  Icon,
  machineIconName,
  MachineMark,
  projectIconName,
  UpdateProgressRing,
} from "../ui/icons";
import { Spinner } from "../ui/loading";
import { type AppUpdatePhase, appUpdateTooltip } from "../lib/app-update";
import {
  PanelToggleButton,
  TOOLBAR_BUTTON,
  BranchLineRow,
  NativePopover,
  NativePressButton,
  TOOLBAR_ICON_SIZE,
  GlassIconButton,
  GlassPillGroup,
  MacButton,
  StatusDot,
  Tag,
} from "../ui/primitives";
import { sidebarSlide } from "../ui/panel-slide";
import { FILL, ELEVATION } from "../ui/surface-tokens";
import { copyThreadLink, openTask, openTaskMenu } from "../ui/task-menu";
import { AccountFace } from "../ui/account-face";
import { MenuActionRow, TopBar, TopBarScroll } from "../ui/top-bar";
import { ReorderableRow, reorderDragOf } from "../ui/drag-reorder";
import { addAccount, QuotaRow } from "./AccountParts";
import { EmptyLine } from "../ui/feedback";
import { NativeTooltip } from "../ui/native-tooltip";
import { AppScroll } from "../ui/app-scroll";
import { taskTone, withLatinSpaces } from "../lib/task-standing";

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

const SIDEBAR_TOGGLE_LEFT = platform.os === "macos" ? 90 : 10;
const SIDEBAR_ACTIONS_INSET = 10;
export const COLLAPSED_ACTIONS_RIGHT = SIDEBAR_TOGGLE_LEFT + 36 + 6 + 36;

export function TopActionsCapsule() {
  const open = signal(false);
  const drillMachineId = signal<string | null>(null);
  const unmanagedOpen = signal(false);
  const machines = () => bootstrapData()?.machines ?? [];
  const active = () => currentMachine();
  const anyAttention = () => machines().some((m) => machineNeedsAttention(m));
  const drilledMachine = () => machines().find((m) => m.id === drillMachineId()) ?? null;
  const signIn = (host: CairnMachine, vendor: string) => {
    open.set(false);
    void addAccount(host, vendor, "main");
  };
  const signInOptions = (host: CairnMachine) =>
    Object.entries(host.capabilities?.accounts ?? {}).flatMap(([vendor, slot]) =>
      slot && (slot.detected || slot.canSignIn !== false) ? [{ vendor, slot }] : [],
    );
  const openDrill = (id: string) => {
    unmanagedOpen.set(false);
    drillMachineId.set(id);
  };

  return (
    <>
      <View style={{ position: "absolute", top: 8, left: SIDEBAR_TOGGLE_LEFT }}>
        <GlassPillGroup>
          <PanelToggleButton
            side="left"
            shown={sidebarSlide.shown}
            testID={sidebarOpen() ? "sidebar-collapse-btn" : "sidebar-expand-btn"}
            accessibilityLabel={sidebarOpen() ? "收起侧边栏" : "展开侧边栏"}
            onPress={toggleSidebar}
          />
        </GlassPillGroup>
      </View>
      <View
        testID="sidebar-actions"
        style={{
          position: "absolute",
          top: 8,
          left: sidebarOpen() ? sidebarLaidWidth() - SIDEBAR_ACTIONS_INSET - 64 : COLLAPSED_ACTIONS_RIGHT - 36,
          ...sidebarSlide.rider(sidebarLaidWidth() - SIDEBAR_ACTIONS_INSET - COLLAPSED_ACTIONS_RIGHT),
        }}
      >
      <GlassPillGroup class="shrink-0">
      <NativePopover
        testID="place-popover-window"
        zoom={appZoom()}
        open={open()}
        onOpenChange={(next) => {
          open.set(next);
          if (next) void refreshBootstrapQuiet();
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
            accessibilityLabel="查看电脑与账号"
            class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center shrink-0`}
          >
            {measure}
            <View class={`relative items-center justify-center ${dimmedBehind()}`}>
              <Icon
                name={machineIconName(active())}
                size={TOOLBAR_ICON_SIZE}
               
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
              <Text class="text-body font-semibold text-foreground">电脑</Text>
              <Text class="text-note text-muted-foreground">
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
                    accessibilityLabel={`查看电脑账号 ${deviceName(m())}`}
                    onPress={() => openDrill(m().id)}
                    style={{ borderCurve: "continuous" }}
                    class={`flex-row items-center gap-2.5 rounded-row px-2.5 py-2 ${
                      isSelected()
                        ? "bg-background/75 border-[0.5px] border-line"
                        : "hover:bg-fill border-[0.5px] border-transparent"
                    }`}
                  >
                    <View class="relative h-8 w-8 items-center justify-center shrink-0">
                      <MachineMark machine={m()} size={30} />
                      <View
                        class={`h-[7px] w-[7px] rounded-full border border-background ${m().online ? "bg-status-running" : "bg-muted-foreground/45"}`}
                        style={{ position: "absolute", right: -1, bottom: -1 }}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text
                          class={`text-body shrink ${isSelected() ? "font-medium text-foreground" : "font-normal text-foreground"}`}
                          style={{ numberOfLines: 1 }}
                        >
                          {deviceName(m())}
                        </Text>
                        <If when={isSelected()}>
                          <Tag label="默认" />
                        </If>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <If when={summary().attention}>
                          <View class="h-[5.5px] w-[5.5px] rounded-full bg-status-waiting shrink-0" />
                        </If>
                        <Text class="text-note text-muted-foreground flex-1" style={{ numberOfLines: 1 }}>
                          {line2()}
                        </Text>
                      </View>
                    </View>
                    <Icon name="chevron-right" size={16} tone="muted" />
                  </Button>
                );
              }}
            </Each>
            <If when={machines().length > 0}>
              <View class="h-[0.5px] bg-fill-strong my-1 mx-1" />
            </If>
            <MenuActionRow
              testID="place-connect-more-btn"
              icon="settings"
              label="管理电脑…"
              onPress={() => {
                open.set(false);
                openSettings("machines");
              }}
            />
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
                <View class="gap-1 pb-1.5 border-b-[0.5px] border-line">
                  <View class="flex-row items-center justify-between gap-2">
                    <Button
                      onPressDown={() => {
                        drillMachineId.set(null);
                        unmanagedOpen.set(false);
                      }}
                      style={{ borderCurve: "continuous" }}
                      class="flex-1 min-w-0 flex-row items-center gap-1 rounded-small px-1.5 h-7 hover:bg-fill"
                    >
                      <Icon name="chevron-left" size={16} tone="muted" />
                      <StatusDot tone={m().online ? "running" : "neutral"} size={6} />
                      <Text
                        class="text-body font-medium text-foreground flex-1"
                        style={{ numberOfLines: 1 }}
                      >
                        {deviceName(m())}
                      </Text>
                    </Button>
                    <If when={isDefault()}>
                      <Text class="text-note text-muted-foreground pr-1 shrink-0">默认电脑</Text>
                    </If>
                    <If when={!isDefault()}>
                      <MacButton
                       
                        testID={`place-set-default-${m().id}`}
                        label="设为默认"
                        onPress={() => {
                          selectedMachineId.set(m().id);
                        }}
                      />
                    </If>
                  </View>
                  <Text class="px-2 text-note text-muted-foreground">{metaLine()}</Text>
                </View>

                <AppScroll class="max-h-[380px]" contentClass="gap-2 py-0.5">
                  <If when={parts().managed.length === 0}>
                    <EmptyLine testID="sidebar-empty-machine-accounts" text="这台电脑还没有账号" align="center" class="py-4" />
                  </If>
                  <Each of={parts().managed} key={(entry) => entry[0]}>
                    {(entry) => {
                      const vendor = () => entry()[0];
                      const slot = () => entry()[1];
                      return (
                        <View
                          style={{ borderCurve: "continuous" }}
                          class="gap-1.5 rounded-row bg-background/75 border-[0.5px] border-line p-2.5"
                        >
                          <View class="flex-row items-center gap-1.5 px-0.5">
                            <EngineMark runtime={vendor()} size={14} />
                            <Text class="text-note font-semibold text-foreground flex-1">
                              {providerName(vendor())}
                            </Text>
                            <If when={m().online && (slot().detected || slot().canSignIn !== false)}>
                              <Button
                                testID={`account-add-${vendor()}`}
                                accessibilityLabel={`再添加一个 ${providerName(vendor())} 账号`}
                                onPress={() => signIn(m(), vendor())}
                                class="h-5 w-5 items-center justify-center rounded-md hover:bg-fill"
                              >
                                <Icon name="plus" size={12} tone="muted" />
                              </Button>
                            </If>
                          </View>
                          <Each of={slot()?.accounts ?? []} key={(a) => a.id}>
                            {(acc) => {
                              const isCurrent = () => slot()?.activeAccountId === acc().id;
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
                                    class={`flex-row items-center gap-2 rounded-small px-2 py-1.5 ${
                                      isCurrent() ? FILL.selected : "hover:bg-fill"
                                    }`}
                                  >
                                    <View class="flex-1 min-w-0">
                                      <Text
                                        class="text-body font-medium text-foreground"
                                        style={{ numberOfLines: 1 }}
                                      >
                                        {acc().identity ?? acc().label ?? acc().id}
                                      </Text>
                                      <Text
                                        class="text-note text-muted-foreground"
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
                                      <Icon name="check" size={16} tone="fg" />
                                    </If>
                                  </Button>
                                  <View class="px-2">
                                    <Each of={quotaLines(acc())} key={(q) => q.id}>
                                      {(q) => <QuotaRow line={q()} />}
                                    </Each>
                                  </View>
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
                        class="h-7 flex-row items-center gap-1.5 rounded-small px-1.5 hover:bg-fill"
                      >
                        <FoldChevron open={unmanagedOpen()} />
                        <Text class="text-note text-muted-foreground">
                          未托管账号 · {parts().unmanaged.length}
                        </Text>
                      </Button>
                      <If when={unmanagedOpen()}>
                        <View
                          testID="place-unmanaged-list"
                          style={{ borderCurve: "continuous" }}
                          class="rounded-row border-[0.5px] border-line bg-fill px-2.5 py-1 gap-0.5"
                        >
                          <Each of={parts().unmanaged} key={(entry) => entry[0]}>
                            {(entry) => (
                              <View class="h-8 flex-row items-center gap-2 border-b-[0.5px] border-hairline/70 last:border-b-0">
                                <EngineMark runtime={entry()[0]} size={13} />
                                <Text class="text-note font-medium text-muted-foreground shrink-0">
                                  {providerName(entry()[0])}
                                </Text>
                                <Text
                                  class="flex-1 text-right text-mini text-muted-foreground"
                                  style={{ numberOfLines: 1 }}
                                >
                                  {entry()[1]?.detected?.identity ?? ""}
                                </Text>
                                <MacButton
                                  testID={`account-import-${entry()[0]}`}
                                 
                                  label="导入"
                                  onPress={() => signIn(m(), entry()[0])}
                                />
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>
                </AppScroll>

                <If when={m().online && signInOptions(m()).length > 0}>
                  <MenuActionRow
                    testID="account-add"
                    icon="plus"
                    label="添加账号…"
                    onPress={() =>
                      openNativeMenu(
                        signInOptions(m()).map(({ vendor, slot }) => ({
                          label: slot.detected?.identity
                            ? `${providerName(vendor)}（导入 ${slot.detected.identity}）`
                            : providerName(vendor),
                          onSelect: () => signIn(m(), vendor),
                        })),
                      )
                    }
                  />
                </If>
                <MenuActionRow
                  testID="place-manage-accounts"
                  icon="settings"
                  label="管理账号…"
                  class="border-t-[0.5px] border-line"
                  onPress={() => {
                    open.set(false);
                    openSettings("models");
                  }}
                />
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
            onPress={() => searchOpen.set("tasks")}
          />
        </If>
      </GlassPillGroup>
      </View>
    </>
  );
}

const SIDEBAR_PROJECT_DRAG_GROUP = "sidebar-project";

function ProjectRow(props: {
  projectId: string;
  name: string;
  icon?: string | null;
  color?: string | null;
  group: string;
  nextId: string | null;
  hasWaiting?: boolean;
}) {
  const hovered = signal(false);
  const folded = () => Boolean(foldedProjects()[props.projectId]);
  const isSelected = () => {
    const v = activeView();
    return v.kind === "project" && v.projectId === props.projectId;
  };
  const workers = () => todosForProject(props.projectId);
  const editing = () => isEditing("project", props.projectId);
  const rename = () => editingName.set({ kind: "project", id: props.projectId });

  const openProjectContextMenu = (at: { x: number; y: number }) => {
    openNativeMenu(
      [
        {
          label: "打开项目对话",
          symbol: "bubble.left",
          onSelect: () => selectView({ kind: "project", projectId: props.projectId }),
        },
        { label: "重命名", symbol: "pencil", onSelect: rename },
        {
          label: "移到分组",
          symbol: "folder",
          submenu: [
            ...groupedProjects().map(({ name }) => ({
              label: name,
              checked: name === props.group,
              onSelect: () => putInGroup(props.projectId, name),
            })),
            { type: "separator" as const },
            { label: "新建分组…", onSelect: () => groupingProject.set(props.projectId) },
          ],
        },
        {
          label: "项目设置…",
          symbol: "gearshape",
          onSelect: () => openProjectSettings(props.projectId),
        },
        {
          label: folded() ? "展开任务列表" : "折叠任务列表",
          symbol: folded() ? "chevron.down" : "chevron.right",
          onSelect: () => toggleProjectFold(props.projectId),
        },
        { type: "separator" },
        {
          label: "复制链接",
          symbol: "link",
          onSelect: () => copyThreadLink({ kind: "project", projectId: props.projectId }),
        },
        {
          label: "复制项目 ID",
          symbol: "doc.on.doc",
          onSelect: () => {
            void Clipboard.writeText(props.projectId);
          },
        },
        {
          label: "归档项目",
          symbol: "archivebox",
          onSelect: () => void archiveProject({ id: props.projectId, name: props.name }),
        },
        {
          label: "刷新数据",
          symbol: "arrow.clockwise",
          onSelect: () => {
            void connectAndBootstrap();
          },
        },
      ],
      at,
    );
  };

  return (
    <View class="gap-0.5">
      <ReorderableRow
        group={SIDEBAR_PROJECT_DRAG_GROUP}
        id={props.projectId}
        testID={`project-row-${props.projectId}`}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
        preview={
          <View class={`h-8 flex-row items-center gap-1.5 rounded-row bg-sidebar-accent px-2.5 ${ELEVATION.floating}`}>
            <Icon name={projectIconName(props.icon, props.name)} size={16} tone="fg" color={projectColorValue(props.color, colorScheme() === "dark")} />
            <Text class="text-body text-sidebar-accent-foreground">{props.name}</Text>
          </View>
        }
        onReorder={(draggedId, _targetId, edge) => {
          moveSidebarProject(draggedId, { group: props.group, beforeId: edge === "before" ? props.projectId : props.nextId });
        }}
        class={`h-8 flex-row items-center rounded-row px-1.5 gap-1 ${
          isSelected() ? FILL.selected : "hover:bg-fill"
        }`}
      >
        <Button
          testID={`project-fold-${props.projectId}`}
          accessibilityLabel={folded() ? `展开 ${props.name}` : `折叠 ${props.name}`}
          onPress={() => toggleProjectFold(props.projectId)}
          class="h-6 w-6 items-center justify-center"
        >
          <If when={hovered()}>
            <FoldChevron open={!folded()} />
          </If>
          <If when={!hovered()}>
            <Icon
              name={projectIconName(props.icon, props.name)}
              size={16}
              tone={isSelected() ? "fg" : "muted"}
              color={projectColorValue(props.color, colorScheme() === "dark")}
            />
          </If>
        </Button>
        <If when={editing()}>
          <InlineName
            testID={`project-name-${props.projectId}`}
            label="项目名称"
            name={props.name}
            onDone={(typed) => renameProject({ id: props.projectId, name: props.name }, typed)}
          />
        </If>
        <If when={!editing()}>
          <View
            role="button"
            focusable
            accessibilityLabel={props.name}
            testID={`project-open-${props.projectId}`}
            onPressDown={() => selectView({ kind: "project", projectId: props.projectId })}
            onPress={(e) => (e.clickCount === 2 ? rename() : selectView({ kind: "project", projectId: props.projectId }))}
            onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
            class="flex-1 h-7 justify-center"
          >
            <Text
              class={`text-body ${
                isSelected() ? "text-sidebar-accent-foreground" : conversationUnread(props.projectId) ? "font-medium text-foreground" : "text-sidebar-foreground/85"
              }`}
              style={{ numberOfLines: 1 }}
            >
              {props.name}
            </Text>
          </View>
        </If>
        <If when={props.hasWaiting}>
          <StatusDot tone="waiting" size={6} />
        </If>
        <If when={!props.hasWaiting && conversationUnread(props.projectId)}>
          <StatusDot testID={`unread-${props.projectId}`} tone="accent" size={6} />
        </If>
        <If when={workers().length > 0}>
          <Text class="text-note text-muted-foreground pr-1.5">{workers().length}</Text>
        </If>
      </ReorderableRow>

      <If when={!folded() && workers().length > 0}>
        <View class="pl-2 gap-0">
          <Each of={workers()} key={(w) => w.id}>
            {(w, idx) => {
              const selected = () => activeTaskTodo()?.id === w().id;
              return (
                <BranchLineRow
                  testID={`worker-row-${w().id}`}
                  isLast={idx() === workers().length - 1}
                  title={withLatinSpaces(w().title)}
                  tone={taskTone(w())}
                  runtime={w().execution?.runtime}
                  active={selected()}
                  onPress={() => openTask(w())}
                  onContextMenu={(e) => openTaskMenu(w(), e)}
                />
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function GroupHeading(props: { name: string }) {
  const hovered = signal(false);
  const isDefault = () => props.name === DEFAULT_PROJECT_GROUP;
  const openMenu = (at: { x: number; y: number }) => {
    if (isDefault()) return;
    openNativeMenu(
      [
        { label: "重命名分组", symbol: "pencil", onSelect: () => editingName.set({ kind: "group", name: props.name }) },
        { label: "解散分组", symbol: "folder.badge.minus", onSelect: () => dissolveGroup(props.name) },
      ],
      at,
    );
  };
  return (
    <View
      testID={`project-group-${props.name}`}
      canDrop={(value) => reorderDragOf(value, SIDEBAR_PROJECT_DRAG_GROUP) !== null}
      onDrop={(e) => {
        const drag = reorderDragOf(e.value, SIDEBAR_PROJECT_DRAG_GROUP);
        if (drag) moveSidebarProject(drag.id, { group: props.name, beforeId: null });
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onContextMenu={(e) => openMenu(e.pagePosition)}
      class="flex-row items-center justify-between px-2.5 py-1 gap-1 rounded-small data-drag-over:bg-sidebar-accent/55"
    >
      <If
        when={isEditing("group", props.name)}
        else={
          <Button
            testID={`group-fold-${props.name}`}
            onPress={() => toggleGroupFold(props.name)}
            onContextMenu={(e) => openMenu(e.pagePosition)}
            class="flex-1 flex-row items-center gap-1"
          >
            <Text class="text-body text-muted-foreground">{props.name}</Text>
            <FoldChevron open={!foldedGroups()[props.name]} />
          </Button>
        }
      >
        <InlineName testID={`group-name-${props.name}`} label="分组名称" name={props.name} onDone={(typed) => renameGroup(props.name, typed)} />
      </If>
      <If when={isDefault()}>
        <View class={`transition-opacity duration-100 ${hovered() ? "opacity-100" : "opacity-0"}`} testID="new-project-shown">
          <Button
            testID="new-project-btn"
            onPress={() => createProjectOpen.set(true)}
            accessibilityLabel="新建项目"
            class="h-5 w-5 rounded-md items-center justify-center hover:bg-fill"
          >
            <Icon name="plus" size={12} tone="muted" />
          </Button>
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

  const web = (url: string) => () => void openUrl(url).catch(() => showToast("无法打开链接"));

  return (
    <MenuPopover
      testID="account-menu"
      width={200}
      placement="top"
      items={() => [
        { id: "settings", label: "设置…", icon: "settings", keys: ["⌘", ","], onSelect: () => openSettings("account") },
        { id: "manual", label: "使用手册", icon: "book-open", onSelect: web(CAIRN_LINKS.manual) },
        { id: "feedback", label: "发送反馈…", icon: "message", onSelect: web(CAIRN_LINKS.feedback) },
        { id: "community", label: "加入社区", icon: "people", after: "divider", onSelect: web(CAIRN_LINKS.community) },
        { id: "changelog", label: "更新日志", icon: "megaphone", onSelect: web(appReleasePageUrl()) },
      ]}
      trigger={({ measure, toggle, warmAnchor, open }) => (
        <NativePressButton
          testID="open-settings-btn"
          accessibilityLabel="账号与设置菜单"
          active={open}
          onHover={warmAnchor}
          onPressDown={toggle}
          class="h-8 min-w-0 shrink flex-row items-center gap-2 rounded-full pl-1 pr-3"
        >
          {measure}
          <AccountFace name={userName()} picture={bootstrapData()?.user?.avatarUrl} size={24} />
          <Text class="min-w-0 shrink text-body font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {userName()}
          </Text>
        </NativePressButton>
      )}
    />
  );
}

function UpdateButton() {
  const state = () => appUpdateSnapshot();
  const phase = () => appUpdatePhase();
  const visible = () => {
    const p = phase();
    return p === "downloading" || p === "ready" || p === "installing" || appUpdateSidebarFailed();
  };
  const motion = createMotion({ initial: { opacity: 1, scale: 1 } });
  let prevVisible = false;
  let prevPhase: AppUpdatePhase = "idle";

  effect(() => {
    const shown = visible();
    const p = phase();
    untracked(() => {
      if (shown && !prevVisible) {
        if (reduceMotion()) {
          motion.reset();
        } else {
          void motion.play({
            duration: 220,
            easing: Easing.bezier(0.16, 1, 0.3, 1),
            keyframes: { opacity: [0, 1], scale: [0.82, 1] },
          });
        }
      } else if (shown && p === "ready" && prevPhase !== "ready") {
        if (!reduceMotion()) {
          void motion.play({
            duration: 260,
            easing: Easing.out(Easing.cubic),
            keyframes: { scale: [0.86, 1.08, 1] },
          });
        }
      }
      prevVisible = shown;
      prevPhase = p;
    });
  });

  const tooltipText = () => appUpdateTooltip(state());

  return (
    <If when={visible()}>
      <View style={motion.style}>
        <NativeTooltip text={tooltipText()} placement="top" testID="tooltip-update">
          <If when={phase() === "downloading"}>
            <NativePressButton
              testID="sidebar-update-downloading"
              accessibilityLabel={tooltipText()}
              onPress={() => openSettings("general")}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <If when={appUpdateProgress() !== null}>
                <UpdateProgressRing progress={appUpdateProgress()!} size={16} />
              </If>
              <If when={appUpdateProgress() === null}>
                <Spinner size={14} />
              </If>
            </NativePressButton>
          </If>
          <If when={phase() === "ready"}>
            <NativePressButton
              testID="sidebar-update-btn"
              accessibilityLabel={tooltipText()}
              onPress={() => void relaunchIntoUpdate()}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <View class="h-[16px] w-[16px] items-center justify-center rounded-full bg-update-accent">
                <View style={{ transform: [{ rotate: "180deg" }] }}>
                  <Icon name="arrow-up" size={12} tone="viewer" />
                </View>
              </View>
            </NativePressButton>
          </If>
          <If when={phase() === "installing"}>
            <NativePressButton
              testID="sidebar-update-installing"
              disabled
              accessibilityLabel={tooltipText()}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <Spinner size={14} />
            </NativePressButton>
          </If>
          <If when={appUpdateSidebarFailed()}>
            <NativePressButton
              testID="sidebar-update-retry-btn"
              accessibilityLabel={tooltipText()}
              onPress={() => void checkAppUpdate(true)}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <View class="h-[16px] w-[16px] items-center justify-center rounded-full bg-status-error-soft border-[0.5px] border-status-error/35">
                <Icon name="refresh-cw" size={12} tone="error" />
              </View>
            </NativePressButton>
          </If>
        </NativeTooltip>
      </View>
    </If>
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
        <Icon name="bar-chart" size={16} tone="muted" />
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
      class={`flex-1 border-r-[0.5px] border-sidebar-border ${platform.os === "macos" ? "bg-sidebar-tint" : "bg-sidebar"}`}
    >
      <TopBar />

      <TopBarScroll surface="translucent" contentClass={`px-2 pt-1.5 pb-3 gap-2 ${dimmedBehind()}`}>
        <Button
          testID="nav-coordinator"
          onPressDown={() => selectView({ kind: "coordinator" })}
          onPress={() => selectView({ kind: "coordinator" })}
          class={`h-8 flex-row items-center gap-2 rounded-row px-2.5 ${
            isCoord() ? FILL.selected : FILL.idle
          }`}
        >
          <CairnMark size={16} tone="fg" />
          <Text
            class={`flex-1 text-body ${
              isCoord() ? "text-sidebar-accent-foreground" : conversationUnread(null) ? "font-medium text-foreground" : "text-sidebar-foreground/85"
            }`}
          >
            Coordinator
          </Text>
          <If when={connectionState() === "error"}>
            <StatusDot tone="error" size={6} />
          </If>
          <If when={connectionState() !== "error" && conversationUnread(null)}>
            <StatusDot testID="unread-coordinator" tone="accent" size={6} />
          </If>
        </Button>

        <Each of={groupedProjects()} key={(g) => g.name}>
          {(group) => {
            const gFolded = () => Boolean(foldedGroups()[group().name]);
            return (
              <View class="gap-0.5">
                <GroupHeading name={group().name} />
                <If when={!gFolded()}>
                  <View class="gap-0.5">
                    <Each of={group().projects} key={(p) => p.id}>
                      {(p, idx) => (
                        <ProjectRow
                          projectId={p().id}
                          name={p().name}
                          icon={p().icon}
                          color={p().color}
                          group={group().name}
                          nextId={group().projects[idx() + 1]?.id ?? null}
                          hasWaiting={waitingProjectIds().has(p().id)}
                        />
                      )}
                    </Each>
                    <If when={group().projects.length === 0 && groupedProjects().length === 1 && connectionState() === "connected"}>
                      <EmptyLine testID="sidebar-empty-projects" text="暂无项目" class="px-3 py-2" />
                    </If>
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </TopBarScroll>

      <DiskCard />
      <UpdatedNotice />
      <View class={`px-2.5 py-2.5 flex-row items-center gap-1 ${dimmedBehind()}`}>
        <View class="flex-1 min-w-0 flex-row">
          <AccountMenu />
        </View>
        <UpdateButton />
        <UsageButton />
      </View>
    </View>
  );
}
